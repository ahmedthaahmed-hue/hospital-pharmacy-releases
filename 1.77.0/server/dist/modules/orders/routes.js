import { markAccepted } from "../his/apply.js";
import { isInternal } from "../../platform/hub.js";
import { featureOn, requireFeature } from "../../core/feature-gate.js";
import { z } from "zod";
import { db } from "../../db/index.js";
import { HttpError, audit, bad, notFound, parse, requirePerm, zDate, zId, zOptStr, zTime } from "../../lib/http.js";
import { addHours, nowIso, slotKey, toHHMM, toLocalDate, toLocalIso, now as clockNow } from "../../lib/time.js";
import { isPrn, labelTimes, medicalDay, nextChainStart, normHHMM, planForWindow, round3, totalDailyQty } from "../../core/schedule.js";
import { dispensedSlotBatches, medicationLabels, ORDER_SELECT } from "../../core/labels.js";
import { patientInLocation } from "../patients/scope.js";
import { allergyConflicts, orderCandidate, safetyAlerts, withSafety, zSafetyAck } from "../../core/safety.js";
import { dispensedElsewhereWarning, firstDoseDefault, itemsDispensedElsewhere, loadOrderRows, markEditedAfterDispense, ordersWithSchedule, recordEditAfterDispense, regularTypes, scheduleChanged, scheduleSettings, } from "./view.js";
// upper bound: same limit as order-template lines; beyond it the schedule maths produce Infinity / invalid dates
const num = (msg, max = 100000) => z.preprocess((v) => (v === "" || v === null || v === undefined ? null : Number(v)), z.number({ message: msg }).finite(msg).max(max, `${msg.replace(/ must be a number$/, "")} is too large`).nullable());
const orderFields = {
    itemId: z.string().trim().min(1, "Choose the item"),
    secItemId: zOptStr,
    dose: zOptStr,
    // at least every 5 minutes: shorter intervals round to duplicate dose times
    frequencyHours: num("Frequency must be a number").refine((v) => v == null || v > 0, "Frequency must be greater than zero")
        .refine((v) => v == null || v >= 1 / 12, "Frequency must be at least every 5 minutes"),
    dripRate: num("Drip rate must be a number").refine((v) => v == null || v >= 0, "Drip rate cannot be negative"),
    // (1.67) an infusion: the drug amount in one bag ("40 mmol", "1 g") and the bag's volume in mL
    drugAmount: z.string().trim().max(100, "The drug amount is too long").nullish().transform((v) => (v === "" || v == null ? null : v)),
    bagVolumeMl: num("Bag volume must be a number").refine((v) => v == null || v > 0, "Bag volume must be greater than zero"),
    qtyPerDose: num("Qty per dose must be a number").refine((v) => v == null || v > 0, "Qty per dose must be greater than zero")
        // quantities are kept to 3 decimals: a smaller dose cannot be dispensed as whole doses (runs dispensed 0.001 for 2 doses)
        .refine((v) => v == null || !(v > 0) || v >= 0.001, "Qty per dose must be at least 0.001")
        // and stored to 3 decimals: 0.3333 was dispensed as 0.333, which covered no whole dose, so every run gave it again
        .transform((v) => (v == null ? v : round3(v))),
    route: zOptStr,
    orderType: z.string().trim().min(1, "Choose the order type"),
    startDate: zDate,
    firstDoseTime: zTime.transform(normHHMM).refine((v) => { const [h, m] = v.split(":").map(Number); return h < 24 && m < 60; }, "Invalid time"),
    durationDays: num("Duration must be a number").refine((v) => v == null || v >= 0, "Duration cannot be negative"),
    status: z.enum(["active", "hold", "stopped"], { message: "Invalid status" }),
    notes: zOptStr,
    // (1.74) an as-needed (PRN) order: the most doses in a day, the shortest time between two, and what it is for
    prnMaxPerDay: num("The most doses a day must be a number", 48).refine((v) => v == null || (Number.isInteger(v) && v >= 1), "The most doses a day must be a whole number, 1 or more"),
    prnMinHours: num("The time between doses must be a number", 168).refine((v) => v == null || v > 0, "The time between doses must be greater than zero"),
    prnIndication: z.string().trim().max(120, "What it is for is too long").nullish().transform((v) => (v === "" || v == null ? null : v)),
};
const createSchema = z.object({
    ...orderFields,
    patientId: z.string().trim().min(1),
    startDate: orderFields.startDate.optional(),
    firstDoseTime: orderFields.firstDoseTime.optional(),
    status: orderFields.status.optional(),
    orderType: orderFields.orderType.optional(),
    qtyPerDose: orderFields.qtyPerDose.optional(),
    safety: zSafetyAck,
    /** Accepting an order from the hospital system (modules/his/): this order is that one. */
    hisMessageId: z.coerce.number().int().positive().optional(),
}).partial({ secItemId: true, dose: true, frequencyHours: true, dripRate: true, route: true, durationDays: true, notes: true, drugAmount: true, bagVolumeMl: true,
    prnMaxPerDay: true, prnMinHours: true, prnIndication: true });
