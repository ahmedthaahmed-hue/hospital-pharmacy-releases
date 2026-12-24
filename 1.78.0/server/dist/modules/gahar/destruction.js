import { z } from "zod";
import { db } from "../../db/index.js";
import { audit, bad, HttpError, notFound, parse, zDate, zId, zNumber } from "../../lib/http.js";
import { now as clockNow, nowIso, toLocalDate } from "../../lib/time.js";
import { round3 } from "../../core/schedule.js";
import { heldSql } from "../../core/fefo.js";
import { COST, moneyVisible, r2 } from "../../core/finance.js";
import { move } from "../stock/service.js";
import { witness, zWitness } from "../records/witness.js";
import { allow } from "./gate.js";
export const DESTROY_REASONS = ["expired", "damaged", "recalled"];
/** What waits to be destroyed at a pharmacy: expired or held stock on the shelf, and write-offs in no completed record. */
export function openStock(d, loc, today = toLocalDate(clockNow())) {
    const shelf = d.all(`SELECT b.id AS batchId, b.item_id AS itemId, i.name AS itemName, i.selection_name AS selectionName, i.unit, i.controlled, b.batch_no AS batchNo, b.expiry_date AS expiry, b.qty, ${COST} AS unitCost,
       (SELECT h.kind FROM batch_holds h WHERE h.active = 1 AND h.item_id = b.item_id AND (h.batch_no IS NULL OR h.batch_no = b.batch_no COLLATE NOCASE) AND (h.location_id IS NULL OR h.location_id = b.location_id) ORDER BY h.kind = 'recall' DESC LIMIT 1) AS hold,
       (SELECT r.id FROM destruction_lines l JOIN destruction_records r ON r.id = l.record_id WHERE l.batch_id = b.id AND l.source = 'shelf' AND r.status = 'draft' LIMIT 1) AS inDraft
     FROM batches b JOIN items i ON i.id = b.item_id
     WHERE b.location_id = ? AND b.is_placeholder = 0 AND b.qty > 0.0005 AND ((b.expiry_date IS NOT NULL AND b.expiry_date < ?) OR ${heldSql("b")})
     ORDER BY i.controlled IS NULL, i.name COLLATE NOCASE, b.expiry_date`, [loc, today])
        .map(({ hold, ...r }) => ({ ...r, source: "shelf", movementId: null, at: null, qty: round3(r.qty), reason: hold === "recall" ? "recalled" : r.expiry && r.expiry < today ? "expired" : "damaged" }));
    const off = d.all(`SELECT m.id AS movementId, m.at, m.reason, b.id AS batchId, b.item_id AS itemId, i.name AS itemName, i.selection_name AS selectionName, i.unit, i.controlled, b.batch_no AS batchNo, b.expiry_date AS expiry,
       ${COST} AS unitCost, -m.qty_delta - ${linked("done")} AS qty,
       (SELECT r.id FROM destruction_lines l JOIN destruction_records r ON r.id = l.record_id WHERE l.movement_id = m.id AND r.status = 'draft' LIMIT 1) AS inDraft
     FROM stock_movements m JOIN batches b ON b.id = m.batch_id JOIN items i ON i.id = b.item_id
     WHERE b.location_id = ? AND b.is_placeholder = 0 AND ${WRITTEN_OFF} ORDER BY i.controlled IS NULL, i.name COLLATE NOCASE, m.at`, [loc])
        .filter((r) => r.qty > 0.0005).map((r) => ({ ...r, source: "written_off", qty: round3(r.qty) }));
    return [...shelf, ...off];
}
/** A write-off made outside this module: what completing a record takes from the shelf is destroyed already. */
const WRITTEN_OFF = `m.kind = 'adjust' AND m.qty_delta < 0 AND m.reason IN ('expired','damaged','recalled') AND IFNULL(m.ref, '') NOT LIKE 'destruction:%'`;
/** How much of movement m is in records of a status. */
const linked = (status) => `COALESCE((SELECT SUM(l.qty) FROM destruction_lines l JOIN destruction_records r ON r.id = l.record_id WHERE l.movement_id = m.id AND r.status = '${status}'), 0)`;
const zText = (max = 300) => z.string().trim().max(max).nullish().transform((v) => v || null);
const zLine = z.object({
    source: z.enum(["shelf", "written_off"]), batchId: zId, movementId: zId.nullish().transform((v) => v ?? null),
    qty: zNumber(z.coerce.number({ error: "Enter the quantity to destroy" }).finite().gt(0, "The quantity must be more than 0").max(10_000_000)).transform(round3)
        .refine((v) => v > 0, "The quantity must be at least 0.001"),
    reason: z.enum(DESTROY_REASONS),
});
const zRecord = z.object({
    heldOn: zDate, place: zText(200), method: zText(200), reference: zText(200), note: zText(1000),
    committee: z.array(z.object({ name: z.string().trim().max(120), job: z.string().trim().max(120).nullish().transform((v) => v || null) })).max(12)
        .transform((a) => a.filter((m) => m.name)).default([]),
    lines: z.array(zLine).max(1000),
});
/** The lines as they may be saved: of this pharmacy, each once, and no more than is there. */
function checkLines(d, loc, lines, own) {
    const seen = new Set();
    for (const l of lines) {
        const k = l.source === "shelf" ? `b${l.batchId}` : `m${l.movementId}`;
        if (seen.has(k))
            throw bad("The same stock is listed twice");
        seen.add(k);
        const b = d.get(`SELECT b.qty, b.batch_no, i.name FROM batches b JOIN items i ON i.id = b.item_id
      WHERE b.id = ? AND b.location_id = ? AND b.is_placeholder = 0`, [l.batchId, loc]);
        if (!b)
            throw notFound("Batch");
        let left = b.qty;
        if (l.source === "written_off") {
            const m = d.get(`SELECT -m.qty_delta - ${linked("done")} AS q FROM stock_movements m WHERE m.id = ? AND m.batch_id = ? AND ${WRITTEN_OFF}`, [l.movementId, l.batchId]);
            if (!m)
                throw bad(`${b.name}, batch ${b.batch_no}: that write-off is not there`);
            left = m.q;
        }
        if (l.qty > round3(left) + 0.0005)
            throw new HttpError(409, `${b.name}, batch ${b.batch_no}: only ${round3(left)} left to destroy`, { code: "destroy_changed" });
        const other = d.get(`SELECT r.id FROM destruction_lines x JOIN destruction_records r ON r.id = x.record_id WHERE r.status = 'draft' AND r.id IS NOT ?
      AND ${l.source === "shelf" ? "x.source = 'shelf' AND x.batch_id = ?" : "x.movement_id = ?"} LIMIT 1`, [own, l.source === "shelf" ? l.batchId : l.movementId]);
        if (other)
            throw bad(`${b.name}, batch ${b.batch_no} is already in another draft`);
    }
}
function saveLines(d, id, lines) {
    d.run("DELETE FROM destruction_lines WHERE record_id = ?", [id]);
    for (const l of lines)
        d.run("INSERT INTO destruction_lines(record_id, batch_id, source, movement_id, qty, reason) VALUES (?,?,?,?,?,?)", [id, l.batchId, l.source, l.source === "written_off" ? l.movementId : null, l.qty, l.reason]);
}
export function createRecord(d, loc, b, userId, at = nowIso()) {
    return d.tx(() => {
        checkLines(d, loc, b.lines, null);
        const id = d.run("INSERT INTO destruction_records(location_id, held_on, place, method, committee, reference, note, created_by, created_at) VALUES (?,?,?,?,?,?,?,?,?)", [loc, b.heldOn, b.place, b.method, JSON.stringify(b.committee), b.reference, b.note, userId, at]).lastId;
        saveLines(d, id, b.lines);
        return id;
    });
}
/** Completes a draft: its number, the shelf stock out of stock, and each line's cost and controlled mark kept as they are now. */
export function completeRecord(d, id, userId, witnessId, at = nowIso()) {
    return d.tx(() => {
        const r = d.get("SELECT * FROM destruction_records WHERE id = ?", [id]);
        if (!r)
            throw notFound("Record");
        if (r.status !== "draft")
            throw new HttpError(409, `This record is already completed (no. ${r.no}/${r.year})`, { code: "already_done" });
        const lines = d.all("SELECT id, batch_id AS batchId, source, movement_id AS movementId, qty, reason FROM destruction_lines WHERE record_id = ?", [id]);
        if (!lines.length)
            throw bad("Choose what is destroyed first");
        if (!r.method)
            throw bad("Write how it is destroyed");
        if (JSON.parse(r.committee).length < 2)
            throw bad("Write the committee: at least two names");
        if (r.held_on > at.slice(0, 10))
            throw bad("The day of the destruction is in the future");
        checkLines(d, r.location_id, lines, id);
        for (const l of lines) {
            let mv = l.movementId;
            if (l.source === "shelf") {
                move(d, l.batchId, "adjust", -l.qty, userId, "Destroyed (destruction record)", at, `destruction:${id}`, l.reason);
                mv = d.get("SELECT MAX(id) AS id FROM stock_movements WHERE batch_id = ? AND ref = ?", [l.batchId, `destruction:${id}`]).id;
            }
            d.run(`UPDATE destruction_lines SET movement_id = ?, unit_cost = (SELECT ${COST} FROM batches b JOIN items i ON i.id = b.item_id WHERE b.id = destruction_lines.batch_id),
        controlled = (SELECT i.controlled FROM batches b JOIN items i ON i.id = b.item_id WHERE b.id = destruction_lines.batch_id) WHERE id = ?`, [mv, l.id]);
        }
        const year = Number(r.held_on.slice(0, 4));
        const no = (d.get("SELECT MAX(no) AS m FROM destruction_records WHERE location_id = ? AND year = ?", [r.location_id, year]).m ?? 0) + 1;
        d.run("UPDATE destruction_records SET status = 'done', no = ?, year = ?, done_by = ?, done_at = ?, witness_id = ? WHERE id = ?", [no, year, userId, at, witnessId, id]);
        return { no, year, lines: lines.length };
    });
}
const holdsControlled = (d, id) => !!d.get(`SELECT 1 FROM destruction_lines l JOIN batches b ON b.id = l.batch_id JOIN items i ON i.id = b.item_id WHERE l.record_id = ? AND i.controlled IS NOT NULL`, [id]);
const HEAD = `r.id, r.status, r.no, r.year, r.held_on AS "heldOn", r.place, r.method, r.reference, r.note, r.committee, r.created_at AS "createdAt", r.done_at AS "doneAt", l.name AS pharmacy,
  c.display_name AS "createdBy", dn.display_name AS "doneBy", w.display_name AS witness`;
