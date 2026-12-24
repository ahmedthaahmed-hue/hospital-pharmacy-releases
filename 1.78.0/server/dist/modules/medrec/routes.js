import { z } from "zod";
import { db } from "../../db/index.js";
import { audit, bad, HttpError, notFound, parse, requirePerm, zDate, zId, zOptStr } from "../../lib/http.js";
import { addDays, addHours, nowIso, now as clockNow, parseLocal, toLocalDate, toLocalIso } from "../../lib/time.js";
import { requireFeature } from "../../core/feature-gate.js";
import { zSafetyAck } from "../../core/safety.js";
import { patientInLocation } from "../patients/scope.js";
import { currentStay, locationPatients, staysOf } from "../clinical/stays.js";
import { createOrder } from "../orders/routes.js";
const SOURCES = ["patient", "family", "record", "other"];
const zReason = z.string().trim().max(500, "Keep the reason under 500 letters")
    .refine((v) => (v.match(/\p{L}/gu) ?? []).length >= 3, "Write the reason (3 letters at least)");
const optNum = (msg) => z.preprocess((v) => (v === "" || v == null ? null : Number(v)), z.number({ message: msg }).finite(msg).positive(msg).max(10000, msg).nullable()).optional();
const lineSchema = z.object({
    text: z.string().trim().min(1, "Write the medicine as the patient names it").max(200, "Keep the medicine's name under 200 letters"),
    itemId: zOptStr,
    dose: z.string().trim().max(100).nullish().transform((v) => v || null),
    frequencyHours: optNum("Frequency must be a number of hours"),
    frequencyText: z.string().trim().max(100).nullish().transform((v) => v || null),
    route: z.string().trim().max(60).nullish().transform((v) => v || null),
    source: z.enum(SOURCES, { message: "Choose who said so: the patient, the family or a previous record" }),
});
/** Within 24 hours of admission: the GAHAR / JCI figure. */
const WITHIN_HOURS = 24;
function recOf(d, patientId, stay) {
    return d.get("SELECT * FROM med_recs WHERE patient_id = ? AND stay_from >= ? AND stay_from <= ? ORDER BY id LIMIT 1", [patientId, stay.from, stay.to ?? "9999-12-31"]) ?? null;
}
/** The current stay of an active patient of this pharmacy (409 when discharged). */
function stayHere(req, patientId) {
    const d = db();
    const p = patientInLocation(d, patientId, req.ctx.locationId);
    const stay = currentStay(d, p);
    if (!stay)
        throw new HttpError(409, "The patient is discharged — reconciliation is for a current stay", { code: "not_admitted" });
    return { d, p, stay };
}
function ensureRec(d, req, patientId, stay) {
    const have = recOf(d, patientId, stay);
    if (have)
        return have;
    const at = nowIso();
    d.run("INSERT INTO med_recs(patient_id, stay_from, created_by, created_at, updated_at) VALUES (?,?,?,?,?)", [patientId, stay.from, req.ctx.userId, at, at]);
    return recOf(d, patientId, stay);
}
/** Marks the list reconciled the first time every line has a decision (or none are taken): the 24-hour figure's time. */
function markReconciled(d, req, recId) {
    const r = d.get(`SELECT COUNT(l.id) n, COALESCE(SUM(l.decision IS NULL), 0) open, r.no_home_meds none, r.reconciled_at at
     FROM med_recs r LEFT JOIN med_rec_lines l ON l.rec_id = r.id WHERE r.id = ? GROUP BY r.id`, [recId]);
    if (!r.at && ((r.n > 0 && r.open === 0) || (r.n === 0 && r.none))) {
        d.run("UPDATE med_recs SET reconciled_at = ?, reconciled_by = ?, updated_at = ? WHERE id = ?", [nowIso(), req.ctx.userId, nowIso(), recId]);
        audit(req, "medrec.reconciled", "med_rec", recId);
    }
}
function lineHere(req, id) {
    const d = db();
    const l = d.get("SELECT l.*, r.patient_id FROM med_rec_lines l JOIN med_recs r ON r.id = l.rec_id WHERE l.id = ?", [id]);
    if (!l)
        throw notFound("Home medicine");
    patientInLocation(d, l.patient_id, req.ctx.locationId);
    return l;
}
function assertItem(d, id) {
    if (id && !d.get("SELECT 1 FROM items WHERE id = ?", [id]))
        throw bad("Item not found");
}
/** The whole reconciliation of a stay, for the screen and the printed record. */
function view(d, patientId, stay) {
    const rec = recOf(d, patientId, stay);
    const names = new Map(d.all("SELECT id, display_name FROM users").map((u) => [u.id, u.display_name]));
    const who = (id) => (id ? names.get(id) ?? null : null);
    const lines = rec ? d.all(`SELECT l.*, COALESCE(i.selection_name, i.name) AS item_name, COALESCE(oi.selection_name, oi.name) AS order_item_name, o.status AS order_status,
       o.dose AS order_dose, o.frequency_hours AS order_frequency
     FROM med_rec_lines l LEFT JOIN items i ON i.id = l.item_id LEFT JOIN medication_orders o ON o.id = l.order_id LEFT JOIN items oi ON oi.id = o.item_id
     WHERE l.rec_id = ? ORDER BY l.id`, [rec.id]).map((l) => ({
        id: l.id, text: l.text, itemId: l.item_id, itemName: l.item_name ?? null, dose: l.dose, frequencyHours: l.frequency_hours, frequencyText: l.frequency_text,
        route: l.route, source: l.source, decision: l.decision, reason: l.reason, decidedBy: who(l.decided_by), decidedAt: l.decided_at,
        orderId: l.order_id, order: l.order_id ? { itemName: l.order_item_name, status: l.order_status, dose: l.order_dose, frequencyHours: l.order_frequency } : null,
        discharge: l.discharge, dischargeReason: l.discharge_reason, createdBy: who(l.created_by), createdAt: l.created_at,
    })) : [];
    // the orders of this stay that are still on (active or on hold): what the patient could go home on
    const orders = d.all(`SELECT o.id, COALESCE(i.selection_name, i.name) AS "itemName", o.item_id AS "itemId", o.dose, o.qty_per_dose AS "qtyPerDose", i.unit, o.frequency_hours AS "frequencyHours",
       o.route, o.order_type AS "orderType", o.status, o.start_date AS "startDate", o.duration_days AS "durationDays", o.created_at AS "createdAt"
     FROM medication_orders o JOIN items i ON i.id = o.item_id WHERE o.patient_id = ? AND o.status <> 'stopped' ORDER BY o.created_at, o.id`, [patientId]);
    let dischargeOrders = null;
    try {
        dischargeOrders = rec?.discharge_orders ? JSON.parse(rec.discharge_orders) : null;
    }
    catch {
        dischargeOrders = null;
    }
    const hours = rec?.reconciled_at ? (parseLocal(rec.reconciled_at).getTime() - parseLocal(stay.from).getTime()) / 3_600_000 : null;
    return {
        stay, recId: rec?.id ?? null, noHomeMeds: !!rec?.no_home_meds,
        complete: !!rec && ((lines.length > 0 && lines.every((l) => l.decision)) || (!lines.length && !!rec.no_home_meds)),
        reconciledAt: rec?.reconciled_at ?? null, reconciledBy: who(rec?.reconciled_by ?? null),
        withinHours: hours == null ? null : Math.round(hours * 10) / 10, within24: hours == null ? null : hours <= WITHIN_HOURS,
        dischargeAt: rec?.discharge_at ?? null, dischargeBy: who(rec?.discharge_by ?? null), dischargeOrders,
        lines, orders,
    };
}
export default async function routes(app) {
    // the switch is checked here, once signed in (a 401 stays a 401); work replayed from a pharmacy PC is kept
    app.addHook("preHandler", async (req) => { if (req.ctx?.token !== "replay")
        requireFeature("med_rec"); });
    app.get("/patients/:id", async (req) => {
        const d = db();
        const p = patientInLocation(d, String(req.params.id), req.ctx.locationId);
        const stays = staysOf(d, [p]).get(p.id) ?? [];
        const stay = stays.find((s) => !s.to) ?? stays[stays.length - 1] ?? null;
        if (!stay)
            return { stay: null, recId: null, lines: [], orders: [], complete: false };
        return { ...view(d, p.id, stay), current: !stay.to };
    });
    app.post("/patients/:id/lines", async (req) => {
        requirePerm(req, "orders");
        const b = parse(lineSchema, req.body);
        const { d, p, stay } = stayHere(req, String(req.params.id));
        assertItem(d, b.itemId);
        const id = d.tx(() => {
            const rec = ensureRec(d, req, p.id, stay);
            const at = nowIso();
            const r = d.run(`INSERT INTO med_rec_lines(rec_id, text, item_id, dose, frequency_hours, frequency_text, route, source, created_by, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`, [rec.id, b.text, b.itemId, b.dose, b.frequencyHours ?? null, b.frequencyText, b.route, b.source, req.ctx.userId, at, at]);
            if (rec.no_home_meds)
                d.run("UPDATE med_recs SET no_home_meds = 0, updated_at = ? WHERE id = ?", [at, rec.id]);
            return r.lastId;
        });
        audit(req, "medrec.line_add", "patient", p.id, { lineId: id, text: b.text, itemId: b.itemId, source: b.source });
        return view(d, p.id, stay);
    });
    app.put("/lines/:id", async (req) => {
        requirePerm(req, "orders");
        const id = parse(zId, req.params.id);
        const b = parse(lineSchema, req.body);
        const l = lineHere(req, id);
        const { d, stay } = stayHere(req, l.patient_id);
        assertItem(d, b.itemId);
        d.run("UPDATE med_rec_lines SET text=?, item_id=?, dose=?, frequency_hours=?, frequency_text=?, route=?, source=?, updated_at=? WHERE id=?", [b.text, b.itemId, b.dose, b.frequencyHours ?? null, b.frequencyText, b.route, b.source, nowIso(), id]);
        audit(req, "medrec.line_edit", "patient", l.patient_id, { lineId: id, ...b, before: { text: l.text, itemId: l.item_id, dose: l.dose, frequencyHours: l.frequency_hours, source: l.source } });
        return view(d, l.patient_id, stay);
    });
    app.delete("/lines/:id", async (req) => {
        requirePerm(req, "orders");
        const id = parse(zId, req.params.id);
        const l = lineHere(req, id);
        const { d, stay } = stayHere(req, l.patient_id);
        d.run("DELETE FROM med_rec_lines WHERE id = ?", [id]);
        audit(req, "medrec.line_delete", "patient", l.patient_id, { lineId: id, text: l.text, decision: l.decision, orderId: l.order_id });
        d.tx(() => markReconciled(d, req, l.rec_id));
        return view(d, l.patient_id, stay);
    });
    /**
     * The decision on a home medicine. Continue: an order for it (the catalogue item, its dose and frequency, unless
     * changed here) made by the order code itself — safety checks answer 409 safety_alerts as on the order form, and the
     * line is decided only once the order is saved. Change: an order with the new dose or frequency, with a reason. Stop and
     * hold: a reason. A line already made into an order is not made into another.
     */
    app.post("/lines/:id/decision", async (req) => {
        requirePerm(req, "orders");
        const id = parse(zId, req.params.id);
        const b = parse(z.object({
            decision: z.enum(["continue", "stop", "change", "hold"], { message: "Choose continue, stop, change or hold" }),
            reason: z.string().trim().max(500).nullish().transform((v) => v || null),
            order: z.object({ itemId: zOptStr, dose: zOptStr, frequencyHours: optNum("Frequency must be a number of hours"), qtyPerDose: optNum("Qty per dose must be a number"),
                route: zOptStr, startDate: zDate.optional(), firstDoseTime: z.string().max(5).optional() }).optional(),
            safety: zSafetyAck,
        }), req.body);
        if (b.decision !== "continue")
            parse(zReason, b.reason ?? "");
        const l = lineHere(req, id);
        const { d, p, stay } = stayHere(req, l.patient_id);
        let orderId = l.order_id ?? null;
        if (b.decision === "continue" || b.decision === "change") {
            if (l.order_id)
                throw new HttpError(409, "This home medicine is already an order — change that order instead", { code: "has_order", orderId: l.order_id });
            const itemId = b.order?.itemId ?? l.item_id;
            if (!itemId)
                throw bad("Choose the catalogue item first: the order needs one");
            const item = d.get("SELECT default_route FROM items WHERE id = ?", [itemId]);
            if (!item)
                throw bad("Item not found");
            // (1.75) without a frequency the order was one dose only, and the home medicine silently ended the same day
            // (work replayed from a pharmacy PC is kept as it was done)
            const frequencyHours = b.order?.frequencyHours ?? l.frequency_hours ?? null;
            if (!frequencyHours && req.ctx.token !== "replay")
                throw new HttpError(400, "Choose how often it is taken first: without it the order would be one dose only", { code: "no_frequency" });
            const created = await createOrder(req, {
                patientId: p.id, itemId, dose: b.order?.dose ?? l.dose ?? undefined,
                frequencyHours: frequencyHours ?? undefined, qtyPerDose: b.order?.qtyPerDose ?? undefined,
                route: b.order?.route ?? l.route ?? item.default_route ?? undefined,
                ...(b.order?.startDate ? { startDate: b.order.startDate } : {}), ...(b.order?.firstDoseTime ? { firstDoseTime: b.order.firstDoseTime } : {}),
                safety: b.safety,
            });
            orderId = created.id;
        }
        d.tx(() => {
            d.run("UPDATE med_rec_lines SET decision = ?, reason = ?, order_id = ?, decided_by = ?, decided_at = ?, updated_at = ? WHERE id = ?", [b.decision, b.reason, orderId, req.ctx.userId, nowIso(), nowIso(), id]);
            markReconciled(d, req, l.rec_id);
        });
        audit(req, "medrec.decision", "patient", p.id, { lineId: id, text: l.text, decision: b.decision, reason: b.reason, ...(orderId !== l.order_id ? { orderId } : {}),
            ...(l.decision ? { before: l.decision } : {}) });
        return view(d, p.id, stay);
    });
    /** Asked, and the patient takes no medicines at home (only while no home medicine is listed). */
    app.post("/patients/:id/no-home-meds", async (req) => {
        requirePerm(req, "orders");
        const { on } = parse(z.object({ on: z.boolean() }), req.body);
        const { d, p, stay } = stayHere(req, String(req.params.id));
        d.tx(() => {
            const rec = ensureRec(d, req, p.id, stay);
            if (on && d.get("SELECT 1 FROM med_rec_lines WHERE rec_id = ?", [rec.id]))
                throw new HttpError(409, "Home medicines are listed — remove them first", { code: "has_lines" });
            d.run("UPDATE med_recs SET no_home_meds = ?, updated_at = ? WHERE id = ?", [on ? 1 : 0, nowIso(), rec.id]);
            if (on)
                markReconciled(d, req, rec.id);
        });
        audit(req, "medrec.no_home_meds", "patient", p.id, { on });
        return view(d, p.id, stay);
    });
    /**
     * The discharge comparison: the orders the patient goes home on (they feed the discharge leaflet) and, for each home
     * medicine not continued by an order, whether they take it again at home (resume) or not (stop, with a reason).
     */
    app.post("/patients/:id/discharge", async (req) => {
        requirePerm(req, "orders");
        const b = parse(z.object({
            orderIds: z.array(zId).max(200),
            lines: z.array(z.object({ id: zId, discharge: z.enum(["resume", "stop"]), reason: z.string().trim().max(500).nullish().transform((v) => v || null) })).max(200),
        }), req.body);
        const d = db();
        const p = patientInLocation(d, String(req.params.id), req.ctx.locationId);
        const stay = currentStay(d, p);
        if (!stay)
            throw new HttpError(409, "The patient is discharged already — the comparison is made before discharge", { code: "not_admitted" });
        const rec = recOf(d, p.id, stay);
        if (!rec)
            throw new HttpError(409, "Record the home medicines first (or that none are taken)", { code: "no_rec" });
        const mine = new Set(d.all("SELECT id FROM medication_orders WHERE patient_id = ?", [p.id]).map((o) => o.id));
        if (b.orderIds.some((id) => !mine.has(id)))
            throw bad("An order is not this patient's");
        const lineIds = new Set(d.all("SELECT id FROM med_rec_lines WHERE rec_id = ?", [rec.id]).map((l) => l.id));
        for (const x of b.lines) {
            if (!lineIds.has(x.id))
                throw bad("A home medicine is not on this list");
            if (x.discharge === "stop")
                parse(zReason, x.reason ?? "");
        }
        const at = nowIso();
        d.tx(() => {
            for (const x of b.lines)
                d.run("UPDATE med_rec_lines SET discharge = ?, discharge_reason = ?, updated_at = ? WHERE id = ?", [x.discharge, x.reason, at, x.id]);
            d.run("UPDATE med_recs SET discharge_at = ?, discharge_by = ?, discharge_orders = ?, updated_at = ? WHERE id = ?", [at, req.ctx.userId, JSON.stringify(b.orderIds), at, rec.id]);
        });
        audit(req, "medrec.discharge", "patient", p.id, { orderIds: b.orderIds, lines: b.lines });
        return view(d, p.id, stay);
    });
    /** Admissions of a period at this pharmacy, and whether each was reconciled within 24 hours. */
    app.get("/admissions", async (req) => {
        const q = parse(z.object({ from: zDate.optional(), to: zDate.optional() }), req.query);
        const to = q.to ?? toLocalDate(clockNow());
        const from = q.from ?? toLocalDate(addDays(parseLocal(to), -29));
        return admissions(db(), req.ctx.locationId, from, to);
    });
}
/**
 * Admissions (stays that began in [from, to]) at a pharmacy, or every pharmacy (null), and the 24-hour figure: of the
 * admissions due (24 hours have passed, or they were reconciled), the share reconciled within 24 hours. One not reconciled
 * whose 24 hours have not passed is waiting, and not counted yet.
 */
