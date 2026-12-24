import { z } from "zod";
import { db } from "../../db/index.js";
import { audit, bad, HttpError, parse, zDate, zId } from "../../lib/http.js";
import { nowIso } from "../../lib/time.js";
import { featureOn } from "../../core/feature-gate.js";
import { reportScope, locSql } from "../../core/finance.js";
import { propose } from "../gahar/formulary.js";
import { gate, itemExists, mine, today, zPast, zPeriod, zScope, zText, zWhy } from "./shared.js";
const FEATURE = "item_requests";
const zRequest = z.object({
    kind: z.enum(["buy", "add", "remove"]), itemId: z.string().trim().max(40).nullish().transform((v) => v || null),
    medicine: zText(200), quantity: zText(100), reason: zWhy, alternatives: zText(500),
    doctor: z.string({ error: "Write who asks for it" }).trim().min(2, "Write who asks for it").max(120),
    departmentId: zId.nullish().transform((v) => v ?? null), patientId: z.string().trim().max(40).nullish().transform((v) => v || null), urgency: z.enum(["routine", "urgent", "emergency"]).default("routine"),
});
const ROW = `r.id, r.location_id AS "locationId", l.name AS "locationName", r.kind, r.medicine, r.item_id AS "itemId", COALESCE(NULLIF(i.selection_name, ''), i.name) AS "itemName", r.quantity, r.reason, r.alternatives, r.doctor,
  r.department_id AS "departmentId", dp.name AS "departmentName", r.patient_id AS "patientId", p.name AS "patientName", r.urgency, r.status, r.decided_by AS "decidedBy", r.decided_on AS "decidedOn", r.decision_note AS "decisionNote",
  r.valid_until AS "validUntil", r.bought_on AS "boughtOn", r.bought_note AS "boughtNote", r.at, u.display_name AS "user",
  EXISTS (SELECT 1 FROM formulary_items f WHERE f.item_id = r.item_id) AS "onFormulary", EXISTS (SELECT 1 FROM formulary_changes c WHERE c.item_id = r.item_id AND c.version_id IS NULL AND c.kind = r.kind) AS "waitingChange"
  FROM item_requests r JOIN locations l ON l.id = r.location_id LEFT JOIN items i ON i.id = r.item_id LEFT JOIN departments dp ON dp.id = r.department_id LEFT JOIN patients p ON p.id = r.patient_id LEFT JOIN users u ON u.id = r.user_id`;