const FROM = `destruction_records r JOIN locations l ON l.id = r.location_id LEFT JOIN users c ON c.id = r.created_by LEFT JOIN users dn ON dn.id = r.done_by LEFT JOIN users w ON w.id = r.witness_id`;
export function recordOf(d, id, loc, money) {
    const r = d.get(`SELECT ${HEAD} FROM ${FROM} WHERE r.id = ? AND r.location_id = ?`, [id, loc]);
    if (!r)
        throw notFound("Record");
    const lines = d.all(`SELECT x.id, x.source, x.batch_id AS "batchId", x.movement_id AS "movementId", x.qty, x.reason, b.item_id AS "itemId", i.name AS "itemName", i.selection_name AS "selectionName", i.strength, i.strength_unit AS "strengthUnit",
       i.form, i.unit, b.batch_no AS "batchNo", b.expiry_date AS expiry, CASE WHEN r.status = 'done' THEN x.controlled ELSE i.controlled END AS controlled,
       CASE WHEN r.status = 'done' THEN x.unit_cost ELSE ${COST} END AS "unitCost"
     FROM destruction_lines x JOIN destruction_records r ON r.id = x.record_id JOIN batches b ON b.id = x.batch_id JOIN items i ON i.id = b.item_id WHERE x.record_id = ? ORDER BY i.name COLLATE NOCASE, b.expiry_date`, [id]);
    const priced = lines.filter((l) => l.unitCost != null);
    return { ...r, committee: JSON.parse(r.committee), needsWitness: lines.some((l) => l.controlled),
        lines: lines.map((l) => (money ? { ...l, value: l.unitCost == null ? null : r2(l.unitCost * l.qty) } : { ...l, unitCost: undefined })),
        ...(money ? { /* of the lines as printed */ value: r2(priced.reduce((n, l) => n + r2(l.unitCost * l.qty), 0)), unpriced: lines.length - priced.length } : {}) };
}
export default async function destruction(app) {
    const F = "destruction_records";
    const idOf = (req) => parse(zId, req.params.id);
    const draft = (req) => {
        const r = db().get("SELECT status, location_id, no, year FROM destruction_records WHERE id = ?", [idOf(req)]);
        if (!r || r.location_id !== req.ctx.locationId)
            throw notFound("Record");
        if (r.status !== "draft")
            throw new HttpError(409, `This record is already completed (no. ${r.no}/${r.year})`, { code: "already_done" });
    };
    app.get("/destruction/open", async (req) => {
        allow(req, F, "records", "reports", "stock.adjust");
        const money = moneyVisible(req);
        return { money, rows: openStock(db(), req.ctx.locationId).map((r) => (money ? r : { ...r, unitCost: null })) };
    });
    app.get("/destruction", async (req) => {
        allow(req, F, "records", "reports", "stock.adjust");
        const rows = db().all(`SELECT ${HEAD}, (SELECT COUNT(*) FROM destruction_lines x WHERE x.record_id = r.id) AS lines FROM ${FROM}
      WHERE r.location_id = ? ORDER BY r.status = 'done', r.held_on DESC, r.id DESC LIMIT 500`, [req.ctx.locationId]);
        return { rows: rows.map((r) => ({ ...r, committee: JSON.parse(r.committee) })) };
    });
    app.get("/destruction/:id", async (req) => {
        allow(req, F, "records", "reports", "stock.adjust");
        return recordOf(db(), idOf(req), req.ctx.locationId, moneyVisible(req));
    });
    app.post("/destruction", async (req) => {
        allow(req, F, "stock.adjust");
        const b = parse(zRecord, req.body);
        const id = createRecord(db(), req.ctx.locationId, b, req.ctx.userId);
        audit(req, "destruction.create", "destruction", id, { lines: b.lines.length });
        return recordOf(db(), id, req.ctx.locationId, moneyVisible(req));
    });
    app.put("/destruction/:id", async (req) => {
        allow(req, F, "stock.adjust");
        const id = idOf(req);
        const b = parse(zRecord, req.body);
        db().tx(() => {
            draft(req);
            checkLines(db(), req.ctx.locationId, b.lines, id);
            db().run("UPDATE destruction_records SET held_on = ?, place = ?, method = ?, committee = ?, reference = ?, note = ? WHERE id = ?", [b.heldOn, b.place, b.method, JSON.stringify(b.committee), b.reference, b.note, id]);
            saveLines(db(), id, b.lines);
        });
        audit(req, "destruction.update", "destruction", id, { lines: b.lines.length });
        return recordOf(db(), id, req.ctx.locationId, moneyVisible(req));
    });
    app.delete("/destruction/:id", async (req) => {
        allow(req, F, "stock.adjust");
        draft(req);
        db().run("DELETE FROM destruction_records WHERE id = ?", [idOf(req)]);
        audit(req, "destruction.delete", "destruction", idOf(req));
        return { ok: true };
    });
    app.post("/destruction/:id/complete", async (req) => {
        allow(req, F, "stock.adjust");
        const id = idOf(req);
        draft(req);
        const b = parse(z.object({ witness: zWitness }), req.body ?? {});
        const w = holdsControlled(db(), id) ? witness(req, b.witness, "destroy") : null;
        const r = completeRecord(db(), id, req.ctx.userId, w);
        audit(req, "destruction.complete", "destruction", id, { no: r.no, year: r.year, lines: r.lines, ...(w ? { witness: w } : {}) });
        return recordOf(db(), id, req.ctx.locationId, moneyVisible(req));
    });
}