/** The order form's fields and their columns (for the audit log's before → after). */
const ORDER_COLUMNS = {
    itemId: "item_id", secItemId: "sec_item_id", dose: "dose", frequencyHours: "frequency_hours", dripRate: "drip_rate", qtyPerDose: "qty_per_dose",
    route: "route", orderType: "order_type", startDate: "start_date", firstDoseTime: "first_dose_time", durationDays: "duration_days", status: "status", notes: "notes",
    drugAmount: "drug_amount", bagVolumeMl: "bag_volume_ml",
    prnMaxPerDay: "prn_max_per_day", prnMinHours: "prn_min_hours", prnIndication: "prn_indication",
};
const updateSchema = z.object(orderFields).partial().extend({
    safety: zSafetyAck,
    /** The status the order had when the form was opened, sent with a status the user changed there (see update). */
    fromStatus: orderFields.status.optional(),
});
function orderRow(d, id, locationId) {
    const row = d.get(`${ORDER_SELECT} WHERE o.id = ?`, [id]);
    if (!row || row.patient_location_id !== locationId)
        throw notFound("Order");
    return row;
}
function assertItem(d, id, what = "Item") {
    if (!d.get("SELECT 1 FROM items WHERE id = ?", [id]))
        throw bad(`${what} not found`);
}
function assertOrderType(d, code) {
    if (!d.get("SELECT 1 FROM order_types WHERE code = ?", [code]))
        throw bad("Invalid order type");
}
/**
 * An infusion's parts (1.67): the drug amount and the bag volume belong to a continuous infusion only; its dose is then
 * the bag's volume as a plain number ("500"), as the drip label ("← 500 مل") and the next-dispense calculator read it.
 */
export function infusionParts(orderType, drugAmount, bagVolumeMl, dose) {
    if (orderType !== "cont_drip")
        return { drug_amount: null, bag_volume_ml: null, dose: dose ?? null };
    const vol = bagVolumeMl ?? null;
    return { drug_amount: drugAmount ?? null, bag_volume_ml: vol, dose: vol != null ? String(round3(vol)) : dose ?? null };
}
/**
 * (1.74) An as-needed order's own fields: kept for a PRN order only (null on any other type). A PRN order has no dose
 * frequency: its interval is the shortest time between doses.
 */
export function prnParts(orderType, max, minHours, indication) {
    if (orderType !== "prn")
        return { prn_max_per_day: null, prn_min_hours: null, prn_indication: null };
    return { prn_max_per_day: max ?? null, prn_min_hours: minHours ?? null, prn_indication: indication ?? null };
}
/** The frequency the dose checks read for a PRN order: the most it can be given (its daily maximum, else its interval). */
const prnCheckFreq = (p) => p.prn_max_per_day ? 24 / p.prn_max_per_day : p.prn_min_hours ?? null;
/** A new PRN order, or an order turned into one, needs the feature (work replayed from a pharmacy PC was allowed there). */
function assertPrnAllowed(req, orderType) {
    if (orderType === "prn" && req.ctx.token !== "replay")
        requireFeature("prn_orders");
}
/** The order's item, and its additional item (a diluent or additive) checked for allergies, interactions and high-alert. */
function withAdditive(main, secItemId) {
    return secItemId && secItemId !== main.itemId ? [main, { itemId: secItemId, orderId: main.orderId, additive: true }] : [main];
}
/** Next display order within the order's list (regular vs non-regular), legacy Form_BeforeInsert DMax+1. */
function nextDisplayOrder(d, patientId, isRegular) {
    const r = d.get(`SELECT MAX(o.display_order) m FROM medication_orders o JOIN order_types t ON t.code = o.order_type
     WHERE o.patient_id = ? AND t.is_regular = ?`, [patientId, isRegular ? 1 : 0]);
    return (r?.m ?? 0) + 1;
}
/**
 * Legacy UpdateItemDefaultsIfEmpty: copy the order's notes/route/frequency/dose into the item defaults only where the
 * item's default is empty. Never overwrites an existing default.
 */