/** waiting | approved | refused | expired (an approval whose last day passed before it was bought) | bought */
const stateOf = (r) => (r.boughtOn ? "bought" : r.status === "approved" && r.validUntil && r.validUntil < today() ? "expired" : r.status);
const seen = (r) => ({ ...r, onFormulary: !!r.onFormulary, waitingChange: !!r.waitingChange, state: stateOf(r) });
const own = (req, id) => mine(req, db().get(`SELECT ${ROW} WHERE r.id = ?`, [id]), "Request");
const one = (req, id) => seen(own(req, id));
function check(req, b, loc = req.ctx.locationId) {
    if (b.itemId)
        itemExists(b.itemId);
    if (b.kind === "remove" && !b.itemId)
        throw bad("Choose the medicine to take off the formulary");
    const medicine = b.medicine ?? (b.itemId ? db().get("SELECT COALESCE(NULLIF(selection_name, ''), name) AS n FROM items WHERE id = ?", [b.itemId]).n : null);
    if (!medicine)
        throw bad("Write the medicine asked for");
    if (b.departmentId && !db().get("SELECT 1 FROM departments WHERE id = ?", [b.departmentId]))
        throw bad("Choose the department");
    // (a patient of this pharmacy, or of none)
    if (b.patientId && !db().get("SELECT 1 FROM patients p LEFT JOIN departments d ON d.id = p.department_id WHERE p.id = ? AND (d.location_id IS NULL OR d.location_id = ?)", [b.patientId, loc]))
        throw bad("No patient of this pharmacy has this ID");
    return { ...b, medicine };
}
/** An approved addition or deletion waits in the formulary: done | already (there, or as asked) | off | no_item. */
function toFormulary(req, r) {
    if (r.kind === "buy")
        return null;
    if (!featureOn("formulary"))
        return "off";
    if (!r.itemId)
        return "no_item";
    const n = propose(db(), [r.itemId], r.kind, r.reason, req.ctx.userId);
    if (n)
        audit(req, `formulary.${r.kind}`, "item", r.itemId, { n, reason: r.reason });
    return n ? "done" : "already";
}
/** What was asked for in a period: the totals of the list, the printed sheet and the GAHAR evidence. */
export function requestFigures(s, from, to) {
    const l = locSql(s, "r.location_id");
    const rows = db().all(`SELECT ${ROW} WHERE ${l.sql} AND r.at >= ? AND r.at <= ? ORDER BY r.at DESC, r.id DESC`, [...l.params, `${from}T00:00:00`, `${to}T23:59:59`]).map(seen);
    const n = (f) => rows.filter(f).length;
    const by = new Map();
    for (const r of rows.filter((x) => x.kind === "buy")) {
        const k = r.itemId ?? r.medicine.trim().toLowerCase(), x = by.get(k) ?? by.set(k, { medicine: r.itemName ?? r.medicine, n: 0, bought: 0 }).get(k);
        x.n++;
        if (r.boughtOn)
            x.bought++;
    }
    return { rows, totals: { all: rows.length, buy: n((r) => r.kind === "buy"), add: n((r) => r.kind === "add"), remove: n((r) => r.kind === "remove"), waiting: n((r) => r.status === "waiting"), approved: n((r) => r.status === "approved"),
            refused: n((r) => r.status === "refused"), bought: n((r) => !!r.boughtOn), expired: n((r) => r.state === "expired"), urgent: n((r) => r.urgency !== "routine") },
        medicines: [...by.values()].sort((a, b) => b.n - a.n || a.medicine.localeCompare(b.medicine)).slice(0, 50) };
}
export default async function requests(app) {
    app.get("/requests", async (req) => {
        gate(req, FEATURE, "records");
        const q = parse(z.object({ ...zScope, ...zPeriod }), req.query), to = q.to ?? today();
        return { from: q.from ?? `${to.slice(0, 4)}-01-01`, to, ...requestFigures(reportScope(req, q), q.from ?? `${to.slice(0, 4)}-01-01`, to) };
    });
    app.get("/requests/:id", async (req) => { gate(req, FEATURE, "records"); return one(req, parse(zId, req.params.id)); });
    app.post("/requests", async (req) => {
        gate(req, FEATURE, "records");
        const b = check(req, parse(zRequest, req.body));
        const id = db().run("INSERT INTO item_requests(location_id, kind, medicine, item_id, quantity, reason, alternatives, doctor, department_id, patient_id, urgency, user_id, at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)", [req.ctx.locationId, b.kind, b.medicine, b.itemId, b.quantity, b.reason, b.alternatives, b.doctor, b.departmentId, b.patientId, b.urgency, req.ctx.userId, nowIso(), nowIso()]).lastId;
        audit(req, "item.request_add", "item_request", id, { kind: b.kind, medicine: b.medicine, doctor: b.doctor, urgency: b.urgency, reason: b.reason });
        return one(req, id);
    });
    app.put("/requests/:id", async (req) => {
        gate(req, FEATURE, "records");
        const r = own(req, parse(zId, req.params.id));
        if (r.status !== "waiting")
            throw new HttpError(409, "This request is already decided");
        const b = check(req, parse(zRequest, req.body), r.locationId);
        db().run("UPDATE item_requests SET kind = ?, medicine = ?, item_id = ?, quantity = ?, reason = ?, alternatives = ?, doctor = ?, department_id = ?, patient_id = ?, urgency = ?, updated_at = ? WHERE id = ?", [b.kind, b.medicine, b.itemId, b.quantity, b.reason, b.alternatives, b.doctor, b.departmentId, b.patientId, b.urgency, nowIso(), r.id]);
        audit(req, "item.request_edit", "item_request", r.id, { medicine: b.medicine });
        return one(req, r.id);
    });
    app.delete("/requests/:id", async (req) => {
        gate(req, FEATURE, "records");
        const r = own(req, parse(zId, req.params.id));
        if (r.status !== "waiting")
            throw new HttpError(409, "This request is already decided");
        db().run("DELETE FROM item_requests WHERE id = ?", [r.id]);
        audit(req, "item.request_delete", "item_request", r.id, { medicine: r.medicine, doctor: r.doctor });
        return { ok: true };
    });
    app.post("/requests/:id/decide", async (req) => {
        gate(req, FEATURE, "items");
        const r = own(req, parse(zId, req.params.id));
        const b = parse(z.object({ decision: z.enum(["approved", "refused"]), decidedBy: z.string({ error: "Write who decided" }).trim().min(3, "Write who decided").max(200), decidedOn: zPast("The date of the decision is in the future"),
            note: zText(500), validUntil: zDate.nullish().transform((v) => v ?? null) }), req.body);
        if (r.status !== "waiting")
            throw new HttpError(409, "This request is already decided");
        if (b.decidedOn < r.at.slice(0, 10))
            throw bad("The decision is dated before the request");
        if (b.decision === "refused" && !b.note)
            throw bad("Write why it is refused");
        if (b.validUntil && b.validUntil < b.decidedOn)
            throw bad("The approval ends before it starts");
        const valid = b.decision === "approved" && r.kind === "buy" ? b.validUntil : null;
        const formulary = db().tx(() => {
            db().run("UPDATE item_requests SET status = ?, decided_by = ?, decided_on = ?, decision_note = ?, valid_until = ?, decided_user_id = ?, updated_at = ? WHERE id = ?", [b.decision, b.decidedBy, b.decidedOn, b.note, valid, req.ctx.userId, nowIso(), r.id]);
            return b.decision === "approved" ? toFormulary(req, r) : null;
        });
        audit(req, `item.request_${b.decision}`, "item_request", r.id, { kind: r.kind, medicine: r.medicine, decidedBy: b.decidedBy, validUntil: valid, note: b.note });
        return { ...one(req, r.id), formulary };
    });
    /** The catalogue item of a medicine asked for by name; an approved addition then waits in the formulary. */
    app.post("/requests/:id/item", async (req) => {
        gate(req, FEATURE, "items");
        const r = own(req, parse(zId, req.params.id));
        const b = parse(z.object({ itemId: z.string({ error: "Choose the item" }).trim().min(1, "Choose the item") }), req.body);
        itemExists(b.itemId);
        const formulary = db().tx(() => {
            db().run("UPDATE item_requests SET item_id = ?, updated_at = ? WHERE id = ?", [b.itemId, nowIso(), r.id]);
            return r.status === "approved" ? toFormulary(req, { ...r, itemId: b.itemId }) : null;
        });
        audit(req, "item.request_item", "item_request", r.id, { medicine: r.medicine, itemId: b.itemId });
        return { ...one(req, r.id), formulary };
    });
    /** Bought (with the day and what was bought), or not after all. */
    app.post("/requests/:id/bought", async (req) => {
        gate(req, FEATURE, "records");
        const r = own(req, parse(zId, req.params.id));
        const b = parse(z.object({ on: zPast("The date is in the future").nullable(), note: zText(300) }), req.body);
        if (r.kind !== "buy")
            throw bad("Only a medicine to buy is marked as bought");
        if (b.on && r.status !== "approved")
            throw new HttpError(409, "Record the decision first");
        if (b.on && b.on < r.at.slice(0, 10))
            throw bad("It cannot be bought before it was asked for");
        db().run("UPDATE item_requests SET bought_on = ?, bought_note = ?, updated_at = ? WHERE id = ?", [b.on, b.on ? b.note : null, nowIso(), r.id]);
        audit(req, b.on ? "item.request_bought" : "item.request_not_bought", "item_request", r.id, { medicine: r.medicine, on: b.on, note: b.note });
        return one(req, r.id);
    });
}
