import { db } from "../../db/index.js";
import { HttpError } from "../../lib/http.js";
import { addDays, addHours, now as clockNow, parseLocal, slotKey, toLocalDate, toLocalIso } from "../../lib/time.js";
import { medicalDay, round3 } from "../../core/schedule.js";
import { heldSql, tempBlockedSql } from "../../core/fefo.js";
import { featureOn } from "../../core/feature-gate.js";
import { settingNum } from "../../core/settings.js";
import { dispensedSlots, loadOrderRows, scheduleInfo, scheduleSettings } from "../orders/view.js";
import { VERIFIED_FIELDS, verificationMode } from "../clinical/schema.js";
import { approvalQueue, reviewsDue } from "../stewardship/routes.js";
import { admissions } from "../medrec/routes.js";
import { openOwed } from "../stock/owed.js";
import { inspectionsToday } from "../quality/inspections.js";
import { handoverToday } from "../desk/handover.js";
import { tasksToday } from "../desk/tasks.js";
import { policiesToday } from "../desk/policies.js";
import { monitoringToday } from "../labs/monitoring.js";
/** Permissions that open the Today screen (web/src/app/nav.tsx asks for the same). */
export const TODAY_PERMS = ["dispense", "runs", "orders", "orders.verify"];
const text = (v) => (v == null || v === "" ? null : String(v));
export function lateAndMissed(d, locationId, now) {
    const s = scheduleSettings(d);
    const w = medicalDay(now, s.dayStart);
    const rows = loadOrderRows(d, "o.status = 'active' AND p.active = 1 AND d.location_id = ?", [locationId]);
    const disp = dispensedSlots(d, rows.map((r) => r.id), w.start, w.end);
    const patients = new Map(d.all("SELECT p.id, p.department_id AS dept, p.unidentified AS n FROM patients p JOIN departments d ON d.id = p.department_id WHERE p.active = 1 AND d.location_id = ?", [locationId]).map((r) => [r.id, r]));
    const doses = [];
    for (const r of rows) {
        const sched = scheduleInfo(r, now, s, disp.get(r.id));
        for (const slot of sched.slots) {
            if (slot.state !== "due" && slot.state !== "missed")
                continue;
            doses.push({
                state: slot.state === "due" ? "late" : "missed", at: slot.at, orderId: r.id, patientId: r.patient_id, patientName: r.patient_name,
                unidentified: patients.get(r.patient_id)?.n != null, departmentId: patients.get(r.patient_id)?.dept ?? null, department: r.department ?? null,
                itemName: r.item_tall_man || r.item_name, dose: r.dose ?? null, qtyPerDose: r.qty_per_dose, unit: r.unit ?? null, route: r.route ?? null,
                highAlert: !!r.item_high_alert, verified: r.verified_at != null,
            });
        }
    }
    // by department, then the oldest dose first (missed before late), then the patient
    doses.sort((a, b) => (a.department ?? "").localeCompare(b.department ?? "") || a.at.localeCompare(b.at) || a.patientName.localeCompare(b.patientName));
    return { window: { start: slotKey(w.start), end: slotKey(w.end), label: w.label }, graceHours: s.grace, doses };
}
/** What changed in the checked fields since the order was last verified (item ids → names). */
export function verifiedChanges(d, row, verifiedValues) {
    if (!verifiedValues)
        return null;
    let was;
    try {
        was = JSON.parse(verifiedValues);
    }
    catch {
        return null;
    }
    const out = [];
    const itemName = (id) => (id == null ? null : d.get("SELECT COALESCE(selection_name, name) AS n FROM items WHERE id = ?", [String(id)])?.n ?? String(id));
    for (const f of VERIFIED_FIELDS) {
        const a = was[f] ?? null, b = row[f] ?? null;
        const same = typeof a === "number" || typeof b === "number" ? (a == null && b == null) || (a != null && b != null && Math.abs(Number(a) - Number(b)) < 1e-9) : text(a) === text(b);
        if (same)
            continue;
        out.push(f === "item_id" || f === "sec_item_id" ? { field: f, from: itemName(a), to: itemName(b) } : { field: f, from: text(a), to: text(b) });
    }
    return out;
}
export function toVerify(d, locationId, userId, now) {
    const mode = verificationMode();
    if (mode === "off")
        return { mode, rows: [] };
    const rows = d.all(`SELECT o.*, p.name AS patient_name, p.unidentified AS patient_unidentified, d.name AS department, d.id AS department_id,
       COALESCE(i.selection_name, i.name) AS item_name, i.unit, i.high_alert AS item_high_alert,
       EXISTS (SELECT 1 FROM audit_log a WHERE a.entity = 'order' AND a.entity_id = CAST(o.id AS TEXT) AND a.action IN ('order.verify', 'order.update')) AS touched
     FROM medication_orders o JOIN patients p ON p.id = o.patient_id JOIN departments d ON d.id = p.department_id JOIN items i ON i.id = o.item_id
     WHERE o.verified_at IS NULL AND o.status <> 'stopped' AND p.active = 1 AND d.location_id = ?
     ORDER BY o.updated_at, o.id`, [locationId]);
    const names = new Map(d.all("SELECT id, display_name FROM users").map((u) => [u.id, u.display_name]));
    return {
        mode,
        rows: rows.map((r) => {
            const changes = verifiedChanges(d, r, r.verified_values ?? null);
            // changed since a check: the fields that differ; never checked: new (an order written before verification began
            // and changed since has no record of what was checked: "changed" with no details)
            const kind = changes ? "changed" : r.touched && r.created_at !== r.updated_at ? "changed" : "new";
            const since = String(r.updated_at ?? r.created_at ?? "");
            return {
                orderId: r.id, patientId: r.patient_id, patientName: r.patient_name, unidentified: r.patient_unidentified != null,
                departmentId: r.department_id, department: r.department, itemName: r.item_name, highAlert: !!r.item_high_alert, unit: r.unit ?? null,
                dose: r.dose ?? null, qtyPerDose: r.qty_per_dose, frequencyHours: r.frequency_hours ?? null, route: r.route ?? null, orderType: r.order_type,
                status: r.status, since, waitedMinutes: since ? Math.max(0, Math.round((now.getTime() - parseLocal(since.slice(0, 19)).getTime()) / 60_000)) : null,
                writtenBy: r.written_by ? names.get(r.written_by) ?? null : null, mine: r.written_by === userId,
                kind, changes: changes ?? [],
            };
        }),
    };
}
export function stockProblems(d, locationId, today) {
    // what each item can still give here: real stock (not expired, not held) and TEMP stock FEFO would use
    const stock = new Map(d.all(`SELECT b.item_id AS itemId,
       COALESCE(SUM(CASE WHEN b.is_placeholder = 0 THEN b.qty END), 0) AS usable,
       COALESCE(SUM(CASE WHEN b.is_placeholder = 1 AND NOT ${tempBlockedSql("b")} THEN b.qty END), 0) AS temp
     FROM batches b WHERE b.location_id = ? AND b.qty > 0 AND (b.expiry_date IS NULL OR b.expiry_date >= ?) AND NOT ${heldSql("b")}
     GROUP BY b.item_id`, [locationId, today]).map((r) => [r.itemId, r]));
    // the items that matter today: those with active orders here, those with a minimum level here, those used in 30 days
    const ordered = new Map(d.all(`SELECT o.item_id AS itemId, COUNT(*) AS orders, COUNT(DISTINCT o.patient_id) AS patients
     FROM medication_orders o JOIN patients p ON p.id = o.patient_id JOIN departments d ON d.id = p.department_id
     WHERE o.status = 'active' AND p.active = 1 AND d.location_id = ? GROUP BY o.item_id`, [locationId]).map((r) => [r.itemId, r]));
    const levels = featureOn("stock_levels") ? new Map(d.all("SELECT item_id AS itemId, min_qty AS min FROM stock_levels WHERE location_id = ? AND min_qty IS NOT NULL", [locationId]).map((r) => [r.itemId, r.min])) : new Map();
    const used = d.all(`SELECT item_id AS itemId FROM dispenses WHERE location_id = ? AND at >= ? GROUP BY item_id
     HAVING SUM(CASE WHEN type = 'return' THEN -qty ELSE qty END) > 0`, [locationId, toLocalDate(addDays(parseLocal(today), -29))]).map((r) => r.itemId);
    const ids = new Set([...ordered.keys(), ...levels.keys(), ...used]);
    if (!ids.size)
        return [];
    const items = new Map(d.all(`SELECT id, COALESCE(selection_name, name) AS name, unit, controlled, active FROM items WHERE id IN (${[...ids].map(() => "?").join(",")})`, [...ids]).map((r) => [r.id, r]));
    const out = [];
    for (const id of ids) {
        const it = items.get(id);
        if (!it || !it.active)
            continue;
        const s = stock.get(id);
        const usable = round3(s?.usable ?? 0), temp = it.controlled ? 0 : round3(s?.temp ?? 0);
        const min = levels.get(id) ?? null;
        const status = usable + temp <= 0 ? "out" : min != null && usable < min ? "below" : null;
        if (!status)
            continue;
        const o = ordered.get(id);
        out.push({ itemId: id, itemName: it.name, unit: it.unit, usable, temp, min, status, activeOrders: o?.orders ?? 0, patients: o?.patients ?? 0 });
    }
    // items patients are waiting for first, then what ran out before what is only low, then the most orders
    return out.sort((a, b) => Number(b.activeOrders > 0) - Number(a.activeOrders > 0) || Number(b.status === "out") - Number(a.status === "out")
        || b.activeOrders - a.activeOrders || a.itemName.localeCompare(b.itemName));
}
/** Batches expired and still in stock, and those expiring within `soonDays` (the soonest 200), with the counts of all. */
export function expiryProblems(d, locationId, today, soonDays) {
    const until = toLocalDate(addDays(parseLocal(today), soonDays));
    const counts = d.get(`SELECT COALESCE(SUM(expiry_date < ?), 0) AS expired, COALESCE(SUM(expiry_date >= ?), 0) AS expiring FROM batches
     WHERE location_id = ? AND qty > 0 AND is_placeholder = 0 AND expiry_date IS NOT NULL AND expiry_date <= ?`, [today, today, locationId, until]);
    const rows = d.all(`SELECT b.id AS batchId, b.item_id AS itemId, COALESCE(i.selection_name, i.name, b.item_id) AS itemName, i.unit, b.batch_no AS batchNo, b.expiry_date AS expiry, b.qty
     FROM batches b LEFT JOIN items i ON i.id = b.item_id
     WHERE b.location_id = ? AND b.qty > 0 AND b.is_placeholder = 0 AND b.expiry_date IS NOT NULL AND b.expiry_date <= ?
     ORDER BY b.expiry_date, itemName LIMIT 200`, [locationId, until])
        .map((r) => ({ ...r, qty: round3(r.qty), status: (r.expiry < today ? "expired" : "expiring"),
        daysLeft: Math.round((parseLocal(r.expiry).getTime() - parseLocal(today).getTime()) / 86_400_000) }));
    return { counts, rows };
}
/** Admissions of the last 3 days still to reconcile (the newest first), and the last 30 days' 24-hour figure. */
function reconcileToday(d, locationId, now) {
    const today = toLocalDate(now);
    const month = admissions(d, locationId, toLocalDate(addDays(now, -29)), today);
    const since = toLocalDate(addDays(now, -2));
    return {
        rows: month.rows.filter((r) => r.active && r.admittedAt.slice(0, 10) >= since && (r.state === "waiting" || r.state === "overdue"))
            .map((r) => ({ ...r, waitedMinutes: Math.max(0, Math.round((now.getTime() - parseLocal(r.admittedAt.slice(0, 19)).getTime()) / 60_000)) })),
        figure: month.figure,
    };
}
/**
 * (1.74) The fridges to look at now: the last reading out of range (the medicines in it may be spoilt), or no reading for
 * longer than the gap between the readings it should have (24 h ÷ readings a day, and an hour's grace).
 */