function learnItemDefaults(d, o) {
    d.run(`UPDATE items SET
       default_notes = CASE WHEN IFNULL(TRIM(default_notes),'') = '' AND ? IS NOT NULL THEN ? ELSE default_notes END,
       default_route = CASE WHEN IFNULL(TRIM(default_route),'') = '' AND ? IS NOT NULL THEN ? ELSE default_route END,
       default_frequency = CASE WHEN default_frequency IS NULL AND ? IS NOT NULL THEN ? ELSE default_frequency END,
       default_dose = CASE WHEN IFNULL(TRIM(default_dose),'') = '' AND ? IS NOT NULL THEN ? ELSE default_dose END
     WHERE id = ?`, [o.notes, o.notes, o.route, o.route, o.frequency_hours, o.frequency_hours, o.dose, o.dose, o.item_id]);
}
/** Legacy TotalDailyQuantity, fractional. Single-dose orders (Once / no frequency) = qty per dose; PRN: its daily maximum. */
function tdq(orderType, qpd, freq, prnMax) {
    if (orderType === "prn")
        return round3(qpd * (prnMax ?? 1));
    return totalDailyQty(qpd, orderType === "once" ? null : freq);
}
/**
 * Drip bag volume in mL from a text dose: "500", "500 mL", "250ml", "100 cc", "500 مل", "1 L" / "1 لتر" (×1000),
 * "1,000 mL" (thousands separator), "0,5 L" (decimal comma — only when it cannot be a thousands group), Arabic-Indic
 * digits and separators (٠-٩, ٬ ٫). A number with an unknown or no unit is taken as mL.
 */
export function parseVolume(dose) {
    if (!dose)
        return null;
    const s = dose
        .replace(/[٠-٩]/g, (c) => String(c.charCodeAt(0) - 0x660))
        .replace(/[۰-۹]/g, (c) => String(c.charCodeAt(0) - 0x6f0))
        .replace(/٬/g, ",").replace(/٫/g, ".");
    const m = /^\s*(\d+(?:[.,]\d+)*)\s*([^\s\d.,]*)/.exec(s);
    if (!m)
        return null;
    let t = m[1];
    if (/^[1-9]\d{0,2}(,\d{3})+(\.\d+)?$/.test(t))
        t = t.replace(/,/g, ""); // 1,000 / 12,500.5
    else if (/^\d+,\d+$/.test(t))
        t = t.replace(",", "."); // 0,5 / 1,5 / 2,25
    else if (!/^\d+(\.\d+)?$/.test(t))
        t = /^\d+(?:[.,]\d+)?/.exec(t)[0].replace(",", "."); // odd mix: leading number
    const v = Number(t);
    if (!Number.isFinite(v))
        return null;
    const unit = m[2].toLowerCase();
    const litres = /^(l|lt|ltr|liters?|litres?|لتر|لترات|لترًا|لترا)$/.test(unit);
    return litres ? Math.round(v * 1000 * 1000) / 1000 : v;
}
/** Drip next-dispense time: bag volume (mL) / rate (mL/h) hours from now. Throws a 400 on bad input. */
/** (1.76) An infusion saved at 0 mL/h ran nowhere, and read "Single dose" in the list. Blank: not written yet. */
const NO_RATE = "Write the infusion rate in mL/h, more than zero, or leave it empty";
export function dripNext(volumeMl, rateMlH, now = clockNow()) {
    if (volumeMl == null || !Number.isFinite(volumeMl) || volumeMl <= 0)
        throw bad("Enter the bag volume in mL (a number greater than zero)");
    if (rateMlH == null || !Number.isFinite(rateMlH) || rateMlH <= 0)
        throw bad("Enter the drip rate in mL/h (a number greater than zero)");
    const hours = volumeMl / rateMlH;
    if (hours > 24 * 30)
        throw bad("The resulting duration is longer than 30 days — check the volume and rate");
    return { hours: Math.round(hours * 100) / 100, nextDispenseAt: toLocalIso(addHours(now, hours)).slice(0, 16) };
}
/**
 * One label per dose slot ('YYYY-MM-DDTHH:MM'). A dose already dispensed shows the batch it was dispensed from (printed
 * again from Label preview, e.g. after a failed print, it showed the next FEFO batch — another one once the dispense
 * emptied a batch); the others the next FEFO batch.
 */
function doseLabels(d, row, locationId, slots) {
    const given = dispensedSlotBatches(d, row.id, row.qty_per_dose > 0 ? row.qty_per_dose : 1, slots);
    return slots.flatMap((k) => medicationLabels(d, row, locationId, [k.slice(11, 16)], given.get(k)));
}
/**
 * A new order (POST /api/orders), checked for safety before it is saved. (1.74) Also how medication reconciliation turns
 * a home medicine into an order (modules/medrec), so that order is checked and recorded exactly as one typed here.
 */
