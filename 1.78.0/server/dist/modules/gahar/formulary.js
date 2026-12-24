import { z } from "zod";
import { db } from "../../db/index.js";
import { asciiDigits } from "../../lib/fold.js";
import { audit, bad, HttpError, notFound, parse, zDate, zId } from "../../lib/http.js";
import { addDays, now as clockNow, nowIso, parseLocal, toLocalDate } from "../../lib/time.js";
import { heldSql } from "../../core/fefo.js";
import { stockOutsOf } from "../../core/finance.js";
import { round3 } from "../../core/schedule.js";
import { byGroup, catalogue, groupOf, ingredientsOf, isSupply } from "./catalogue.js";
import { allow } from "./gate.js";
const entry = (i) => ({
    id: i.id, name: i.tall_man_name || i.name, selectionName: i.selection_name, ingredient: i.active_ingredient, strength: i.strength, strengthUnit: i.strength_unit, form: i.form,
    indications: i.indications, sideEffects: i.side_effects, ven: i.ven, highAlert: !!i.high_alert, concentrated: i.concentrated_electrolyte === 1, controlled: i.controlled, restricted: !!i.abx_restricted,
});
/** Items in their therapeutic groups, as the list and the booklet show them. */
export function listing(rows) {
    const m = new Map();
    for (const i of rows) {
        const g = groupOf(i, ingredientsOf(i));
        if (!m.has(g.key))
            m.set(g.key, { ...g, items: [] });
        m.get(g.key).items.push(entry(i));
    }
    return { groups: [...m.values()].sort(byGroup) };
}
const VERSION = `v.id, v.version, v.approved_on AS "approvedOn", v.approved_by AS "approvedBy", v.note, v.item_count AS "itemCount", v.at, u.display_name AS "user"`;
export const latestVersion = (d) => d.get(`SELECT ${VERSION} FROM formulary_versions v LEFT JOIN users u ON u.id = v.user_id ORDER BY v.id DESC LIMIT 1`) ?? null;
const CHANGE = `c.id, c.item_id AS "itemId", i.name, i.selection_name AS "selectionName", c.kind, c.reason, c.at, u.display_name AS "user", c.version_id AS "versionId"`;
const changes = (d, where, params = []) => d.all(`SELECT ${CHANGE} FROM formulary_changes c JOIN items i ON i.id = c.item_id LEFT JOIN users u ON u.id = c.user_id WHERE ${where} ORDER BY c.version_id DESC, c.at DESC, c.kind, i.name COLLATE NOCASE`, params);
const blank = (s) => !s?.trim();
/** What the list still lacks: MMS.03 asks for the name, strengths, forms, indications and risks of each medicine. */
const missing = (l) => {
    const all = l.groups.flatMap((g) => g.items);
    return { indications: all.filter((i) => blank(i.indications)).length, sideEffects: all.filter((i) => blank(i.sideEffects)).length,
        strength: all.filter((i) => blank(i.strength)).length, form: all.filter((i) => blank(i.form)).length };
};
export function formularyState(d) {
    const latest = latestVersion(d);
    const rows = catalogue(d, "id IN (SELECT item_id FROM formulary_items)");
    const list = listing(rows);
    const notOn = catalogue(d, "active = 1 AND id NOT IN (SELECT item_id FROM formulary_items)").filter((i) => !isSupply(i));
    return { latest, list, total: rows.length, missing: missing(list), pending: changes(d, "c.version_id IS NULL"), notOn };
}
const zReason = z.string({ error: "Write the reason" }).trim().min(3, "Write the reason (3 letters at least)").max(300);
const zLong = z.string().trim().max(1000).nullable().transform((v) => v || null);
/** Puts changes in the waiting list; an item already as asked, or already waiting the same way, is left; the opposite change waiting is taken back. */
export function propose(d, ids, kind, reason, userId, at = nowIso()) {
    let n = 0;
    for (const id of [...new Set(ids)]) {
        if (!d.get("SELECT 1 FROM items WHERE id = ?", [id]))
            throw notFound("Item");
        const on = !!d.get("SELECT 1 FROM formulary_items WHERE item_id = ?", [id]);
        const waiting = d.get("SELECT id, kind FROM formulary_changes WHERE item_id = ? AND version_id IS NULL", [id]);
        if (waiting && waiting.kind !== kind) {
            d.run("DELETE FROM formulary_changes WHERE id = ?", [waiting.id]);
            n++;
            continue;
        }
        if (waiting || on === (kind === "add"))
            continue;
        d.run("INSERT INTO formulary_changes(item_id, kind, reason, at, user_id) VALUES (?,?,?,?,?)", [id, kind, reason, at, userId]);
        n++;
    }
    return n;
}
export function approve(d, v, userId, at = nowIso()) {
    return d.tx(() => {
        if (d.get("SELECT 1 FROM formulary_versions WHERE version = ? COLLATE NOCASE", [v.version]))
            throw new HttpError(409, `Version ${v.version} is already approved: give this one another number`);
        const last = latestVersion(d);
        if (last && v.approvedOn < last.approvedOn)
            throw bad(`Version ${last.version} was approved on ${last.approvedOn}: the new one cannot be older`);
        const id = d.run("INSERT INTO formulary_versions(version, approved_on, approved_by, note, item_count, listing, user_id, at) VALUES (?,?,?,?,0,'{}',?,?)", [v.version, v.approvedOn, v.approvedBy, v.note, userId, at]).lastId;
        const added = d.run("INSERT OR IGNORE INTO formulary_items(item_id, version_id) SELECT item_id, ? FROM formulary_changes WHERE version_id IS NULL AND kind = 'add'", [id]).changes;
        const removed = d.run("DELETE FROM formulary_items WHERE item_id IN (SELECT item_id FROM formulary_changes WHERE version_id IS NULL AND kind = 'remove')").changes;
        d.run("UPDATE formulary_changes SET version_id = ? WHERE version_id IS NULL", [id]);
        const rows = catalogue(d, "id IN (SELECT item_id FROM formulary_items)");
        if (!rows.length)
            throw bad("The list is empty: add medicines to it first");
        d.run("UPDATE formulary_versions SET item_count = ?, listing = ? WHERE id = ?", [rows.length, JSON.stringify(listing(rows)), id]);
        return { id, added, removed, items: rows.length };
    });
}
export default async function formulary(app) {
    app.get("/formulary", async (req) => {
        allow(req, "formulary");
        const d = db();
        const s = formularyState(d);
        return { latest: s.latest, groups: s.list.groups, total: s.total, missing: s.missing, pending: s.pending,
            notOn: s.notOn.map((i) => ({ id: i.id, name: i.name, selectionName: i.selection_name, strength: i.strength, strengthUnit: i.strength_unit, form: i.form, group: groupOf(i) })),
            versions: d.all(`SELECT ${VERSION}, (SELECT COUNT(*) FROM formulary_changes c WHERE c.version_id = v.id AND c.kind = 'add') AS added,
        (SELECT COUNT(*) FROM formulary_changes c WHERE c.version_id = v.id AND c.kind = 'remove') AS removed
        FROM formulary_versions v LEFT JOIN users u ON u.id = v.user_id ORDER BY v.id DESC`) };
    });
    /** A version as it was approved, with its additions and deletions: what the booklet prints. */
    app.get("/formulary/versions/:id", async (req) => {
        allow(req, "formulary");
        const id = parse(zId, req.params.id);
        const v = db().get(`SELECT ${VERSION}, v.listing FROM formulary_versions v LEFT JOIN users u ON u.id = v.user_id WHERE v.id = ?`, [id]);
        if (!v)
            throw notFound("Version");
        const { listing: l, ...rest } = v;
        return { ...rest, ...JSON.parse(l), changes: changes(db(), "c.version_id = ?", [id]) };
    });
    /** Every addition and deletion since the first version, newest first. */
    app.get("/formulary/history", async (req) => { allow(req, "formulary"); return { rows: changes(db(), "c.version_id IS NOT NULL") }; });
    app.post("/formulary/changes", async (req) => {
        allow(req, "formulary", "items");
        const b = parse(z.object({ itemIds: z.array(z.string().trim().min(1).max(40)).min(1, "Choose the medicine").max(5000), kind: z.enum(["add", "remove"]), reason: zReason }), req.body);
        const n = db().tx(() => propose(db(), b.itemIds, b.kind, b.reason, req.ctx.userId));
        if (n)
            audit(req, `formulary.${b.kind}`, "item", b.itemIds.length === 1 ? b.itemIds[0] : null, { n, reason: b.reason, ...(b.itemIds.length > 1 ? { items: b.itemIds.slice(0, 50) } : {}) });
        return { changed: n };
    });
    /** The first list: every active medicine of the catalogue (not supplies or sutures) proposed at once. */
    app.post("/formulary/start", async (req) => {
        allow(req, "formulary", "items");
        const b = parse(z.object({ reason: zReason }), req.body);
        const n = db().tx(() => propose(db(), catalogue(db(), "active = 1").filter((i) => !isSupply(i)).map((i) => i.id), "add", b.reason, req.ctx.userId));
        if (n)
            audit(req, "formulary.add", "item", null, { n, reason: b.reason });
        return { changed: n };
    });
    app.delete("/formulary/changes/:id", async (req) => {
        allow(req, "formulary", "items");
        const id = parse(zId, req.params.id);
        const c = db().get("SELECT item_id, kind, version_id FROM formulary_changes WHERE id = ?", [id]);
        if (!c)
            throw notFound("Change");
        if (c.version_id)
            throw bad("This change is part of an approved version");
        db().run("DELETE FROM formulary_changes WHERE id = ?", [id]);
        audit(req, "formulary.change_removed", "item", c.item_id, { kind: c.kind });
        return { ok: true };
    });
    app.post("/formulary/approve", async (req) => {
        allow(req, "formulary", "items");
        const b = parse(z.object({
            version: z.string({ error: "Give the version a number" }).trim().min(1, "Give the version a number").max(20).transform(asciiDigits),
            approvedOn: zDate.refine((x) => x <= toLocalDate(clockNow()), "The approval date is in the future"),
            approvedBy: z.string({ error: "Write who approved it" }).trim().min(3, "Write who approved it").max(200), note: zLong.optional().transform((v) => v ?? null),
        }), req.body);
        const r = approve(db(), b, req.ctx.userId);
        audit(req, "formulary.approve", "formulary", r.id, { version: b.version, approvedOn: b.approvedOn, approvedBy: b.approvedBy, items: r.items, added: r.added, removed: r.removed });
        return r;
    });
    /** An item's indications and side effects, typed on the formulary screen. */
    app.patch("/formulary/items/:id", async (req) => {
        allow(req, "formulary", "items");
        const id = String(req.params.id);
        const b = parse(z.object({ indications: zLong.optional(), sideEffects: zLong.optional() }).strict(), req.body);
        const before = db().get("SELECT indications, side_effects FROM items WHERE id = ?", [id]);
        if (!before)
            throw notFound("Item");
        const ch = {};
        if (b.indications !== undefined && b.indications !== before.indications)
            ch.indications = [before.indications, b.indications];
        if (b.sideEffects !== undefined && b.sideEffects !== before.side_effects)
            ch.sideEffects = [before.side_effects, b.sideEffects];
        if (Object.keys(ch).length) {
            db().run("UPDATE items SET indications = ?, side_effects = ? WHERE id = ?", [b.indications === undefined ? before.indications : b.indications, b.sideEffects === undefined ? before.side_effects : b.sideEffects, id]);
            audit(req, "items.update", "item", id, ch);
        }
        return { ok: true };
    });
    // ---------------- shortage notices to the prescribers
    /** What is out of stock here now, and was used or stocked lately, with what other pharmacies hold. */
    app.get("/shortages/out", async (req) => { allow(req, "formulary"); return { rows: outNow(db(), req.ctx.locationId) }; });
    app.get("/shortages", async (req) => {
        allow(req, "formulary");
        return { rows: db().all(`SELECT n.id, n.at, n.note, u.display_name AS "user", (SELECT COUNT(*) FROM shortage_notice_lines l WHERE l.notice_id = n.id) AS items
     FROM shortage_notices n LEFT JOIN users u ON u.id = n.user_id WHERE n.location_id = ? ORDER BY n.at DESC, n.id DESC LIMIT 200`, [req.ctx.locationId]) };
    });
    app.get("/shortages/:id", async (req) => { allow(req, "formulary"); return notice(req, parse(zId, req.params.id)); });
    app.post("/shortages", async (req) => {
        allow(req, "formulary", "records");
        const b = parse(z.object({ note: zLong.optional().transform((v) => v ?? null), lines: z.array(z.object({
                itemId: z.string().trim().min(1).max(40), outSince: zDate.nullish().transform((v) => v ?? null),
                alternative: z.string().trim().max(300).nullish().transform((v) => v || null), expected: z.string().trim().max(100).nullish().transform((v) => v || null),
            })).min(1, "Choose the items that are out of stock").max(300) }), req.body);
        const id = db().tx(() => {
            const nid = db().run("INSERT INTO shortage_notices(location_id, at, note, user_id) VALUES (?,?,?,?)", [req.ctx.locationId, nowIso(), b.note, req.ctx.userId]).lastId;
            for (const l of b.lines) {
                if (!db().get("SELECT 1 FROM items WHERE id = ?", [l.itemId]))
                    throw notFound("Item");
                db().run("INSERT INTO shortage_notice_lines(notice_id, item_id, out_since, alternative, expected) VALUES (?,?,?,?,?)", [nid, l.itemId, l.outSince, l.alternative, l.expected]);
            }
            return nid;
        });
        audit(req, "formulary.shortage_notice", "shortage_notice", id, { items: b.lines.length });
        return notice(req, id);
    });
}
function notice(req, id) {
    const n = db().get(`SELECT n.id, n.at, n.note, n.location_id, l.name AS pharmacy, u.display_name AS "user" FROM shortage_notices n JOIN locations l ON l.id = n.location_id
    LEFT JOIN users u ON u.id = n.user_id WHERE n.id = ?`, [id]);
    if (!n || n.location_id !== req.ctx.locationId)
        throw notFound("Notice");
    const { location_id: _l, ...rest } = n;
    return { ...rest, lines: db().all(`SELECT l.item_id AS "itemId", i.name, i.selection_name AS "selectionName", i.strength, i.strength_unit AS "strengthUnit", i.form, l.out_since AS "outSince",
    l.alternative, l.expected FROM shortage_notice_lines l JOIN items i ON i.id = l.item_id WHERE l.notice_id = ? ORDER BY i.name COLLATE NOCASE`, [id]) };
}
/** Items with no usable stock on record here that had some in the last 90 days, or that have a minimum here. */
export function outNow(d, loc) {
    const today = toLocalDate(clockNow());
    const since = new Map();
    for (const e of stockOutsOf({ all: false, loc }, toLocalDate(addDays(parseLocal(today), -90)), today).events)
        if (!e.end)
            since.set(e.itemId, e.start.slice(0, 10));
    const usable = (l) => `(SELECT COALESCE(SUM(b.qty),0) FROM batches b WHERE b.item_id = i.id AND ${l} AND b.is_placeholder = 0 AND (b.expiry_date IS NULL OR b.expiry_date >= ?) AND NOT ${heldSql("b")})`;
    return d.all(`SELECT i.id AS "itemId", i.name, i.selection_name AS "selectionName", i.strength, i.strength_unit AS "strengthUnit", i.form, i.class, i.type, i.ven,
       ${usable("b.location_id <> ?")} AS elsewhere,
       EXISTS (SELECT 1 FROM batches b WHERE b.item_id = i.id AND b.location_id = ? AND b.is_placeholder = 1 AND b.qty > 0) AS temp,
       (SELECT l.alternative FROM shortage_notice_lines l JOIN shortage_notices n ON n.id = l.notice_id WHERE l.item_id = i.id AND n.location_id = ? AND l.alternative IS NOT NULL ORDER BY n.id DESC LIMIT 1) AS "lastAlternative"
     FROM items i WHERE i.active = 1 AND TRIM(COALESCE(i.name,'')) <> '' AND i.name <> i.id
       AND (i.id IN (SELECT value FROM json_each(?)) OR EXISTS (SELECT 1 FROM stock_levels s WHERE s.item_id = i.id AND s.location_id = ? AND s.min_qty > 0))
       AND ${usable("b.location_id = ?")} <= 0.0005
     ORDER BY CASE i.ven WHEN 'V' THEN 0 WHEN 'E' THEN 1 ELSE 2 END, i.name COLLATE NOCASE`, [loc, today, loc, loc, JSON.stringify([...since.keys()]), loc, loc, today])
        .filter((r) => !isSupply(r))
        .map(({ class: _c, type: _t, ...r }) => ({ ...r, elsewhere: round3(r.elsewhere), temp: !!r.temp, outSince: since.get(r.itemId) ?? null }));
}
