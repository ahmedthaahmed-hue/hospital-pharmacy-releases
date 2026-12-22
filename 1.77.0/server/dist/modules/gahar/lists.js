import { z } from "zod";
import { db } from "../../db/index.js";
import { audit, bad, notFound, parse, zDate } from "../../lib/http.js";
import { now as clockNow, nowIso, parseLocal, toLocalDate } from "../../lib/time.js";
import { catalogue, ingredientsOf, looksConcentrated } from "./catalogue.js";
import { allow } from "./gate.js";
export const LISTS = ["high_alert", "lasa"];
const row = (i) => ({ id: i.id, name: i.name, tallMan: i.tall_man_name, selectionName: i.selection_name, ingredient: i.active_ingredient, strength: i.strength,
    strengthUnit: i.strength_unit, form: i.form, concentrated: i.concentrated_electrolyte === 1, highAlert: !!i.high_alert });
/** The same day a year later (29 February: 28 February). */
export function yearAfter(date) {
    const d = parseLocal(date), m = d.getMonth();
    d.setFullYear(d.getFullYear() + 1);
    if (d.getMonth() !== m)
        d.setDate(0);
    return toLocalDate(d);
}
const same = (s) => s.trim().replace(/\s+/g, " ").toLowerCase();
export function safetyLists(d, today = toLocalDate(clockNow())) {
    const items = catalogue(d, "active = 1");
    const high = items.filter((i) => i.high_alert || i.concentrated_electrolyte === 1);
    const groups = new Map();
    for (const i of items)
        if (i.lasa_group?.trim()) {
            const k = same(i.lasa_group);
            (groups.get(k) ?? groups.set(k, { name: i.lasa_group.trim(), items: [] }).get(k)).items.push(i);
        }
    const lasa = [...groups.values()].sort((a, b) => a.name.localeCompare(b.name));
    // tall-man names with no group: they are on the list on their own (nothing says what they look like)
    const alone = items.filter((i) => i.tall_man_name?.trim() && !i.lasa_group?.trim());
    const ids = { high_alert: high.map((i) => i.id), lasa: [...lasa.flatMap((g) => g.items), ...alone].map((i) => i.id) };
    const approval = (list) => {
        const a = d.get(`SELECT a.*, u.display_name AS "user" FROM safety_list_approvals a LEFT JOIN users u ON u.id = a.user_id WHERE a.list = ? ORDER BY a.approved_on DESC, a.id DESC LIMIT 1`, [list]);
        if (!a)
            return null;
        const then = new Set(JSON.parse(a.item_ids)), nowIds = new Set(ids[list]);
        const due = yearAfter(a.approved_on);
        return { approvedOn: a.approved_on, approvedBy: a.approved_by, note: a.note, user: a.user, due, overdue: today > due,
            added: [...nowIds].filter((x) => !then.has(x)).length, removed: [...then].filter((x) => !nowIds.has(x)).length };
    };
    return {
        highAlert: { concentrated: high.filter((i) => i.concentrated_electrolyte === 1).map(row), others: high.filter((i) => i.concentrated_electrolyte !== 1).map(row), approval: approval("high_alert") },
        lasa: { groups: lasa.map((g) => ({ name: g.name, items: g.items.map(row) })), alone: alone.map(row), approval: approval("lasa") },
        // injections that read as concentrated electrolytes and nobody decided yet
        suggested: items.filter((i) => i.concentrated_electrolyte == null && looksConcentrated(i, ingredientsOf(i))).map(row),
        ids,
    };
}
export default async function lists(app) {
    app.get("/lists", async (req) => {
        allow(req, "safety_lists");
        const { ids: _ids, ...l } = safetyLists(db());
        return { ...l, approvals: db().all(`SELECT a.id, a.list, a.approved_on AS "approvedOn", a.approved_by AS "approvedBy", a.note, json_array_length(a.item_ids) AS items, u.display_name AS "user"
      FROM safety_list_approvals a LEFT JOIN users u ON u.id = a.user_id ORDER BY a.approved_on DESC, a.id DESC LIMIT 100`) };
    });
    /** Marks an item a concentrated electrolyte (it is then high-alert too), or says that it is not one. */
    app.put("/lists/items/:id", async (req) => {
        allow(req, "safety_lists", "safety.rules");
        const id = String(req.params.id);
        const b = parse(z.object({ concentrated: z.boolean() }), req.body);
        const d = db();
        const it = d.get("SELECT high_alert FROM items WHERE id = ?", [id]);
        if (!it)
            throw notFound("Item");
        d.run("UPDATE items SET concentrated_electrolyte = ?, high_alert = CASE WHEN ? THEN 1 ELSE high_alert END WHERE id = ?", [b.concentrated ? 1 : 0, b.concentrated ? 1 : 0, id]);
        audit(req, "safety.concentrated", "item", id, { concentrated: b.concentrated, ...(b.concentrated && !it.high_alert ? { highAlert: true } : {}) });
        return { ok: true };
    });
    /** The yearly approval of a list, as it is now. */
    app.post("/lists/approvals", async (req) => {
        allow(req, "safety_lists", "safety.rules");
        const today = toLocalDate(clockNow());
        const b = parse(z.object({ list: z.enum(LISTS), approvedOn: zDate.refine((x) => x <= today, "The approval date is in the future"),
            approvedBy: z.string({ error: "Write who approved it" }).trim().min(3, "Write who approved it").max(200), note: z.string().trim().max(500).nullish().transform((v) => v || null) }), req.body);
        const ids = safetyLists(db()).ids[b.list];
        if (!ids.length)
            throw bad("The list is empty: mark the medicines first (Safety → High-alert, look-alike and dose limits)");
        const id = db().run("INSERT INTO safety_list_approvals(list, approved_on, approved_by, note, item_ids, user_id, at) VALUES (?,?,?,?,?,?,?)", [b.list, b.approvedOn, b.approvedBy, b.note, JSON.stringify(ids), req.ctx.userId, nowIso()]).lastId;
        audit(req, "safety.list_approve", "safety_list", id, { list: b.list, approvedOn: b.approvedOn, approvedBy: b.approvedBy, items: ids.length });
        return { id, items: ids.length };
    });
}