export async function createOrder(req, raw) {
    requirePerm(req, "orders");
    const b = parse(createSchema, raw);
    // accepting an order from the hospital system: only with the link on (work replayed from a PC is kept)
    if (b.hisMessageId && !isInternal(req))
        requireFeature("his_link");
    const d = db();
    const p = patientInLocation(d, b.patientId, req.ctx.locationId, { activeOnly: true });
    const orderType = b.orderType ?? "regular";
    assertOrderType(d, orderType);
    assertPrnAllowed(req, orderType);
    assertItem(d, b.itemId);
    if (b.secItemId)
        assertItem(d, b.secItemId, "Additional item");
    const qpd = b.qtyPerDose ?? 1;
    // a single dose has no frequency (legacy OrderType_AfterUpdate: "Once" clears Duration; a leftover item-default
    // frequency would otherwise print "every N hours" on the label)
    const freq = orderType === "once" || orderType === "prn" ? null : b.frequencyHours ?? null;
    const prn = prnParts(orderType, b.prnMaxPerDay, b.prnMinHours, b.prnIndication);
    // legacy OrderType_AfterUpdate: "Once" clears Duration
    const duration = orderType === "once" ? null : b.durationDays || null;
    const isReg = regularTypes(d).has(orderType);
    if (orderType === "cont_drip" && b.dripRate === 0 && req.ctx.token !== "replay")
        throw bad(NO_RATE);
    const now = nowIso();
    const warnings = [];
    const inf = infusionParts(orderType, b.drugAmount, b.bagVolumeMl, b.dose);
    // allergies, interactions, duplicate therapy, dose limits, kidney rules, high-alert (core/safety.ts): confirmed before it is saved
    const alerts = (b.status ?? "active") === "active"
        ? safetyAlerts(d, { patientId: p.id, candidates: withAdditive(orderCandidate({ itemId: b.itemId, dose: inf.dose, drugAmount: inf.drug_amount,
                bagVolumeMl: inf.bag_volume_ml, dripRate: b.dripRate, qtyPerDose: qpd, frequencyHours: orderType === "prn" ? prnCheckFreq(prn) : freq, orderType, route: b.route ?? null }), b.secItemId) }) : [];
    // the patient already received this item for an order that was deleted, stopped or put on hold (an order deleted and
    // entered again, or replaced by a new one), today or for a coming day (a run for tomorrow done this evening): those
    // days' doses of the new order are not dispensed again unasked — the run skips it on those days and a mid-day dispense
    // needs force, as after editing a dispensed order. Other days run as usual.
    const today = medicalDay(clockNow(), scheduleSettings(d).dayStart).label;
    const given = itemsDispensedElsewhere(d, p.id, [b.itemId]).get(b.itemId);
    if (given)
        warnings.push(dispensedElsewhereWarning(given.name, given.days, today));
    // No first dose time given: 06:00 (the hospital's usual first dose, settings orders.first_dose_default), or — today,
    // once it has passed — the order's next dose on that chain (a single dose: now), as the order form and templates do;
    // a fixed-length course started at a passed 06:00 lost its first dose.
    let startDate = b.startDate ?? toLocalDate(clockNow()), firstDoseTime = b.firstDoseTime ?? firstDoseDefault(d);
    if (b.firstDoseTime === undefined && startDate === toLocalDate(clockNow()) && firstDoseTime < toHHMM(clockNow())) {
        if (freq && orderType !== "once")
            ({ startDate, firstDoseTime } = nextChainStart(startDate, firstDoseTime, freq, clockNow()));
        else if (orderType !== "cont_drip")
            firstDoseTime = toHHMM(clockNow());
    }
    const { id, safety } = d.tx(() => withSafety(req, d, { context: "order.create", patientId: p.id }, alerts, b.safety, (checkedBy) => {
        const order = nextDisplayOrder(d, p.id, isReg);
        const r = d.run(`INSERT INTO medication_orders(patient_id,item_id,sec_item_id,dose,frequency_hours,drip_rate,qty_per_dose,total_daily_qty,route,
         order_type,start_date,first_dose_time,duration_days,status,notes,display_order,created_by,created_at,updated_at,drug_amount,bag_volume_ml,
         prn_max_per_day,prn_min_hours,prn_indication)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [p.id, b.itemId, b.secItemId ?? null, inf.dose, freq, b.dripRate ?? null, qpd, tdq(orderType, qpd, freq, prn.prn_max_per_day), b.route ?? null,
            orderType, startDate, firstDoseTime, duration, b.status ?? "active", b.notes ?? null,
            order, req.ctx.userId, now, now, inf.drug_amount, inf.bag_volume_ml, prn.prn_max_per_day, prn.prn_min_hours, prn.prn_indication]);
        learnItemDefaults(d, { item_id: b.itemId, notes: b.notes ?? null, route: b.route ?? null, frequency_hours: freq, dose: inf.dose });
        for (const day of given?.days ?? [])
            markEditedAfterDispense(d, r.lastId, day);
        if (checkedBy)
            d.run("UPDATE medication_orders SET double_checked_by = ? WHERE id = ?", [checkedBy, r.lastId]);
        if (b.hisMessageId && !markAccepted(d, b.hisMessageId, r.lastId, p.id, req.ctx.userId, isInternal(req)))
            throw new HttpError(409, "This order from the hospital system was already dealt with, or is for another patient");
        return { id: r.lastId, ref: `order:${r.lastId}` };
    }));
    audit(req, "order.create", "order", id, { patientId: p.id, itemId: b.itemId, orderType, ...(warnings.length ? { warnings } : {}),
        ...(alerts.some((a) => a.level !== "info") ? { safetyConfirmed: alerts.filter((a) => a.level !== "info").map((a) => a.kind) } : {}) });
    const view = ordersWithSchedule(d, [orderRow(d, id, req.ctx.locationId)])[0];
    return { ...view, ...(warnings.length ? { warnings } : {}), ...(safety ? { safety } : {}) };
}
export default async function routes(app) {
    /** A patient's orders split into the two legacy lists, each ordered by display_order, with today's schedule. */
    app.get("/patient/:patientId", async (req) => {
        const d = db();
        const p = patientInLocation(d, req.params.patientId, req.ctx.locationId);
        const now = clockNow();
        // (1.74) an allergy recorded after an order was written is shown on it (runs leave it out until it is confirmed)
        const conflicts = allergyConflicts(d, p.id);
        const views = ordersWithSchedule(d, loadOrderRows(d, "o.patient_id = ?", [p.id]), now)
            .map((v) => (conflicts.has(v.id) ? { ...v, allergyConflict: conflicts.get(v.id) } : v));
        const s = scheduleSettings(d);
        const w = medicalDay(now, s.dayStart);
        return {
            now: toLocalIso(now).slice(0, 16), window: { start: slotKey(w.start), end: slotKey(w.end) }, graceHours: s.grace,
            regular: views.filter((v) => v.isRegular), other: views.filter((v) => !v.isRegular),
        };
    });
    app.get("/:id", async (req) => {
        const d = db();
        const row = orderRow(d, parse(zId, req.params.id), req.ctx.locationId);
        return ordersWithSchedule(d, [row])[0];
    });
    app.post("/", async (req) => createOrder(req, req.body));
    /** Update any field (partial). Total daily quantity is recomputed; changing list class moves the order to the end of the new list. */
    const update = async (req) => {
        requirePerm(req, "orders");
        const d = db();
        const id = parse(zId, req.params.id);
        const cur = orderRow(d, id, req.ctx.locationId);
        const b = parse(updateSchema, req.body);
        // A stopped order goes on again only when the user meant it: a status change made on the stopped order itself (the
        // form opened on it, or POST /:id/status). A form opened before the order was stopped — still open on another PC, or
        // offline work replayed later — that sends its old status with a notes or dose edit turned the order back on. Refused
        // (so a replay is listed as a sync problem instead of being applied).
        if (cur.status === "stopped" && b.status !== undefined && b.status !== cur.status && b.fromStatus !== cur.status)
            throw new HttpError(409, "This order was stopped meanwhile — nothing was saved. Open it again to see it as it is now, and set it active again if it is still needed", { code: "order_stopped" });
        if (b.itemId)
            assertItem(d, b.itemId);
        if (b.secItemId)
            assertItem(d, b.secItemId, "Additional item");
        if (b.orderType)
            assertOrderType(d, b.orderType);
        if (b.orderType && b.orderType !== cur.order_type)
            assertPrnAllowed(req, b.orderType);
        const pick = (k, col) => (b[k] !== undefined ? b[k] : cur[col]);
        const next = {
            item_id: pick("itemId", "item_id"), sec_item_id: pick("secItemId", "sec_item_id"),
            frequency_hours: pick("frequencyHours", "frequency_hours"), drip_rate: pick("dripRate", "drip_rate"),
            qty_per_dose: (b.qtyPerDose ?? cur.qty_per_dose), route: pick("route", "route"),
            order_type: (b.orderType ?? cur.order_type), start_date: b.startDate ?? cur.start_date,
            first_dose_time: b.firstDoseTime ?? cur.first_dose_time, duration_days: pick("durationDays", "duration_days"),
            status: b.status ?? cur.status, notes: pick("notes", "notes"),
            ...infusionParts((b.orderType ?? cur.order_type), pick("drugAmount", "drug_amount"), pick("bagVolumeMl", "bag_volume_ml"), pick("dose", "dose")),
            ...prnParts((b.orderType ?? cur.order_type), pick("prnMaxPerDay", "prn_max_per_day"), pick("prnMinHours", "prn_min_hours"), pick("prnIndication", "prn_indication")),
        };
        if (next.order_type === "once")
            next.duration_days = null;
        // (1.74) an as-needed order has no dose frequency: its interval is its own field
        if (next.order_type === "prn")
            next.frequency_hours = null;
        if (next.duration_days === 0)
            next.duration_days = null;
        if (next.order_type === "cont_drip" && next.drip_rate === 0 && cur.drip_rate !== 0 && req.ctx.token !== "replay")
            throw bad(NO_RATE);
        const reg = regularTypes(d);
        let editedDays = [];
        // checked again when what is given changes (another item, dose, quantity, frequency or type), or a held / stopped order goes on again
        // (an infusion's drug amount, volume and rate too: they make its dose and its day's dose)
        // (1.74) the route too, while "Route against form" is on
        const clinical = ["item_id", "sec_item_id", "dose", "qty_per_dose", "frequency_hours", "order_type", "drug_amount", "bag_volume_ml", "prn_max_per_day", "prn_min_hours"].some((k) => next[k] !== cur[k])
            || (featureOn("route_check") && (next.route ?? null) !== (cur.route ?? null))
            || (next.order_type === "cont_drip" && next.drip_rate !== cur.drip_rate)
            || (next.status === "active" && cur.status !== "active")
            // (1.74) an allergy recorded after the order was written: saving it, even unchanged, shows the allergy to confirm
            || (next.status === "active" && allergyConflicts(d, cur.patient_id, [id]).has(id));
        const alerts = clinical && next.status === "active" ? safetyAlerts(d, { patientId: cur.patient_id, candidates: withAdditive(orderCandidate({ itemId: next.item_id,
                dose: next.dose, drugAmount: next.drug_amount, bagVolumeMl: next.bag_volume_ml, dripRate: next.drip_rate, qtyPerDose: next.qty_per_dose,
                frequencyHours: next.order_type === "prn" ? prnCheckFreq(next) : next.frequency_hours, orderType: next.order_type, orderId: id, route: next.route }), next.sec_item_id) }) : [];
        const { safety } = d.tx(() => withSafety(req, d, { context: "order.update", patientId: cur.patient_id, ref: `order:${id}` }, alerts, b.safety, (checkedBy) => {
            let displayOrder = cur.display_order;
            if (reg.has(next.order_type) !== reg.has(cur.order_type))
                displayOrder = nextDisplayOrder(d, cur.patient_id, reg.has(next.order_type));
            d.run(`UPDATE medication_orders SET item_id=?, sec_item_id=?, dose=?, frequency_hours=?, drip_rate=?, qty_per_dose=?, total_daily_qty=?,
           route=?, order_type=?, start_date=?, first_dose_time=?, duration_days=?, status=?, notes=?, display_order=?, updated_at=?,
           drug_amount=?, bag_volume_ml=?, prn_max_per_day=?, prn_min_hours=?, prn_indication=? WHERE id=?`, [next.item_id, next.sec_item_id, next.dose, next.frequency_hours, next.drip_rate, next.qty_per_dose,
                tdq(next.order_type, next.qty_per_dose, next.frequency_hours, next.prn_max_per_day), next.route, next.order_type, next.start_date, next.first_dose_time,
                next.duration_days, next.status, next.notes, displayOrder, nowIso(), next.drug_amount, next.bag_volume_ml,
                next.prn_max_per_day, next.prn_min_hours, next.prn_indication, id]);
            learnItemDefaults(d, next);
            // today's doses already dispensed under the old schedule: runs skip the order today, manual dispense needs force
            if (scheduleChanged(cur, next))
                editedDays = recordEditAfterDispense(d, id, clockNow(), next, cur);
            if (checkedBy)
                d.run("UPDATE medication_orders SET double_checked_by = ? WHERE id = ?", [checkedBy, id]);
            return {};
        }));
        const { safety: _ack, fromStatus: _from, ...changes } = b;
        // (1.67) what each changed field was before, so the audit log can say "500 mg → 750 mg"
        const before = Object.fromEntries(Object.entries(ORDER_COLUMNS).filter(([k, col]) => k in changes && next[col] !== cur[col]).map(([k, col]) => [k, cur[col] ?? null]));
        audit(req, "order.update", "order", id, { ...changes, ...(editedDays.length ? { editedAfterDispense: editedDays } : {}), ...(Object.keys(before).length ? { before } : {}) });
        const view = ordersWithSchedule(d, [orderRow(d, id, req.ctx.locationId)])[0];
        return safety ? { ...view, safety } : view;
    };
    app.put("/:id", update);
    app.patch("/:id", update);
    app.delete("/:id", async (req) => {
        requirePerm(req, "orders");
        const d = db();
        const id = parse(zId, req.params.id);
        const cur = orderRow(d, id, req.ctx.locationId);
        d.run("DELETE FROM medication_orders WHERE id = ?", [id]);
        audit(req, "order.delete", "order", id, { patientId: cur.patient_id, itemId: cur.item_id, orderType: cur.order_type });
        return { ok: true };
    });
    /** Swap with the neighbour in the same list (legacy btnMoveUp/Down). The list is renumbered 1..n first so ties can't stall. */
    app.post("/:id/move", async (req) => {
        requirePerm(req, "orders");
        const d = db();
        const id = parse(zId, req.params.id);
        const { direction } = parse(z.object({ direction: z.enum(["up", "down"], { message: "Invalid direction" }) }), req.body);
        const cur = orderRow(d, id, req.ctx.locationId);
        const isReg = regularTypes(d).has(cur.order_type);
        const moved = d.tx(() => {
            const list = d.all(`SELECT o.id FROM medication_orders o JOIN order_types t ON t.code = o.order_type
         WHERE o.patient_id = ? AND t.is_regular = ? ORDER BY o.display_order, o.id`, [cur.patient_id, isReg ? 1 : 0]).map((r) => r.id);
            const i = list.indexOf(id);
            const j = direction === "up" ? i - 1 : i + 1;
            if (i < 0 || j < 0 || j >= list.length)
                return false;
            [list[i], list[j]] = [list[j], list[i]];
            list.forEach((oid, k) => d.run("UPDATE medication_orders SET display_order = ? WHERE id = ?", [k + 1, oid]));
            return true;
        });
        if (moved)
            audit(req, "order.move", "order", id, { direction });
        return { ok: true, moved };
    });
    /**
     * Alphabetical renumbering of a patient's lists (legacy admin utilities Module2.InitializeDisplayOrderByItemName /
     * Module7.InitializeDripDisplayOrder, which ran for every active patient). Here it is a per-patient action:
     * display_order = 1..n by the name shown in the list (selection name, else item name), ties by order id,
     * separately for the regular and the non-regular list. list = regular | other | both (default).
     */
    app.post("/patient/:patientId/renumber", async (req) => {
        requirePerm(req, "orders");
        const d = db();
        const p = patientInLocation(d, req.params.patientId, req.ctx.locationId);
        const { list } = parse(z.object({ list: z.enum(["regular", "other", "both"], { message: "Invalid list" }).default("both") }), req.body ?? {});
        const classes = list === "both" ? [1, 0] : list === "regular" ? [1] : [0];
        const changed = d.tx(() => {
            let n = 0;
            for (const isReg of classes) {
                const rows = d.all(`SELECT o.id, o.display_order FROM medication_orders o JOIN order_types t ON t.code = o.order_type JOIN items i ON i.id = o.item_id
           WHERE o.patient_id = ? AND t.is_regular = ?
           ORDER BY COALESCE(NULLIF(TRIM(i.selection_name), ''), i.name) COLLATE NOCASE, o.id`, [p.id, isReg]);
                rows.forEach((r, k) => {
                    if (r.display_order !== k + 1) {
                        d.run("UPDATE medication_orders SET display_order = ? WHERE id = ?", [k + 1, r.id]);
                        n++;
                    }
                });
            }
            return n;
        });
        audit(req, "order.renumber_alpha", "patient", p.id, { list, changed });
        return { ok: true, changed };
    });
    app.post("/:id/status", async (req) => {
        requirePerm(req, "orders");
        const d = db();
        const id = parse(zId, req.params.id);
        const { status, safety: ack } = parse(z.object({ status: orderFields.status, safety: zSafetyAck }), req.body);
        const cur = orderRow(d, id, req.ctx.locationId);
        let safety;
        if (cur.status !== status) {
            // a held or stopped order that goes on again is checked like a new one
            const alerts = status === "active" ? safetyAlerts(d, { patientId: cur.patient_id, candidates: withAdditive(orderCandidate({ itemId: cur.item_id, dose: cur.dose,
                    drugAmount: cur.drug_amount, bagVolumeMl: cur.bag_volume_ml, dripRate: cur.drip_rate, qtyPerDose: cur.qty_per_dose,
                    frequencyHours: cur.order_type === "prn" ? prnCheckFreq(cur) : cur.frequency_hours, orderType: cur.order_type, orderId: id }), cur.sec_item_id) }) : [];
            ({ safety } = d.tx(() => withSafety(req, d, { context: "order.status", patientId: cur.patient_id, ref: `order:${id}` }, alerts, ack, (checkedBy) => {
                d.run("UPDATE medication_orders SET status = ?, updated_at = ? WHERE id = ?", [status, nowIso(), id]);
                if (checkedBy)
                    d.run("UPDATE medication_orders SET double_checked_by = ? WHERE id = ?", [checkedBy, id]);
                return {};
            })));
            audit(req, "order.status", "order", id, { from: cur.status, to: status });
        }
        const view = ordersWithSchedule(d, [orderRow(d, id, req.ctx.locationId)])[0];
        return safety ? { ...view, safety } : view;
    });
    /**
     * Label preview for the doses still remaining today (legacy cmdPrintLabel_Click). No dispense.
     * Non-regular continuous drips print one drip label without a dose time.
     */
    app.get("/:id/labels", async (req) => {
        const d = db();
        const id = parse(zId, req.params.id);
        const row = orderRow(d, id, req.ctx.locationId);
        const view = ordersWithSchedule(d, [row])[0];
        const kind = row.order_type === "cont_drip" ? "drip" : "medication";
        if (row.status !== "active")
            return { kind, times: [], labels: [], message: view.schedule.stateText || "Order is not active" };
        // (1.74) an as-needed order has no dose times: one label without a time, for the supply
        const single = kind === "drip" || row.order_type === "prn";
        const times = single ? [null] : view.schedule.remaining.map((k) => k.slice(11, 16));
        return {
            kind, times, labels: single ? medicationLabels(d, row, req.ctx.locationId, times) : doseLabels(d, row, req.ctx.locationId, view.schedule.remaining),
            message: times.length ? null : "No doses of this order remaining today",
        };
    });
    /** All label copies of the medical day (used when no dose remains, legacy prints every copy). */
    app.get("/:id/labels/day", async (req) => {
        const d = db();
        const row = orderRow(d, parse(zId, req.params.id), req.ctx.locationId);
        const kind = row.order_type === "cont_drip" ? "drip" : "medication";
        // same rule as /:id/labels: stopped / held orders are not labelled
        if (row.status !== "active")
            return { kind, times: [], labels: [], message: ordersWithSchedule(d, [row])[0].schedule.stateText || "Order is not active" };
        // (1.74) as needed: one label, no dose time
        if (isPrn(row))
            return { kind, times: [null], labels: medicationLabels(d, row, req.ctx.locationId, [null]) };
        const s = scheduleSettings(d);
        const w = medicalDay(clockNow(), s.dayStart);
        const times = labelTimes({ ...row }, w);
        return { kind, times, labels: kind === "medication" && times.length
                ? doseLabels(d, row, req.ctx.locationId, planForWindow(row, w).slots.map(slotKey))
                : medicationLabels(d, row, req.ctx.locationId, times.length ? times : [null]) };
    });
    /**
     * Drip next-dispense calculator (legacy cmdTimer_Click): bag volume mL / rate mL/h → next_dispense_at.
     * volumeMl defaults to the numeric part of the order's dose, rateMlH to the order's drip rate. Saves the result.
     */
    app.post("/:id/drip-calc", async (req) => {
        requirePerm(req, "orders");
        const d = db();
        const id = parse(zId, req.params.id);
        const row = orderRow(d, id, req.ctx.locationId);
        const b = parse(z.object({
            volumeMl: num("Bag volume must be a number").optional(),
            rateMlH: num("Drip rate must be a number").optional(),
            safety: zSafetyAck,
        }), req.body ?? {});
        const vol = b.volumeMl ?? row.bag_volume_ml ?? parseVolume(row.dose);
        const rate = b.rateMlH ?? row.drip_rate;
        const r = dripNext(vol, rate);
        // (1.74) a new rate here is a new dose an hour: it was saved with no safety check (an infusion's dose limits are by
        // its rate). Checked as an order change; the order form saves the rate first, so it sends the rate it has.
        const rateChanged = row.order_type === "cont_drip" && row.status === "active" && rate !== row.drip_rate;
        const alerts = rateChanged ? safetyAlerts(d, { patientId: row.patient_id, candidates: withAdditive(orderCandidate({ itemId: row.item_id, dose: row.dose,
                drugAmount: row.drug_amount, bagVolumeMl: row.bag_volume_ml, dripRate: rate, qtyPerDose: row.qty_per_dose, frequencyHours: row.frequency_hours,
                orderType: row.order_type, orderId: id }), row.sec_item_id) }) : [];
        const { safety } = d.tx(() => withSafety(req, d, { context: "order.update", patientId: row.patient_id, ref: `order:${id}` }, alerts, b.safety, () => {
            d.run("UPDATE medication_orders SET next_dispense_at = ?, drip_rate = ?, updated_at = ? WHERE id = ?", [r.nextDispenseAt, rate, nowIso(), id]);
            return {};
        }));
        audit(req, "order.drip_calc", "order", id, { volumeMl: vol, rateMlH: rate, nextDispenseAt: r.nextDispenseAt, ...(rateChanged ? { before: { dripRate: row.drip_rate } } : {}) });
        return { ...r, volumeMl: vol, rateMlH: rate, ...(safety ? { safety } : {}) };
    });
}
