import { z } from "zod";
import { db } from "../../db/index.js";
import { audit, bad, can, HttpError, notFound, parse, requirePerm, zDate, zDateTime, zId } from "../../lib/http.js";
import { addHours, now as clockNow, nowIso, toLocalDate, toLocalIso } from "../../lib/time.js";
import { available, dispensable, dispenseFEFO, returnToStock } from "../../core/fefo.js";
import { round3 } from "../../core/schedule.js";
import { doseAmount, gateSafety, hasLog, logSafety, orderCandidate, safetyAlerts, zSafetyAck } from "../../core/safety.js";
import { patientInLocation } from "../patients/scope.js";
import { isReplay, needs, range, reader, recordNo, zRange, zText } from "../quality/shared.js";
import { witness, zWitness } from "../records/witness.js";
import { zMaybe, zTyped } from "../labs/routes.js";
import { planOf } from "./plan.js";
const F = "iv_prep";
/** A dispense this many hours old or newer is what the worksheets are filled from (yesterday's run, for today's doses). */
export const DISPENSED_HOURS = 48;
const STOCK_NOTE = "IV preparation";
const NAME = "COALESCE(NULLIF(TRIM(i.selection_name), ''), i.name)";
/* ---------------- cards ---------------- */
const CARD = `SELECT c.*, ${NAME} AS item, i.active AS item_active, w.display_name AS writer, a.display_name AS approver, e.display_name AS ender
  FROM iv_cards c JOIN items i ON i.id = c.item_id LEFT JOIN users w ON w.id = c.written_by LEFT JOIN users a ON a.id = c.approved_by LEFT JOIN users e ON e.id = c.ended_by`;
const cardView = (r) => ({
    id: r.id, itemId: r.item_id, version: r.version, status: r.status, vialAmount: r.vial_amount, vialUnit: r.vial_unit, solvent: r.solvent, solventMl: r.solvent_ml, vialMl: r.vial_ml,
    diluents: JSON.parse(r.diluents || "[]"), finalMl: r.final_ml, concMin: r.conc_min, concMax: r.conc_max, rate: r.rate, roomHours: r.room_hours, fridgeHours: r.fridge_hours, protectLight: !!r.protect_light,
    notes: r.notes, source: r.source, writtenBy: r.writer, writtenAt: r.written_at, approvedBy: r.approver, approvedAt: r.approved_at,
    item: r.item, endedBy: r.ender, endedAt: r.ended_at, endReason: r.end_reason,
});
const approvedCard = (d, itemId) => { const r = d.get(`${CARD} WHERE c.item_id = ? AND c.status = 'approved' ORDER BY c.id DESC LIMIT 1`, [itemId]); return r ? cardView(r) : null; };
const plus = (what) => zMaybe(what).refine((v) => v == null || v > 0, `${what} must be more than zero`);
const zCard = z.object({
    itemId: z.string().trim().min(1, "Choose the item"), vialAmount: plus("The drug in a vial"), vialUnit: zText(20), solvent: zText(120), solventMl: plus("The solvent added"), vialMl: plus("The volume in the vial"),
    diluents: z.array(z.object({ itemId: zText(30), name: z.string().trim().min(1).max(120) })).max(12).default([]), finalMl: plus("The final volume"),
    concMin: plus("The lowest concentration"), concMax: plus("The highest concentration"), rate: zText(200), roomHours: plus("The time at room temperature"), fridgeHours: plus("The time in the fridge"),
    protectLight: z.boolean().default(false), notes: zText(1000), source: z.string().trim().min(3, "Write the reference the card comes from").max(300),
});
function checkCard(d, b) {
    if (!d.get("SELECT 1 FROM items WHERE id = ?", [b.itemId]))
        throw notFound("Item");
    if (b.vialAmount != null && !b.vialUnit)
        throw bad("Write the unit of the drug in a vial (mg, g, units)");
    if ((b.concMin != null || b.concMax != null) && !b.vialUnit)
        throw bad("Write the unit of the drug in a vial: the concentration limits are counted in it");
    if (b.concMin != null && b.concMax != null && b.concMin > b.concMax)
        throw bad("The lowest concentration is above the highest");
    if (b.solventMl != null && b.vialMl != null && b.vialMl < b.solventMl)
        throw bad("The volume in the vial after dissolving is less than what is added: check both");
}
const cardValues = (b) => [b.vialAmount, b.vialUnit, b.solvent, b.solventMl, b.vialMl, JSON.stringify(b.diluents), b.finalMl, b.concMin, b.concMax, b.rate, b.roomHours, b.fridgeHours, b.protectLight ? 1 : 0, b.notes, b.source];
const CARD_COLS = ["vial_amount", "vial_unit", "solvent", "solvent_ml", "vial_ml", "diluents", "final_ml", "conc_min", "conc_max", "rate", "room_hours", "fridge_hours", "protect_light", "notes", "source"];
/** Writing a card: those who write or check orders, or keep the safety rules. Approving: the last two, and never the writer. */
const APPROVERS = ["orders.verify", "safety.rules"];
function mayWrite(req) { if (![...APPROVERS, "orders"].some((p) => can(req.ctx, p)))
    requirePerm(req, "orders"); needs(req, [...APPROVERS, "orders"].find((p) => can(req.ctx, p)), F); }
