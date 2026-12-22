// /api/reports — dispensing reports (legacy rptDispenseSummary, Dispensereportform/qryDispensed, patientsdispensereportform,
// rptMedicationsByPatient / rptMedicationSummaryByItem / qryPatientMedications24h). Every report supports ?format=csv.
// Fixes vs legacy: LEFT JOINs everywhere (legacy INNER JOINs on ItemBatches / Dispensetypesarabic dropped rows — §5 #17),
// bound parameters (§5 #4), walk-in names from the dispenses.patient_name snapshot (legacy UNION query multiplied rows),
// active-medication totals computed from the schedule engine (legacy TotalDailyQuantity was 0 for template orders — §5 #13).
import { foldLike } from "../../lib/fold.js";
import { z } from "zod";
import { db } from "../../db/index.js";
import { parse, bad, requirePerm, zDateTime, zDate } from "../../lib/http.js";
import { now as clockNow, toLocalDate, toLocalIso, addDays, parseLocal } from "../../lib/time.js";
import { ORDER_SELECT } from "../../core/labels.js";
import { endOf, medicalDay, medicalDayOf, planForWindow, averagePerDay, round3 } from "../../core/schedule.js";
import { available, stockSummary } from "../../core/fefo.js";
import { sendExport } from "./csv.js";
import { COST, locSql, moneyVisible, r2, reportScope } from "../../core/finance.js";
import management from "./management.js";
const zList = z.union([z.string(), z.array(z.string())]).optional()
    .transform((v) => (v == null ? [] : (Array.isArray(v) ? v : v.split(","))).map((s) => s.trim()).filter(Boolean));
const zStr = z.string().trim().max(200).optional().transform((v) => v || undefined);
const base = {
    start: zDateTime.optional(),
    end: zDateTime.optional(),
    types: zList,
    locationId: z.coerce.number().int().positive().optional(),
    /** (1.74) every pharmacy at once (with "Work in any pharmacy") */
    scope: z.enum(["location", "all"]).optional(),
    /** (1.74) the dispensing to one department's patients */
    departmentId: z.coerce.number().int().positive().optional(),
    format: z.enum(["json", "csv", "xlsx"]).default("json"),
};
const zFilters = z.object({
    ...base,
    patientId: zStr, name: zStr, itemId: zStr,
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(500).default(100),
    /** (1.74) the summary and the patient totals, a page of patients at a time (pageSize patients) instead of the whole period */
    paged: z.coerce.number().int().min(0).max(1).optional(),
});
/** "Work in any pharmacy" may report on any pharmacy, or (1.74) on every one at once; everyone else on their own. */
const scopeOf = reportScope;
/** Inclusive range: start at :00 seconds, end at :59 seconds (legacy end default 23:59:59). Default = today. */
function rangeOf(q) {
    const today = toLocalDate(clockNow());
    const start = (q.start ?? `${today}T00:00`).slice(0, 16) + ":00";
    const end = (q.end ?? `${today}T23:59`).slice(0, 16) + ":59";
    if (end < start)
        throw bad("The end of the period must be after its start");
    return { start, end };
}
function dispenseWhere(s, q) {
    const { start, end } = rangeOf(q);
    const l = locSql(s, "d.location_id");
    const parts = [l.sql, "d.at >= ?", "d.at <= ?"];
    const params = [...l.params, start, end];
    // (1.74) by the patient's department now, as Analytics' departments (a walk-in has none)
    if (q.departmentId) {
        parts.push("p.department_id = ?");
        params.push(q.departmentId);
    }
    if (q.types.length) {
        parts.push(`d.type IN (${q.types.map(() => "?").join(",")})`);
        params.push(...q.types);
    }
    if (q.patientId) {
        parts.push("d.patient_id = ?");
        params.push(q.patientId);
    }
    if (q.name) {
        parts.push("hps_fold(COALESCE(p.name, d.patient_name, '')) LIKE ? ESCAPE '\\'");
        params.push(foldLike(q.name));
    }
    if (q.itemId) {
        parts.push("d.item_id = ?");
        params.push(q.itemId);
    }
    return { sql: parts.join(" AND "), params };
}
/** Most rows the dispensing log's CSV holds. */
export const CSV_MAX = 100_000;
/** Most days the consumption trend returns. */
const DAILY_MAX = 400;
const PATIENT_NAME = "COALESCE(p.name, d.patient_name, d.patient_id, '')";
/** (1.74) A dispense row's value in EGP, returns negative (needs `b` batches and `i` items joined). */
const VALUE = `(CASE WHEN d.type = 'return' THEN -d.qty ELSE d.qty END) * ${COST}`;
const UNPRICED = `CASE WHEN ${COST} IS NULL THEN 1 ELSE 0 END`;
/** The pharmacy's name on every row of a report of all pharmacies. */
const LOC_NAME = "(SELECT name FROM locations WHERE id = d.location_id)";
/**
 * (1.74) A report grouped by patient, one page of patients at a time: a year of a big hospital was 10–12 MB of JSON
 * for the screen to take in at once. `grouped` is the report's query without its ORDER BY; the totals are over the
 * whole period. Patients come in name order (then id, so two patients of the same name never mix), and each
 * patient's rows in `rowOrder`.
 */