export function admissions(d, locationId, from, to) {
    const patients = locationPatients(d, locationId);
    const info = new Map(d.all(`SELECT p.id, p.name FROM patients p`).map((p) => [p.id, p.name]));
    const stays = staysOf(d, patients);
    const recs = d.all("SELECT r.*, (SELECT COUNT(*) FROM med_rec_lines l WHERE l.rec_id = r.id) AS n FROM med_recs r");
    const byPatient = new Map();
    for (const r of recs) {
        if (!byPatient.has(r.patient_id))
            byPatient.set(r.patient_id, []);
        byPatient.get(r.patient_id).push(r);
    }
    const now = clockNow();
    const rows = [];
    for (const p of patients)
        for (const s of stays.get(p.id) ?? []) {
            const day = s.from.slice(0, 10);
            if (day < from || day > to)
                continue;
            const rec = (byPatient.get(p.id) ?? []).find((r) => r.stay_from >= s.from && r.stay_from <= (s.to ?? "9999-12-31"));
            const due = addHours(parseLocal(s.from), WITHIN_HOURS);
            const hours = rec?.reconciled_at ? Math.round(((parseLocal(rec.reconciled_at).getTime() - parseLocal(s.from).getTime()) / 3_600_000) * 10) / 10 : null;
            const state = hours != null ? (hours <= WITHIN_HOURS ? "within" : "late")
                : due > now ? "waiting" : s.to ? "not_reconciled" : "overdue";
            rows.push({ patientId: p.id, patientName: info.get(p.id) ?? p.id, department: p.department, active: !s.to, admittedAt: s.from, dischargedAt: s.to,
                reconciledAt: rec?.reconciled_at ?? null, hours, state, lines: rec?.n ?? 0 });
        }
    rows.sort((a, b) => b.admittedAt.localeCompare(a.admittedAt));
    const counted = rows.filter((r) => r.state !== "waiting");
    const within = counted.filter((r) => r.state === "within").length;
    return {
        from, to, rows,
        figure: { admissions: rows.length, due: counted.length, within24: within, late: counted.filter((r) => r.state === "late").length,
            notReconciled: counted.filter((r) => r.state === "overdue" || r.state === "not_reconciled").length, waiting: rows.length - counted.length,
            share: counted.length ? Math.round((within / counted.length) * 1000) / 10 : null, now: toLocalIso(now) },
    };
}