function mayApprove(req) {
    const p = APPROVERS.find((x) => can(req.ctx, x));
    if (!p)
        throw new HttpError(403, "A card is approved by a pharmacist who may verify orders or keep the safety rules");
    needs(req, p, F);
}
/**
 * The dispensed lines of an item a worksheet can still use: those of the order (or, for a diluent, any the patient was
 * given), less what other worksheets took and what came back to stock. A return is taken off the newest lines of its
 * batch, then off the newest of all.
 */
export function pool(d, o, now = clockNow()) {
    const since = toLocalIso(addHours(now, -DISPENSED_HOURS));
    const rows = d.all(`SELECT x.id, x.at, x.qty, x.batch_id, x.type, x.order_id, x.notes, b.batch_no, b.expiry_date, b.is_placeholder,
      COALESCE((SELECT SUM(l.qty) FROM iv_prep_lines l JOIN iv_preps p ON p.id = l.prep_id WHERE l.dispense_id = x.id AND l.source = 'dispensed' AND p.status <> 'cancelled'), 0) AS used,
      EXISTS (SELECT 1 FROM iv_prep_lines l WHERE l.dispense_id = x.id AND l.source = 'stock') AS own
    FROM dispenses x LEFT JOIN batches b ON b.id = x.batch_id WHERE x.patient_id = ? AND x.item_id = ? AND x.at >= ? ORDER BY x.at, x.id`, [o.patientId, o.itemId, since]);
    const lines = rows.filter((r) => r.type !== "return" && !r.own && (o.orderId == null || r.order_id === o.orderId))
        .map((r) => ({ dispenseId: r.id, at: r.at, batchId: r.batch_id, left: round3(r.qty - r.used), batchNo: r.is_placeholder ? null : r.batch_no, expiry: r.is_placeholder ? null : r.expiry_date, temp: !!r.is_placeholder }));
    // (a cancelled worksheet's own ingredients went back by their own return: neither side counts here)
    for (const r of rows)
        if (r.type === "return" && !(r.notes ?? "").startsWith(STOCK_NOTE) && (o.orderId == null || r.order_id == null || r.order_id === o.orderId)) {
            let back = r.qty;
            const newest = [...lines].reverse();
            for (const l of [...newest.filter((x) => x.batchId === r.batch_id), ...newest.filter((x) => x.batchId !== r.batch_id)]) {
                if (back <= 0)
                    break;
                const q = Math.min(back, Math.max(0, l.left));
                l.left = round3(l.left - q);
                back = round3(back - q);
            }
        }
    return lines.filter((l) => l.left > 0).map(({ batchId: _b, left, ...l }) => ({ ...l, qty: left }));
}
const total = (p) => round3(p.reduce((n, l) => n + l.qty, 0));
/* ---------------- worksheets ---------------- */
const PREP = `SELECT p.*, ${NAME} AS item, i.unit AS item_unit, i.high_alert, pt.name AS patient, pt.bed, dep.name AS department, a.display_name AS maker, c.display_name AS checker, x.display_name AS canceller,
    (SELECT COALESCE(SUM(o.bags), 0) FROM iv_prep_outcomes o WHERE o.prep_id = p.id AND o.kind = 'wasted') AS wasted, (SELECT COALESCE(SUM(o.bags), 0) FROM iv_prep_outcomes o WHERE o.prep_id = p.id AND o.kind = 'returned') AS returned
  FROM iv_preps p JOIN items i ON i.id = p.item_id LEFT JOIN patients pt ON pt.id = p.patient_id LEFT JOIN departments dep ON dep.id = pt.department_id
    LEFT JOIN users a ON a.id = p.prepared_by LEFT JOIN users c ON c.id = p.checked_by LEFT JOIN users x ON x.id = p.cancelled_by`;