function patientPage(grouped, params, rowOrder, page, pageSize) {
    const totals = db().get(`SELECT COUNT(*) AS rows, COUNT(DISTINCT IFNULL(patientId, '')) AS patients, COUNT(DISTINCT itemId) AS items FROM (${grouped})`, params);
    const rows = db().all(`WITH g AS (${grouped}),
       pk AS (SELECT IFNULL(patientId, '') AS k, MAX(patientName) AS n FROM g GROUP BY k ORDER BY n, k LIMIT ? OFFSET ?)
     SELECT g.* FROM g JOIN pk ON pk.k = IFNULL(g.patientId, '') ORDER BY pk.n, pk.k, ${rowOrder}`, [...params, pageSize, (page - 1) * pageSize]);
    return { rows, totals, page, pageSize };
}
const fmtCsvDate = (s) => (s ? s.replace("T", " ").slice(0, 16) : "");
export default async function routes(app) {
    app.addHook("preHandler", async (req) => requirePerm(req, "reports"));
    // (1.74) waste, stock-outs and the month-end pack
    await app.register(management);
    /** Net quantity per patient + item (returns subtract), HAVING net ≠ 0 — legacy rptDispenseSummary. */
    app.get("/dispense-summary", async (req, reply) => {
        const q = parse(zFilters, req.query);
        const money = moneyVisible(req);
        const w = dispenseWhere(scopeOf(req, q), q);
        const grouped = `SELECT d.patient_id AS patientId, MAX(${PATIENT_NAME}) AS patientName, MAX(p.coverage) AS coverage, ${money ? `SUM(${VALUE}) AS value,` : ""}
              MAX(dep.name) AS department, d.item_id AS itemId, COALESCE(MAX(i.name), d.item_id) AS itemName, MAX(i.unit) AS unit,
              ROUND(SUM(CASE WHEN d.type = 'return' THEN 0 ELSE d.qty END), 3) AS dispensed,
              ROUND(SUM(CASE WHEN d.type = 'return' THEN d.qty ELSE 0 END), 3) AS returned,
              ROUND(SUM(CASE WHEN d.type = 'return' THEN -d.qty ELSE d.qty END), 3) AS netQty
       FROM dispenses d
       LEFT JOIN patients p ON p.id = d.patient_id
       LEFT JOIN departments dep ON dep.id = p.department_id
       LEFT JOIN items i ON i.id = d.item_id
       LEFT JOIN batches b ON b.id = d.batch_id
       WHERE ${w.sql}
       GROUP BY IFNULL(d.patient_id, ''), d.item_id
       HAVING ABS(SUM(CASE WHEN d.type = 'return' THEN -d.qty ELSE d.qty END)) > 0.0005`;
        if (q.paged && q.format === "json") {
            // (the value over the whole period, not the page)
            const pg = patientPage(grouped, w.params, "g.itemName, g.itemId", q.page, q.pageSize);
            if (money)
                for (const r of pg.rows)
                    r.value = r.value == null ? null : r2(r.value);
            const sums = db().get(`SELECT ${money ? "SUM(value)" : "NULL"} AS v, SUM(dispensed) AS dispensed, SUM(returned) AS returned, SUM(netQty) AS netQty FROM (${grouped})`, w.params);
            return { range: rangeOf(q), money, ...pg, totals: { ...pg.totals, dispensed: round3(sums?.dispensed ?? 0), returned: round3(sums?.returned ?? 0),
                    netQty: round3(sums?.netQty ?? 0), value: money ? r2(sums?.v ?? 0) : undefined } };
        }
        const rows = db().all(`${grouped} ORDER BY patientName, itemName`, w.params);
        const valueTotal = money ? r2(rows.reduce((n, r) => n + (r.value ?? 0), 0)) : undefined;
        if (money)
            for (const r of rows)
                r.value = r.value == null ? null : r2(r.value);
        if (q.format !== "json")
            return sendExport(reply, q.format, "dispense-summary", rows, [
                { header: "Patient ID", value: (r) => r.patientId }, { header: "Patient name", value: (r) => r.patientName },
                { header: "Coverage", value: (r) => r.coverage }, { header: "Department", value: (r) => r.department },
                { header: "Item", value: (r) => r.itemName }, { header: "Item code", value: (r) => r.itemId }, { header: "Unit", value: (r) => r.unit },
                { header: "Dispensed", value: (r) => r.dispensed }, { header: "Returned", value: (r) => r.returned }, { header: "Net", value: (r) => r.netQty },
                ...(money ? [{ header: "Value (EGP)", value: (r) => r.value }] : []),
            ]);
        return {
            range: rangeOf(q), rows, money,
            totals: { rows: rows.length, patients: new Set(rows.map((r) => r.patientId ?? "")).size, items: new Set(rows.map((r) => r.itemId)).size,
                dispensed: round3(rows.reduce((n, r) => n + r.dispensed, 0)), returned: round3(rows.reduce((n, r) => n + r.returned, 0)),
                netQty: round3(rows.reduce((n, r) => n + r.netQty, 0)), value: valueTotal },
        };
    });
    /** Line-by-line dispense log, newest first, with batch and user — legacy Dispensereportform / qryDispensed. */
    app.get("/dispense-log", async (req, reply) => {
        const q = parse(zFilters, req.query);
        const money = moneyVisible(req);
        const s = scopeOf(req, q);
        const w = dispenseWhere(s, q);
        const from = `FROM dispenses d
       LEFT JOIN patients p ON p.id = d.patient_id
       LEFT JOIN departments dep ON dep.id = p.department_id
       LEFT JOIN items i ON i.id = d.item_id
       LEFT JOIN batches b ON b.id = d.batch_id
       LEFT JOIN dispense_types t ON t.code = d.type
       LEFT JOIN users u ON u.id = d.user_id
       WHERE ${w.sql}`;
        const select = `SELECT d.id, d.at, d.patient_id AS patientId, ${PATIENT_NAME} AS patientName, p.coverage, dep.name AS department, p.bed,
              d.item_id AS itemId, COALESCE(i.name, d.item_id) AS itemName, i.unit, d.qty, d.type, COALESCE(t.name, d.type) AS typeName,
              b.batch_no AS batchNo, b.expiry_date AS expiry, b.is_placeholder AS isPlaceholder, u.display_name AS userName,
              d.order_id AS orderId, d.walkin_ticket_id AS ticketId, d.run_id AS runId, d.notes
              ${money ? `, ROUND(${VALUE}, 2) AS value` : ""}${s.all ? `, ${LOC_NAME} AS pharmacy` : ""}
       ${from} ORDER BY d.at DESC, d.id DESC`;
        if (q.format !== "json") {
            // (1.74) the file stops at CSV_MAX rows, and says so in its last row: a year's log of a busy hospital is longer, and
            // the file was cut in silence, so totals worked out from it in Excel were short
            const rows = db().all(`${select} LIMIT ${CSV_MAX + 1}`, w.params);
            const cut = rows.length > CSV_MAX;
            if (cut)
                rows.splice(CSV_MAX, rows.length, { at: null, patientName: `Only the latest ${CSV_MAX} of the period's movements are in this file: export a shorter period for the rest.` });
            return sendExport(reply, q.format, "dispense-log", rows, [
                ...(s.all ? [{ header: "Pharmacy", value: (r) => r.pharmacy }] : []),
                { header: "Date & time", value: (r) => fmtCsvDate(r.at) }, { header: "Patient ID", value: (r) => r.patientId },
                { header: "Patient name", value: (r) => r.patientName }, { header: "Department", value: (r) => r.department },
                { header: "Item", value: (r) => r.itemName }, { header: "Quantity", value: (r) => (r.type === "return" ? -r.qty : r.qty) },
                { header: "Unit", value: (r) => r.unit }, { header: "Dispense type", value: (r) => r.typeName },
                { header: "Batch no.", value: (r) => (r.batchNo ? (r.isPlaceholder ? `TEMP-${r.batchNo}` : r.batchNo) : "") },
                { header: "Expiry", value: (r) => r.expiry }, { header: "User", value: (r) => r.userName }, { header: "Notes", value: (r) => r.notes },
                ...(money ? [{ header: "Value (EGP)", value: (r) => r.value }] : []),
            ]);
        }
        const agg = db().get(`SELECT COUNT(*) AS n,
        ROUND(SUM(CASE WHEN d.type='return' THEN 0 ELSE d.qty END),3) AS dispensed,
        ROUND(SUM(CASE WHEN d.type='return' THEN d.qty ELSE 0 END),3) AS returned,
        COUNT(DISTINCT d.item_id) AS items ${money ? `, SUM(${VALUE}) AS value` : ""} ${from}`, w.params);
        const rows = db().all(`${select} LIMIT ? OFFSET ?`, [...w.params, q.pageSize, (q.page - 1) * q.pageSize]);
        for (const r of rows)
            r.isPlaceholder = !!r.isPlaceholder;
        return { range: rangeOf(q), rows, total: agg?.n ?? 0, page: q.page, pageSize: q.pageSize, money,
            totals: { dispensed: agg?.dispensed ?? 0, returned: agg?.returned ?? 0, items: agg?.items ?? 0, value: money ? r2(agg?.value ?? 0) : undefined } };
    });
    /** Per patient → item × dispense type sums (returns are their own type, not netted) — legacy patientsdispensereportform. */
    app.get("/patient-totals", async (req, reply) => {
        const q = parse(zFilters, req.query);
        const w = dispenseWhere(scopeOf(req, q), q);
        const grouped = `SELECT d.patient_id AS patientId, MAX(${PATIENT_NAME}) AS patientName, MAX(p.coverage) AS coverage, MAX(dep.name) AS department,
              d.item_id AS itemId, COALESCE(MAX(i.name), d.item_id) AS itemName, MAX(i.unit) AS unit,
              d.type, COALESCE(MAX(t.name), d.type) AS typeName, ROUND(SUM(d.qty), 3) AS qty, COUNT(*) AS lines
       FROM dispenses d
       LEFT JOIN patients p ON p.id = d.patient_id
       LEFT JOIN departments dep ON dep.id = p.department_id
       LEFT JOIN items i ON i.id = d.item_id
       LEFT JOIN dispense_types t ON t.code = d.type
       WHERE ${w.sql}
       GROUP BY IFNULL(d.patient_id, ''), d.item_id, d.type`;
        if (q.paged && q.format === "json")
            return { range: rangeOf(q), ...patientPage(grouped, w.params, "g.itemName, g.itemId, g.type", q.page, q.pageSize) };
        const rows = db().all(`${grouped} ORDER BY patientName, patientId, itemName, d.type`, w.params);
        if (q.format !== "json")
            return sendExport(reply, q.format, "patient-totals", rows, [
                { header: "Patient ID", value: (r) => r.patientId }, { header: "Patient name", value: (r) => r.patientName },
                { header: "Coverage", value: (r) => r.coverage }, { header: "Department", value: (r) => r.department },
                { header: "Item", value: (r) => r.itemName }, { header: "Unit", value: (r) => r.unit },
                { header: "Dispense type", value: (r) => r.typeName }, { header: "Quantity", value: (r) => r.qty },
            ]);
        return { range: rangeOf(q), rows, totals: { rows: rows.length, patients: new Set(rows.map((r) => r.patientId ?? "")).size } };
    });
    /** Per item totals over a range + daily trend (whole pharmacy, or one item with ?itemId=). */
    app.get("/consumption", async (req, reply) => {
        const q = parse(zFilters, req.query);
        const s = scopeOf(req, q);
        const money = moneyVisible(req);
        const w = dispenseWhere(s, { ...q, itemId: undefined });
        const items = db().all(`SELECT d.item_id AS itemId, COALESCE(MAX(i.name), d.item_id) AS itemName, MAX(i.unit) AS unit,
              ${money ? `SUM(${VALUE}) AS value, ROUND(SUM(CASE WHEN ${COST} IS NULL THEN (CASE WHEN d.type = 'return' THEN -d.qty ELSE d.qty END) ELSE 0 END), 3) AS unpricedQty,` : ""}
              ROUND(SUM(CASE WHEN d.type = 'return' THEN 0 ELSE d.qty END), 3) AS dispensed,
              ROUND(SUM(CASE WHEN d.type = 'return' THEN d.qty ELSE 0 END), 3) AS returned,
              ROUND(SUM(CASE WHEN d.type = 'return' THEN -d.qty ELSE d.qty END), 3) AS net,
              COUNT(DISTINCT d.patient_id) AS patients, COUNT(*) AS lines
       FROM dispenses d LEFT JOIN patients p ON p.id = d.patient_id LEFT JOIN items i ON i.id = d.item_id LEFT JOIN batches b ON b.id = d.batch_id
       WHERE ${w.sql}
       GROUP BY d.item_id ORDER BY net DESC, itemName`, w.params);
        const valueTotal = money ? r2(items.reduce((n, r) => n + (r.value ?? 0), 0)) : undefined;
        if (money)
            for (const r of items)
                r.value = r2(r.value ?? 0);
        if (q.format !== "json")
            return sendExport(reply, q.format, "item-consumption", items, [
                { header: "Item code", value: (r) => r.itemId }, { header: "Item", value: (r) => r.itemName }, { header: "Unit", value: (r) => r.unit },
                { header: "Dispensed", value: (r) => r.dispensed }, { header: "Returned", value: (r) => r.returned }, { header: "Net", value: (r) => r.net },
                { header: "Patients", value: (r) => r.patients }, { header: "Lines", value: (r) => r.lines },
                ...(money ? [{ header: "Value (EGP)", value: (r) => r.value }] : []),
            ]);
        const wd = dispenseWhere(s, q);
        const dailyRows = db().all(`SELECT substr(d.at, 1, 10) AS date, ROUND(SUM(CASE WHEN d.type = 'return' THEN -d.qty ELSE d.qty END), 3) AS net, COUNT(*) AS lines
       FROM dispenses d LEFT JOIN patients p ON p.id = d.patient_id WHERE ${wd.sql} GROUP BY 1 ORDER BY 1`, wd.params);
        // fill empty days so the trend reads as a time axis; a long range shows its latest DAILY_MAX days (not its oldest)
        const r = rangeOf(q);
        const byDate = new Map(dailyRows.map((x) => [x.date, x]));
        const daily = [];
        // (1.74) up to today: the days after it have had no dispensing yet, they are not days of none
        const today = toLocalDate(clockNow());
        const last = r.end.slice(0, 10) < today ? r.end.slice(0, 10) : today;
        const earliest = toLocalDate(addDays(parseLocal(last), -(DAILY_MAX - 1)));
        let d = parseLocal(r.start.slice(0, 10) > earliest ? r.start.slice(0, 10) : earliest);
        for (; toLocalDate(d) <= last; d = addDays(d, 1)) {
            const k = toLocalDate(d);
            daily.push({ date: k, net: byDate.get(k)?.net ?? 0, lines: byDate.get(k)?.lines ?? 0 });
        }
        return { range: r, items, daily, itemId: q.itemId ?? null, money,
            totals: { items: items.length, lines: items.reduce((n, x) => n + x.lines, 0), dispensed: round3(items.reduce((n, x) => n + x.dispensed, 0)),
                returned: round3(items.reduce((n, x) => n + x.returned, 0)), net: round3(items.reduce((n, x) => n + x.net, 0)),
                patients: db().get(`SELECT COUNT(DISTINCT d.patient_id) AS n FROM dispenses d LEFT JOIN patients p ON p.id = d.patient_id WHERE ${w.sql}`, w.params).n,
                value: valueTotal, unpricedQty: money ? round3(items.reduce((n, x) => n + (x.unpricedQty ?? 0), 0)) : undefined } };
    });
    /**
     * (1.74) Dispensing per department in the period (the patient's department now, as Analytics): movements, patients,
     * net quantity and value; walk-ins, carts and dispensing with no patient on their own rows.
     */
    app.get("/departments", async (req, reply) => {
        const q = parse(zFilters, req.query);
        const s = scopeOf(req, q);
        const money = moneyVisible(req);
        const w = dispenseWhere(s, q);
        const raw = db().all(`SELECT CASE WHEN d.type = 'cart' THEN 'cart' WHEN d.type = 'walkin' OR (p.id IS NULL AND d.patient_id IS NOT NULL) THEN 'walkin'
                   WHEN p.id IS NULL THEN 'none' ELSE 'dept' END AS kind,
              p.department_id AS departmentId, MAX(dep.name) AS name, MAX(l.name) AS pharmacy,
              COALESCE(SUM(d.type <> 'return'), 0) AS lines, COUNT(DISTINCT CASE WHEN d.type <> 'return' THEN d.patient_id END) AS patients,
              COUNT(DISTINCT d.item_id) AS items, ROUND(SUM(CASE WHEN d.type = 'return' THEN -d.qty ELSE d.qty END), 3) AS net
              ${money ? `, SUM(${VALUE}) AS value, SUM(${UNPRICED}) AS unpricedLines` : ""}
       FROM dispenses d LEFT JOIN patients p ON p.id = d.patient_id LEFT JOIN departments dep ON dep.id = p.department_id
       LEFT JOIN locations l ON l.id = dep.location_id LEFT JOIN items i ON i.id = d.item_id LEFT JOIN batches b ON b.id = d.batch_id
       WHERE ${w.sql} GROUP BY 1, 2 ORDER BY ${money ? "value DESC," : ""} lines DESC, name`, w.params);
        const exact = raw.reduce((n, r) => n + (r.value ?? 0), 0);
        const rows = raw.map((r) => ({ ...r, value: money ? r2(r.value ?? 0) : undefined,
            name: r.kind === "cart" ? "Carts and ward stock" : r.kind === "walkin" ? "Walk-ins" : r.kind === "none" ? "No patient" : r.name ?? "No department" }));
        const totals = { lines: rows.reduce((n, r) => n + r.lines, 0), net: round3(rows.reduce((n, r) => n + r.net, 0)),
            value: money ? r2(exact) : undefined,
            patients: db().get(`SELECT COUNT(DISTINCT CASE WHEN d.type <> 'return' THEN d.patient_id END) AS n FROM dispenses d LEFT JOIN patients p ON p.id = d.patient_id WHERE ${w.sql}`, w.params).n };
        if (q.format !== "json")
            return sendExport(reply, q.format, "departments", rows, [
                { header: "Department", value: (r) => r.name }, ...(s.all ? [{ header: "Pharmacy", value: (r) => r.pharmacy }] : []),
                { header: "Movements", value: (r) => r.lines }, { header: "Patients", value: (r) => r.patients }, { header: "Items", value: (r) => r.items },
                { header: "Net quantity", value: (r) => r.net }, ...(money ? [{ header: "Value (EGP)", value: (r) => r.value }] : []),
            ]);
        return { range: rangeOf(q), rows, totals, money };
    });
    /** Active medications of the pharmacy by patient or by item, with daily and today's quantities. */
    app.get("/active-meds", async (req, reply) => {
        const q = parse(z.object({
            by: z.enum(["patient", "item"]).default("patient"),
            orderTypes: zList,
            date: zDate.optional(),
            locationId: z.coerce.number().int().positive().optional(),
            scope: z.enum(["location", "all"]).optional(),
            departmentId: z.coerce.number().int().positive().optional(),
            format: z.enum(["json", "csv", "xlsx"]).default("json"),
        }), req.query);
        const sc = scopeOf(req, q);
        const types = q.orderTypes;
        const l = locSql(sc, "d.location_id");
        const orders = db().all(`${ORDER_SELECT} WHERE o.status = 'active' AND p.active = 1 AND ${sc.all ? "d.location_id IS NOT NULL" : l.sql}
       ${q.departmentId ? "AND p.department_id = ?" : ""}
       ${types.length ? `AND o.order_type IN (${types.map(() => "?").join(",")})` : ""}
       ORDER BY p.name, p.id, CASE WHEN o.order_type = 'regular' THEN 0 ELSE 1 END, o.display_order, o.id`, [...l.params, ...(q.departmentId ? [q.departmentId] : []), ...types]);
        const now = clockNow();
        const ds = db().get("SELECT value FROM settings WHERE key='schedule.day_start'")?.value || "06:00";
        const w = q.date ? medicalDayOf(q.date, ds) : medicalDay(now, ds);
        const rows = orders
            // drop orders whose course ended before this day (incl. Once / kit orders whose single dose is past)
            .map((o) => ({ o, plan: planForWindow(o, w) }))
            .filter(({ plan }) => plan.skip !== "ended")
            .map(({ o, plan }) => {
            const e = endOf(o);
            return {
                orderId: o.id, patientId: o.patient_id, patientName: o.patient_name, department: o.department ?? null, bed: o.patient_bed ?? null, locationId: o.patient_location_id,
                itemId: o.item_id, itemName: o.item_name, unit: o.unit ?? null, dose: o.dose ?? null, route: o.route ?? null,
                orderType: o.order_type, frequencyHours: o.frequency_hours ?? null, qtyPerDose: o.qty_per_dose,
                // (1.75) an as-needed order has no daily amount: it was counted as one dose a day
                dailyQty: o.order_type === "prn" ? null : averagePerDay(o.qty_per_dose, o.order_type === "once" ? null : o.frequency_hours) ?? 0, todayQty: plan.skip ? 0 : plan.qty,
                startDate: o.start_date, firstDoseTime: o.first_dose_time, endAt: e ? toLocalIso(e).slice(0, 16) : null,
                notStarted: plan.skip === "not_started",
            };
        });
        if (q.by === "item") {
            const m = new Map();
            for (const r of rows) {
                let it = m.get(r.itemId);
                if (!it) {
                    it = { itemId: r.itemId, itemName: r.itemName, unit: r.unit, patients: new Set(), locs: new Set(), orders: 0, dailyQty: 0, todayQty: 0 };
                    m.set(r.itemId, it);
                }
                it.patients.add(r.patientId);
                it.locs.add(r.locationId);
                it.orders++;
                it.dailyQty = round3(it.dailyQty + (r.dailyQty ?? 0));
                it.todayQty = round3(it.todayQty + r.todayQty);
            }
            const items = [...m.values()].map(({ locs, ...it }) => {
                // (1.74) all pharmacies: the stock of the pharmacies whose patients have the orders, added up
                const at = sc.all ? [...locs] : [sc.loc];
                const s = at.map((loc) => stockSummary(db(), it.itemId, loc)).reduce((a, b) => ({ usable: a.usable + b.usable, placeholder: a.placeholder + b.placeholder }), { usable: 0, placeholder: 0 });
                const avail = round3(at.reduce((n, loc) => n + available(db(), it.itemId, loc), 0)); // what FEFO can dispense (real + TEMP placeholder, not expired)
                return {
                    ...it, patients: it.patients.size, available: avail, usable: round3(s.usable), placeholder: round3(s.placeholder),
                    short: round3(Math.max(0, it.todayQty - avail)), realShort: round3(Math.max(0, it.todayQty - s.usable)),
                };
            }).sort((a, b) => a.itemName.localeCompare(b.itemName));
            if (q.format !== "json")
                return sendExport(reply, q.format, "active-meds-by-item", items, [
                    { header: "Item code", value: (r) => r.itemId }, { header: "Item", value: (r) => r.itemName }, { header: "Unit", value: (r) => r.unit },
                    { header: "Patients", value: (r) => r.patients }, { header: "Orders", value: (r) => r.orders },
                    { header: "Daily qty", value: (r) => r.dailyQty }, { header: "Medical day qty", value: (r) => r.todayQty },
                    { header: "Usable on hand", value: (r) => r.usable }, { header: "Temporary stock", value: (r) => r.placeholder },
                ]);
            return { by: "item", day: w.label, items, totals: { items: items.length, orders: rows.length } };
        }
        const cols = [
            { header: "Patient ID", value: (r) => r.patientId }, { header: "Patient name", value: (r) => r.patientName },
            { header: "Department", value: (r) => r.department }, { header: "Bed / room", value: (r) => r.bed },
            { header: "Item", value: (r) => r.itemName }, { header: "Dose", value: (r) => r.dose },
            { header: "Route", value: (r) => r.route }, { header: "Every (hours)", value: (r) => r.frequencyHours },
            { header: "Qty per dose", value: (r) => r.qtyPerDose }, { header: "Daily qty", value: (r) => r.dailyQty },
            { header: "Medical day qty", value: (r) => r.todayQty }, { header: "Unit", value: (r) => r.unit },
            { header: "Order type", value: (r) => r.orderType }, { header: "Start", value: (r) => r.startDate }, { header: "End", value: (r) => r.endAt },
        ];
        if (q.format !== "json")
            return sendExport(reply, q.format, "active-meds-by-patient", rows, cols);
        return { by: "patient", day: w.label, rows, totals: { orders: rows.length, patients: new Set(rows.map((r) => r.patientId)).size } };
    });
}