export function fridgeProblems(d, locationId, now) {
    if (!featureOn("fridges"))
        return [];
    const rows = d.all(`SELECT f.id, f.name, f.min_c AS "minC", f.max_c AS "maxC", f.readings_per_day AS "perDay", f.created_at AS "createdAt",
       r.at AS "lastAt", r.temp_c AS "lastTemp", r.out_of_range AS "lastOut", r.action
     FROM fridges f LEFT JOIN fridge_readings r ON r.id = (SELECT id FROM fridge_readings x WHERE x.fridge_id = f.id ORDER BY x.at DESC, x.id DESC LIMIT 1)
     WHERE f.active = 1 AND f.location_id = ? ORDER BY f.name`, [locationId]);
    const out = [];
    for (const f of rows) {
        const gap = 24 / Math.max(1, f.perDay || 1);
        const due = addHours(parseLocal(String(f.lastAt ?? f.createdAt).slice(0, 19)), gap + 1);
        const base = { fridgeId: f.id, name: f.name, lastAt: f.lastAt, lastTemp: f.lastTemp, minC: f.minC, maxC: f.maxC, action: f.action, dueAt: toLocalIso(due).slice(0, 16) };
        if (f.lastOut)
            out.push({ ...base, status: "out_of_range" });
        else if (now > due)
            out.push({ ...base, status: "overdue" });
    }
    return out;
}
export default async function routes(app) {
    app.get("/", async (req) => {
        if (!TODAY_PERMS.some((p) => req.ctx.perms.has(p)))
            throw new HttpError(403, "Today is for those who do the daily work (dispensing, the daily run, orders)");
        const d = db();
        const now = clockNow();
        const loc = req.ctx.locationId;
        const today = toLocalDate(now);
        const soon = settingNum("alerts.expiring_days") || 30;
        const lm = lateAndMissed(d, loc, now);
        const verify = toVerify(d, loc, req.ctx.userId, now);
        const stock = stockProblems(d, loc, today);
        const expiry = expiryProblems(d, loc, today, soon);
        const abx = featureOn("stewardship") ? { approvals: approvalQueue(loc), reviews: reviewsDue(loc) } : null;
        const medrec = featureOn("med_rec") ? reconcileToday(d, loc, now) : null;
        const fridges = fridgeProblems(d, loc, now);
        // (1.74) offline dispensing the records had no stock for: count these items (stock/owed.ts)
        const owed = openOwed(d, loc);
        const inspections = inspectionsToday(d, loc, today);
        const handover = handoverToday(d, loc, req.ctx.userId), tasks = tasksToday(d, loc, now), policies = policiesToday(d, req.ctx.userId);
        const monitoring = monitoringToday(loc, now);
        return {
            now: slotKey(now), day: lm.window, graceHours: lm.graceHours, expiringDays: soon, verificationMode: verify.mode,
            counts: {
                late: lm.doses.filter((x) => x.state === "late").length, missed: lm.doses.filter((x) => x.state === "missed").length,
                toVerify: verify.rows.length, outOfStock: stock.filter((x) => x.status === "out").length, belowMin: stock.filter((x) => x.status === "below").length,
                expired: expiry.counts.expired, expiring: expiry.counts.expiring, toCount: new Set(owed.map((o) => o.itemId)).size,
                ...(abx ? { toApprove: abx.approvals.filter((r) => r.state === "pending").length, reviews: abx.reviews.length } : {}),
                ...(medrec ? { toReconcile: medrec.rows.length } : {}),
                fridgeOut: fridges.filter((x) => x.status === "out_of_range").length, fridgeOverdue: fridges.filter((x) => x.status === "overdue").length,
            },
            doses: lm.doses, verify: verify.rows, stock, expiry: expiry.rows, fridges, owed,
            ...(abx ? { abx } : {}), ...(medrec ? { medrec } : {}), ...(inspections ? { inspections } : {}), ...(handover ? { handover } : {}), ...(tasks ? { tasks } : {}), ...(policies ? { policies } : {}),
            ...(monitoring ? { monitoring } : {}),
        };
    });
}