export function prepView(d, r) {
    return {
        id: r.id, no: recordNo(r.id), patientId: r.patient_id, patient: r.patient, bed: r.bed ?? null, department: r.department ?? null, orderId: r.order_id, itemId: r.item_id, item: r.item, itemUnit: r.item_unit, highAlert: !!r.high_alert,
        card: r.card ? JSON.parse(r.card) : null, status: r.status, bags: r.bags, dose: r.dose, doseAmount: r.dose_amount, doseUnit: r.dose_unit, drawMl: r.draw_ml, diluent: r.diluent, finalMl: r.final_ml, conc: r.conc,
        storage: r.storage, protectLight: !!r.protect_light, rate: r.rate, findings: JSON.parse(r.findings || "[]"), reason: r.reason, preparedAt: r.prepared_at, preparedBy: r.maker,
        useBefore: r.use_before, useBeforeFrom: r.use_before_from, checkedBy: r.checker, checkedAt: r.checked_at, notes: r.notes, cancelledAt: r.cancelled_at, cancelledBy: r.canceller, cancelReason: r.cancel_reason,
        wasted: r.wasted, returned: r.returned,
        lines: d.all(`SELECT id, role, item_id AS "itemId", name, qty, batch_no AS "batchNo", expiry, source FROM iv_prep_lines WHERE prep_id = ? ORDER BY id`, [r.id]),
        outcomes: d.all(`SELECT o.id, o.kind, o.bags, o.reason, o.at, u.display_name AS "user" FROM iv_prep_outcomes o LEFT JOIN users u ON u.id = o.user_id WHERE o.prep_id = ? ORDER BY o.id`, [r.id]),
    };
}
const prepById = (d, id) => { const r = d.get(`${PREP} WHERE p.id = ?`, [id]); return r ? prepView(d, r) : null; };
function prepHere(req) {
    const d = db(), r = d.get("SELECT * FROM iv_preps WHERE id = ?", [parse(zId, req.params.id)]);
    if (!r || r.location_id !== req.ctx.locationId)
        throw notFound("Preparation");
    return { d, r };
}
/** The order a worksheet is for, with its dose in the card's unit when it can be read (shown beside the order's words). */
function orderFor(d, id, loc) {
    const o = d.get(`SELECT o.*, ${NAME} AS item_name, i.unit AS item_unit, i.high_alert, i.name AS full_name, i.strength, i.strength_unit, s.name AS sec_name, COALESCE(NULLIF(TRIM(s.selection_name), ''), s.name) AS sec_shown
    FROM medication_orders o JOIN items i ON i.id = o.item_id LEFT JOIN items s ON s.id = o.sec_item_id WHERE o.id = ?`, [id]);
    if (!o)
        throw notFound("Order");
    const p = patientInLocation(d, o.patient_id, loc);
    return { o, p };
}
function doseIn(o, unit, weight) {
    if (!unit)
        return null;
    const c = orderCandidate({ itemId: o.item_id, dose: o.dose, drugAmount: o.drug_amount, bagVolumeMl: o.bag_volume_ml, dripRate: o.drip_rate, qtyPerDose: o.qty_per_dose, frequencyHours: o.frequency_hours, orderType: o.order_type });
    const v = doseAmount({ id: o.item_id, name: o.full_name, strength: o.strength, strength_unit: o.strength_unit, dose_unit: unit }, c, weight);
    return v == null ? null : Number(v.toPrecision(6));
}
// a drip's "dose" is often the volume of its bag, a bare "500": it is not printed beside the amount of the medicine
export const doseWords = (o) => [o.drug_amount, o.drug_amount && /^[\d.,\s٠-٩٫]*$/.test(o.dose ?? "") ? null : o.dose].filter(Boolean).join(" · ") || null;
const zIngredient = z.object({
    role: z.enum(["solvent", "diluent", "other"], { message: "Choose what the ingredient is for" }), itemId: zText(30), name: zText(120), qty: zTyped("The quantity").refine((v) => v > 0, "The quantity must be more than zero"),
    source: z.enum(["dispensed", "stock", "typed"], { message: "Choose where the ingredient comes from" }), batchNo: zText(60), expiry: zDate.nullish().transform((v) => v ?? null),
    /** The same item was already dispensed to the patient: taken from the shelf all the same. */
    again: z.boolean().optional(),
});
const zPrep = z.object({
    orderId: zId.nullish(), itemId: zText(30), bags: z.preprocess((v) => (v == null ? 1 : typeof v === "string" ? Number(v) : v), z.number({ error: "Type how many bags or syringes" }).int("Whole bags or syringes only").min(1, "At least one").max(200, "At most 200 at once")),
    doseAmount: plus("The dose"), doseUnit: zText(20), dose: zText(200), qty: zTyped("The quantity of the medicine").refine((v) => v > 0, "The quantity of the medicine must be more than zero"),
    source: z.enum(["dispensed", "stock", "typed"], { message: "Choose where the medicine comes from" }), batchNo: zText(60), expiry: zDate.nullish().transform((v) => v ?? null),
    finalMl: plus("The final volume"), diluent: z.object({ itemId: zText(30), name: zText(120) }).nullish(), ingredients: z.array(zIngredient).max(12).default([]),
    storage: z.enum(["room", "fridge"], { message: "Choose where it is kept" }), protectLight: z.boolean().default(false), rate: zText(200), useBefore: zDateTime.nullish(), reason: zText(500), notes: zText(1000),
    cardId: zId.nullish(), witness: zWitness, safety: zSafetyAck,
});
export default async function routes(app) {
    // ---- cards
    app.get("/cards", async (req) => {
        reader(req, F);
        return db().all(`${CARD} ORDER BY item COLLATE NOCASE, c.id DESC`).map(cardView);
    });
    app.post("/cards", async (req) => {
        mayWrite(req);
        const b = parse(zCard, req.body), d = db();
        checkCard(d, b);
        if (d.get("SELECT 1 FROM iv_cards WHERE item_id = ? AND status = 'draft'", [b.itemId]) && !isReplay(req))
            throw new HttpError(409, "There is already a card waiting for approval for this item: change that one", { code: "draft_exists" });
        const v = (d.get("SELECT MAX(version) v FROM iv_cards WHERE item_id = ?", [b.itemId])?.v ?? 0) + 1;
        const id = d.run(`INSERT INTO iv_cards(item_id, version, written_by, written_at, ${CARD_COLS.join(", ")}) VALUES (?,?,?,?,${CARD_COLS.map(() => "?").join(",")})`, [b.itemId, v, req.ctx.userId, nowIso(), ...cardValues(b)]).lastId;
        audit(req, "ivprep.card_write", "iv_card", id, { itemId: b.itemId, version: v, source: b.source });
        return cardView(d.get(`${CARD} WHERE c.id = ?`, [id]));
    });
    const cardHere = (req) => { const c = db().get(`${CARD} WHERE c.id = ?`, [parse(zId, req.params.id)]); if (!c)
        throw notFound("Preparation card"); return c; };
    app.put("/cards/:id", async (req) => {
        mayWrite(req);
        const b = parse(zCard, req.body), d = db(), c = cardHere(req);
        if (c.status !== "draft")
            throw new HttpError(409, "An approved card is not changed: write a new version of it");
        if (b.itemId !== c.item_id)
            throw bad("The card stays with its item");
        checkCard(d, b);
        // whoever changes it last is its writer: they cannot approve it themselves
        d.run(`UPDATE iv_cards SET written_by = ?, written_at = ?, ${CARD_COLS.map((x) => `${x} = ?`).join(", ")} WHERE id = ?`, [req.ctx.userId, nowIso(), ...cardValues(b), c.id]);
        audit(req, "ivprep.card_write", "iv_card", c.id, { itemId: c.item_id, version: c.version, source: b.source });
        return cardView(d.get(`${CARD} WHERE c.id = ?`, [c.id]));
    });
    app.post("/cards/:id/approve", async (req) => {
        mayApprove(req);
        const d = db(), c = cardHere(req);
        // the version read is the version approved
        const { writtenAt } = parse(z.object({ writtenAt: z.string().max(40) }), req.body);
        if (c.status !== "draft")
            throw new HttpError(409, "This card is not waiting for approval");
        if (c.written_by === req.ctx.userId)
            throw new HttpError(409, "The card is approved by another person than the one who wrote it", { code: "same_person" });
        if (writtenAt !== c.written_at && !isReplay(req))
            throw new HttpError(409, "The card was changed since you opened it: read it again", { code: "changed" });
        const at = nowIso();
        d.tx(() => {
            d.run("UPDATE iv_cards SET status = 'replaced', ended_at = ?, ended_by = ? WHERE item_id = ? AND status = 'approved'", [at, req.ctx.userId, c.item_id]);
            d.run("UPDATE iv_cards SET status = 'approved', approved_by = ?, approved_at = ? WHERE id = ?", [req.ctx.userId, at, c.id]);
        });
        audit(req, "ivprep.card_approve", "iv_card", c.id, { itemId: c.item_id, version: c.version });
        return cardView(d.get(`${CARD} WHERE c.id = ?`, [c.id]));
    });
    app.post("/cards/:id/withdraw", async (req) => {
        mayWrite(req); // before looking the card up: someone who may do neither learns nothing about it
        const d = db(), c = cardHere(req);
        if (c.status !== "draft")
            mayApprove(req);
        const b = parse(z.object({ reason: z.string().trim().min(3, "Write why the card is withdrawn").max(300) }), req.body);
        if (c.status !== "draft" && c.status !== "approved")
            throw new HttpError(409, "This card is no longer in use");
        d.run("UPDATE iv_cards SET status = 'withdrawn', ended_at = ?, ended_by = ?, end_reason = ? WHERE id = ?", [nowIso(), req.ctx.userId, b.reason, c.id]);
        audit(req, "ivprep.card_withdraw", "iv_card", c.id, { itemId: c.item_id, version: c.version, reason: b.reason });
        return cardView(d.get(`${CARD} WHERE c.id = ?`, [c.id]));
    });
    // ---- what to prepare, and the form for one order or item
    /** Dispensed in the last day for orders of items with an approved card, and not prepared yet. */
    app.get("/todo", async (req) => {
        reader(req, F);
        const d = db(), now = clockNow(), since = toLocalIso(addHours(now, -24));
        const rows = d.all(`SELECT DISTINCT o.id, o.patient_id, o.item_id, o.dose, o.drug_amount, o.qty_per_dose, ${NAME} AS item, i.unit, i.high_alert, p.name AS patient, p.bed, dep.name AS department
      FROM dispenses x JOIN medication_orders o ON o.id = x.order_id JOIN items i ON i.id = o.item_id JOIN patients p ON p.id = o.patient_id JOIN departments dep ON dep.id = p.department_id
      WHERE x.location_id = ? AND dep.location_id = x.location_id AND p.active = 1 AND x.type <> 'return' AND x.at >= ? AND EXISTS (SELECT 1 FROM iv_cards c WHERE c.item_id = o.item_id AND c.status = 'approved')
      ORDER BY dep.name, p.name, o.id`, [req.ctx.locationId, since]);
        return rows.map((r) => {
            const lines = pool(d, { patientId: r.patient_id, itemId: r.item_id, orderId: r.id }, now), left = total(lines);
            return { orderId: r.id, patientId: r.patient_id, patient: r.patient, bed: r.bed ?? null, department: r.department, item: r.item, unit: r.unit, highAlert: !!r.high_alert, dose: doseWords(r), qty: left, qtyPerDose: r.qty_per_dose, dispensedAt: lines.at(-1)?.at ?? null };
        }).filter((r) => r.qty > 0);
    });
    const stockOf = (d, id, loc) => available(d, id, loc, { includePlaceholders: false });
    app.get("/form", async (req) => {
        reader(req, F);
        const q = parse(z.object({ orderId: zId.optional(), itemId: z.string().max(30).optional() }), req.query), d = db(), loc = req.ctx.locationId;
        let itemId = q.itemId ?? "", order = null, dispensed = [], other = [], unread = false;
        if (q.orderId) {
            const { o, p } = orderFor(d, q.orderId, loc);
            itemId = o.item_id;
            const card = approvedCard(d, itemId), amount = doseIn(o, card?.vialUnit ?? null, p.weight_kg);
            unread = !!card?.vialUnit && amount == null;
            order = { id: o.id, patientId: p.id, patient: p.name, bed: p.bed ?? null, department: p.department, dose: doseWords(o), qtyPerDose: o.qty_per_dose, bagVolumeMl: o.bag_volume_ml, dripRate: o.drip_rate, route: o.route, notes: o.notes, status: o.status,
                verified: o.verified_at != null, secItemId: o.sec_item_id, secItem: o.sec_shown, doseAmount: amount, unread };
            dispensed = pool(d, { patientId: p.id, itemId, orderId: o.id });
            // the fluids of the card, and the order's additional item, already dispensed to the patient
            const ids = [...new Set([...(card?.diluents ?? []).map((x) => x.itemId), o.sec_item_id].filter((x) => !!x && x !== itemId))];
            other = ids.map((id) => ({ itemId: id, qty: total(pool(d, { patientId: p.id, itemId: id })) })).filter((x) => x.qty > 0);
        }
        const i = d.get(`SELECT i.id, ${NAME} AS name, i.unit, i.strength, i.strength_unit AS "strengthUnit", i.high_alert AS "highAlert", i.controlled FROM items i WHERE i.id = ?`, [itemId]);
        if (!i)
            throw notFound("Item");
        const card = approvedCard(d, itemId);
        return { item: { ...i, highAlert: !!i.highAlert, controlled: !!i.controlled, stock: stockOf(d, itemId, loc) }, card, order, dispensed, dispensedElse: other,
            draft: !!d.get("SELECT 1 FROM iv_cards WHERE item_id = ? AND status = 'draft'", [itemId]),
            diluents: (card?.diluents ?? []).map((x) => { const y = x.itemId ? d.get("SELECT unit FROM items WHERE id = ?", [x.itemId]) : null; return { ...x, unit: y?.unit ?? null, stock: x.itemId ? stockOf(d, x.itemId, loc) : null }; }) };
    });
    /** The volume to draw up and what is outside the card, while the worksheet is filled in. */
    app.get("/plan", async (req) => {
        reader(req, F);
        const q = parse(z.object({ itemId: z.string().max(30), doseAmount: plus("The dose"), doseUnit: zText(20), finalMl: plus("The final volume"), diluentId: zText(30), diluentName: zText(120), storage: z.enum(["room", "fridge"]).default("room"), qty: zMaybe("The quantity of the medicine"), bags: zMaybe("The number of bags") }), req.query);
        return planOf(approvedCard(db(), q.itemId), { doseAmount: q.doseAmount, doseUnit: q.doseUnit, finalMl: q.finalMl, diluent: { itemId: q.diluentId, name: q.diluentName }, storage: q.storage, qty: q.qty, bags: q.bags });
    });
    // ---- a preparation
    app.post("/preps", async (req) => {
        needs(req, "dispense", F);
        const b = parse(zPrep, req.body), d = db(), loc = req.ctx.locationId, replay = isReplay(req);
        let o = null, patient = null;
        if (b.orderId) {
            ({ o, p: patient } = orderFor(d, b.orderId, loc));
            if (!replay && !patient.active)
                throw new HttpError(409, "Patient is inactive — restore them first");
            if (!replay && o.status !== "active")
                throw new HttpError(409, o.status === "hold" ? "The order is on hold: it is not prepared" : "The order is stopped: it is not prepared", { code: "not_active" });
        }
        const itemId = o ? o.item_id : b.itemId;
        const item = d.get(`SELECT i.id, ${NAME} AS name, i.unit, i.controlled FROM items i WHERE i.id = ?`, [itemId ?? ""]);
        if (!item)
            throw bad("Choose the item");
        // the approved card; replayed work keeps the card it was made by
        const used = replay && b.cardId ? d.get(`${CARD} WHERE c.id = ?`, [b.cardId]) : null, card = replay ? (used ? cardView(used) : null) : approvedCard(d, item.id);
        if (!replay && (b.cardId ?? null) !== (card?.id ?? null))
            throw new HttpError(409, card ? "The preparation card was changed since you opened the form: read it again" : "The preparation card is no longer in use: nothing would be checked. Open the form again", { code: "card_changed" });
        const plan = planOf(card, { doseAmount: b.doseAmount, doseUnit: b.doseUnit, finalMl: b.finalMl, diluent: b.diluent ?? null, storage: b.storage, qty: b.qty, bags: b.bags });
        if (plan.findings.some((f) => f.outside) && !b.reason && !replay)
            throw new HttpError(409, "This is outside the approved card: correct it, or write the reason for going ahead", { code: "outside_card", findings: plan.findings });
        if (b.doseAmount != null && !b.doseUnit)
            throw bad("Write the unit of the dose");
        if (o && b.source === "stock")
            throw new HttpError(409, "The medicine of an order leaves the stock when it is dispensed: dispense it, and the worksheet uses that", { code: "dispense_first" });
        if (!o && b.source === "dispensed")
            throw bad("A batch for no patient was not dispensed to anyone: take it from stock");
        const at = nowIso(), now = clockNow(), day = toLocalDate(now);
        const parts = [{ role: "drug", itemId: item.id, name: item.name, qty: round3(b.qty), source: b.source, batchNo: b.batchNo, expiry: b.expiry },
            ...b.ingredients.map((x) => {
                const i = x.itemId ? d.get(`SELECT i.id, ${NAME} AS name FROM items i WHERE i.id = ?`, [x.itemId]) : null;
                if (x.itemId && !i)
                    throw notFound("Item");
                if (!i && !x.name)
                    throw bad("Choose or name each ingredient");
                return { role: x.role, itemId: i?.id ?? null, name: i?.name ?? x.name, qty: round3(x.qty), source: x.source, batchNo: x.batchNo, expiry: x.expiry };
            })];
        if (parts.some((p) => p.qty < 0.001))
            throw bad("A quantity must be at least 0.001");
        const taken = new Map(), fromShelf = new Map();
        parts.forEach((p, n) => {
            if (p.source !== "typed" && !p.itemId)
                throw bad(`${p.name}: only an item of the catalogue is taken from stock. Type its batch number instead`);
            if (p.source === "dispensed") {
                if (!patient)
                    throw bad("A batch for no patient was not dispensed to anyone: take it from stock");
                const lines = [];
                let left = p.qty;
                for (const l of pool(d, { patientId: patient.id, itemId: p.itemId, orderId: n === 0 ? o.id : null }, now)) {
                    if (left <= 0)
                        break;
                    const free = round3(l.qty - (taken.get(l.dispenseId) ?? 0)), q = round3(Math.min(free, left));
                    if (q <= 0)
                        continue;
                    lines.push({ ...l, qty: q });
                    taken.set(l.dispenseId, round3((taken.get(l.dispenseId) ?? 0) + q));
                    left = round3(left - q);
                }
                if (left > 0 && !replay)
                    throw new HttpError(409, n === 0 ? (total(lines) > 0 ? `Only ${total(lines)} dispensed for this order and not prepared yet: dispense the rest first` : "Nothing dispensed for this order is waiting to be prepared: dispense it first")
                        : `${p.name}: only ${total(lines)} dispensed to this patient and not used yet`, { code: "not_dispensed", itemId: p.itemId, available: total(lines) });
                // (replayed: the dispense it was made from did not come through whole; recorded without its batch)
                if (left > 0)
                    lines.push({ dispenseId: 0, at, qty: left, batchNo: null, expiry: null, temp: false });
                p.lines = lines;
            }
            else if (p.source === "stock") {
                const x = b.ingredients[n - 1];
                if (!replay && d.get("SELECT controlled c FROM items WHERE id = ?", [p.itemId])?.c)
                    throw new HttpError(409, `${p.name} is a controlled medicine: dispense it by hand with its witness, then type its batch number here`, { code: "controlled" });
                if (patient && !x?.again && !replay) {
                    const had = total(pool(d, { patientId: patient.id, itemId: p.itemId }, now));
                    if (had > 0)
                        throw new HttpError(409, `${p.name}: ${had} already dispensed to this patient and not used yet. Use it, or confirm taking more from the shelf`, { code: "already_dispensed", itemId: p.itemId, available: had });
                }
                const want = round3((fromShelf.get(p.itemId) ?? 0) + p.qty), have = dispensable(d, p.itemId, loc, patient?.id ?? null, stockOf(d, p.itemId, loc));
                if (want > have)
                    throw new HttpError(409, have > 0 ? `${p.name}: only ${have} with a batch number on the shelf` : `${p.name}: none with a batch number on the shelf. Receive it, or type the batch number of what you use`, { code: "short", itemId: p.itemId, available: have });
                fromShelf.set(p.itemId, want);
            }
            else {
                if (!p.batchNo && !replay)
                    throw bad(`${p.name}: type the batch number on it`);
                if (p.expiry && p.expiry < day && !replay)
                    throw bad(`${p.name} is expired`);
            }
        });
        for (const p of parts)
            for (const l of p.lines ?? [])
                if (l.expiry && l.expiry < day && !replay)
                    throw bad(`${p.name}, batch ${l.batchNo}, is expired: return it and dispense another`);
        // an ingredient the order does not name is checked against the patient as an additive is (allergies, interactions)
        const extra = patient ? [...new Set(parts.filter((p) => p.role !== "drug" && p.itemId && p.itemId !== o.sec_item_id && p.source !== "dispensed").map((p) => p.itemId))] : [];
        const alerts = extra.length ? safetyAlerts(d, { patientId: patient.id, candidates: extra.map((x) => ({ itemId: x, additive: true, orderId: o.id })), doses: false, duplicates: false, replacing: [o.id] }) : [];
        if (b.useBefore && !replay && b.useBefore.slice(0, 16) <= at.slice(0, 16))
            throw bad("The time to use it before has passed");
        const checker = b.witness ? witness(req, b.witness, "iv_check") : null;
        const ok = gateSafety(req, d, alerts, b.safety);
        const id = d.tx(() => {
            const prep = d.run(`INSERT INTO iv_preps(location_id, patient_id, order_id, item_id, card_id, card, bags, dose, dose_amount, dose_unit, draw_ml, diluent, final_ml, conc, storage, protect_light, rate, findings, reason,
          prepared_at, prepared_by, checked_by, checked_at, status, notes) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [loc, patient?.id ?? null, o?.id ?? null, item.id, card?.id ?? null, card ? JSON.stringify(card) : null, b.bags, b.dose ?? (o ? doseWords(o) : null), b.doseAmount, b.doseUnit, plan.drawMl,
                parts.find((p) => p.role === "diluent")?.name ?? b.diluent?.name ?? null, b.finalMl, plan.conc, b.storage, b.protectLight || card?.protectLight ? 1 : 0, b.rate ?? card?.rate ?? null, JSON.stringify(plan.findings), b.reason,
                at, req.ctx.userId, checker, checker ? at : null, checker ? "checked" : "prepared", b.notes]).lastId;
            const line = (p, qty, batchNo, expiry, dispenseId) => d.run("INSERT INTO iv_prep_lines(prep_id, role, item_id, name, qty, batch_no, expiry, source, dispense_id) VALUES (?,?,?,?,?,?,?,?,?)", [prep, p.role, p.itemId, p.name, qty, batchNo, expiry, p.source, dispenseId]);
            let expiry = null;
            const seen = (e) => { if (e && (!expiry || e < expiry))
                expiry = e; };
            for (const p of parts) {
                if (p.source === "dispensed")
                    for (const l of p.lines) {
                        line(p, l.qty, l.batchNo ?? (l.temp ? p.batchNo : null), l.expiry, l.dispenseId || null);
                        seen(l.expiry);
                    }
                else if (p.source === "stock") {
                    const r = dispenseFEFO(d, { locationId: loc, itemId: p.itemId, qty: p.qty, type: "manual", patientId: patient?.id ?? null, patientName: patient?.name ?? null, userId: req.ctx.userId, notes: `${STOCK_NOTE} ${recordNo(prep) ?? ""}`.trim(), includePlaceholders: replay });
                    if (r.short > 0 && !replay)
                        throw new HttpError(409, `${p.name}: only ${r.dispensed} on the shelf`, { code: "short", itemId: p.itemId, available: r.dispensed });
                    for (const l of r.lines) {
                        line(p, l.qty, l.placeholder ? null : l.batchNo, l.placeholder ? null : l.expiry, l.dispenseId);
                        if (!l.placeholder)
                            seen(l.expiry);
                    }
                }
                else {
                    line(p, p.qty, p.batchNo, p.expiry, null);
                    seen(p.expiry);
                }
            }
            // the time to use it before: the card's, for where it is kept; an earlier one typed is kept, a later one refused; never
            // past the expiry of what is in it. No card, or a card that does not say: the time typed, or none (the label says so)
            const typed = b.useBefore ? b.useBefore.slice(0, 16) : null;
            const byCard = plan.hours != null ? toLocalIso(addHours(now, plan.hours)).slice(0, 16) : null, byExpiry = expiry ? `${expiry}T23:59` : null;
            if (typed && byCard && typed > byCard && !replay)
                throw bad("The time to use it before is later than the approved card allows");
            let until = typed ?? byCard, from = typed && typed !== byCard ? "typed" : byCard ? "card" : null;
            if (until && byExpiry && byExpiry < until) {
                until = byExpiry;
                from = "expiry";
            }
            d.run("UPDATE iv_preps SET use_before = ?, use_before_from = ? WHERE id = ?", [until, from, prep]);
            if (hasLog(ok))
                logSafety(req, d, { context: "iv_prep", patientId: patient?.id ?? null, ref: `iv_prep:${prep}` }, ok);
            return prep;
        });
        audit(req, "ivprep.prepare", "iv_prep", id, { patientId: patient?.id ?? null, orderId: o?.id ?? null, itemId: item.id, bags: b.bags, card: card?.id ?? null, outside: plan.findings.filter((f) => f.outside).length, reason: b.reason, checkedBy: checker });
        return prepById(d, id);
    });
    app.get("/preps", async (req) => {
        reader(req, F);
        const q = parse(zRange.extend({ patientId: z.string().max(30).optional() }), req.query), { from, to } = range(q, 7), d = db();
        const rows = d.all(`${PREP} WHERE p.location_id = ? AND p.prepared_at >= ? AND p.prepared_at < date(?, '+1 day') ${q.patientId ? "AND p.patient_id = ?" : ""} ORDER BY p.prepared_at DESC, p.id DESC LIMIT 1000`, [req.ctx.locationId, from, to, ...(q.patientId ? [q.patientId] : [])]);
        return { from, to, rows: rows.map((r) => prepView(d, r)) };
    });
    app.get("/preps/:id", async (req) => { reader(req, F); const { d, r } = prepHere(req); return prepById(d, r.id); });
    app.post("/preps/:id/check", async (req) => {
        const may = ["dispense", "orders.verify"].find((p) => can(req.ctx, p)) ?? "dispense";
        needs(req, may, F);
        const b = parse(z.object({ witness: zWitness }), req.body ?? {}), { d, r } = prepHere(req);
        if (r.status === "cancelled")
            throw new HttpError(409, "This preparation was cancelled");
        if (r.checked_by)
            throw new HttpError(409, "This preparation was checked already");
        const who = b.witness ? witness(req, b.witness, "iv_check") : req.ctx.userId;
        if (who === r.prepared_by)
            throw new HttpError(409, "The preparation is checked by another person than the one who made it", { code: "same_person" });
        d.run("UPDATE iv_preps SET status = 'checked', checked_by = ?, checked_at = ? WHERE id = ?", [who, nowIso(), r.id]);
        audit(req, "ivprep.check", "iv_prep", r.id, { itemId: r.item_id, patientId: r.patient_id, checkedBy: who });
        return prepById(d, r.id);
    });
    /** Nothing was made of it: what it took from the shelf goes back, and what was dispensed waits to be prepared again. */
    app.post("/preps/:id/cancel", async (req) => {
        needs(req, "dispense", F);
        const b = parse(z.object({ reason: z.string().trim().min(3, "Write why nothing was made").max(300) }), req.body), { d, r } = prepHere(req);
        if (r.status === "cancelled")
            throw new HttpError(409, "This preparation was cancelled already");
        if (d.get("SELECT 1 FROM iv_prep_outcomes WHERE prep_id = ?", [r.id]))
            throw new HttpError(409, "Something was recorded as wasted or returned: it was made, and is not cancelled");
        const lines = d.all("SELECT l.*, x.patient_name FROM iv_prep_lines l LEFT JOIN dispenses x ON x.id = l.dispense_id WHERE l.prep_id = ? AND l.source = 'stock'", [r.id]);
        const back = d.tx(() => {
            let n = 0;
            for (const l of lines)
                if (l.batch_no) {
                    returnToStock(d, { locationId: r.location_id, itemId: l.item_id, qty: l.qty, batchNo: l.batch_no, expiry: l.expiry, patientId: r.patient_id, patientName: l.patient_name, userId: req.ctx.userId, notes: `${STOCK_NOTE} cancelled` });
                    n++;
                }
            d.run("UPDATE iv_preps SET status = 'cancelled', cancelled_at = ?, cancelled_by = ?, cancel_reason = ? WHERE id = ?", [nowIso(), req.ctx.userId, b.reason, r.id]);
            return n;
        });
        audit(req, "ivprep.cancel", "iv_prep", r.id, { itemId: r.item_id, patientId: r.patient_id, reason: b.reason, returned: back });
        return prepById(d, r.id);
    });
    app.post("/preps/:id/outcome", async (req) => {
        needs(req, "dispense", F);
        const b = parse(z.object({ kind: z.enum(["wasted", "returned"], { message: "Choose wasted or returned" }), bags: z.coerce.number({ error: "Type how many" }).int("Whole bags or syringes only").min(1, "At least one"), reason: z.string().trim().min(3, "Write the reason").max(300) }), req.body);
        const { d, r } = prepHere(req);
        if (r.status === "cancelled")
            throw new HttpError(409, "This preparation was cancelled");
        // one that came back is then thrown away: each kind is counted against what was made
        const sum = d.get("SELECT COALESCE(SUM(bags), 0) n FROM iv_prep_outcomes WHERE prep_id = ? AND kind = ?", [r.id, b.kind]).n;
        if (sum + b.bags > r.bags)
            throw bad(`Only ${r.bags} were made, and ${sum} are recorded already`);
        d.run("INSERT INTO iv_prep_outcomes(prep_id, kind, bags, reason, at, user_id) VALUES (?,?,?,?,?,?)", [r.id, b.kind, b.bags, b.reason, nowIso(), req.ctx.userId]);
        audit(req, b.kind === "wasted" ? "ivprep.wasted" : "ivprep.returned", "iv_prep", r.id, { itemId: r.item_id, patientId: r.patient_id, bags: b.bags, reason: b.reason });
        return prepById(d, r.id);
    });
}
