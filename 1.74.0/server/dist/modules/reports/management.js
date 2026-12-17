import { z } from "zod";
import { db } from "../../db/index.js";
import { HttpError, parse, zDate } from "../../lib/http.js";
import { addDays, now as clockNow, parseLocal, toLocalDate } from "../../lib/time.js";
import { round3 } from "../../core/schedule.js";
import { featureOn } from "../../core/feature-gate.js";
import { COST, averageStockValue, expiredOnShelf, locSql, moneyVisible, NO_REASON, r2, reportScope, stockOutsOf, wasteOf } from "../../core/finance.js";
import { WRITE_OFF_LABELS } from "../stock/service.js";
import { abcOf, thresholds } from "../analytics/routes.js";
import { sendExport } from "./csv.js";
const zScope = {
    locationId: z.coerce.number().int().positive().optional(),
    scope: z.enum(["location", "all"]).optional(),
    format: z.enum(["json", "csv", "xlsx"]).default("json"),
};
const zPeriod = z.object({ from: zDate.optional(), to: zDate.optional(), ...zScope });
/** from..to (dates), default the last 30 days; never after today. */
function periodOf(q) {
    const today = toLocalDate(clockNow());
    const to = q.to && q.to < today ? q.to : today;
    const from = q.from ?? toLocalDate(addDays(parseLocal(to), -29));
    if (from > to)
        throw new HttpError(400, "The period ends before it starts");
    if ((parseLocal(to).getTime() - parseLocal(from).getTime()) / 86_400_000 > 3 * 366)
        throw new HttpError(400, "A period can be at most three years");
    return { from, to };
}
/** The intervention kinds as the Interventions screen names them (web/src/pages/records/shared.tsx). */
const KIND_LABEL = { dose: "Dose", interaction: "Interaction", allergy: "Allergy", duplicate: "Duplicate therapy", renal: "Renal / hepatic adjustment",
    route: "Route or form", iv_compatibility: "IV compatibility", indication: "No indication / not needed", monitoring: "Monitoring (levels, labs)", other: "Other" };
export const REASON_LABEL = (r) => (r === NO_REASON ? "No reason given" : WRITE_OFF_LABELS[r] ?? r);
const pharmacyName = (s) => (s.all ? "All pharmacies" : db().get("SELECT name FROM locations WHERE id = ?", [s.loc])?.name ?? "");
const EXTRA = [];
export function addMonthEndSection(s) {
    const i = EXTRA.findIndex((x) => x.key === s.key);
    if (i >= 0)
        EXTRA[i] = s;
    else
        EXTRA.push(s);
}
const zMonth = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Choose a month (YYYY-MM)");
const lastDay = (month) => `${month}-${String(new Date(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0).getDate()).padStart(2, "0")}`;
const prevMonth = (month) => toLocalDate(addDays(parseLocal(`${month}-01`), -1)).slice(0, 7);
/** The dispensing of from..to: lines, patients, items, net quantity and (money) value, per item too. */
function dispensingOf(s, from, to) {
    const l = locSql(s, "d.location_id");
    const P = [...l.params, `${from}T00:00:00`, `${to}T23:59:59`];
    const k = db().get(`SELECT COALESCE(SUM(d.type <> 'return'), 0) AS lines, COUNT(DISTINCT CASE WHEN d.type <> 'return' THEN d.patient_id END) AS patients,
            COUNT(DISTINCT CASE WHEN d.type <> 'return' THEN d.item_id END) AS items, COALESCE(SUM(d.type = 'return'), 0) AS returnLines,
            SUM(CASE WHEN d.type = 'return' THEN -d.qty ELSE d.qty END) AS net,
            SUM((CASE WHEN d.type = 'return' THEN -d.qty ELSE d.qty END) * ${COST}) AS value,
            SUM(CASE WHEN ${COST} IS NULL THEN (CASE WHEN d.type = 'return' THEN -d.qty ELSE d.qty END) ELSE 0 END) AS unpriced
     FROM dispenses d LEFT JOIN batches b ON b.id = d.batch_id LEFT JOIN items i ON i.id = d.item_id
     WHERE ${l.sql} AND d.at >= ? AND d.at <= ?`, P);
    const items = db().all(`SELECT d.item_id AS itemId, COALESCE(MAX(i.name), d.item_id) AS name, MAX(i.unit) AS unit, SUM(CASE WHEN d.type = 'return' THEN -d.qty ELSE d.qty END) AS net,
            SUM((CASE WHEN d.type = 'return' THEN -d.qty ELSE d.qty END) * ${COST}) AS value, COALESCE(SUM(d.type <> 'return'), 0) AS lines
     FROM dispenses d LEFT JOIN batches b ON b.id = d.batch_id LEFT JOIN items i ON i.id = d.item_id
     WHERE ${l.sql} AND d.at >= ? AND d.at <= ? GROUP BY d.item_id`, P)
        .map((r) => ({ ...r, net: round3(r.net), value: r.value == null ? null : r2(r.value) }));
    return { lines: k.lines, patients: k.patients, items: k.items, returnLines: k.returnLines, net: round3(k.net ?? 0), value: r2(k.value ?? 0), unpricedQty: round3(k.unpriced ?? 0), perItem: items };
}
/** The month-end pack's figures (also the numbers test's). */
export function monthEndOf(req, s, month) {
    const money = moneyVisible(req);
    const today = toLocalDate(clockNow());
    const from = `${month}-01`;
    if (from > today)
        throw new HttpError(400, "The month has not started yet");
    const end = lastDay(month);
    const to = end < today ? end : today;
    const partial = end >= today;
    const pm = prevMonth(month);
    const cur = dispensingOf(s, from, to);
    const prev = dispensingOf(s, `${pm}-01`, lastDay(pm));
    const days = Math.round((parseLocal(to).getTime() - parseLocal(from).getTime()) / 86_400_000) + 1;
    const avg = averageStockValue(s, from, to);
    // inventory turns: what was used ÷ the average stock held, in the month and at that rate over a year
    const turns = money
        ? (avg.value > 0 ? cur.value / avg.value : null)
        : (avg.qty > 0 ? cur.net / avg.qty : null);
    const th = thresholds();
    const basis = cur.perItem.map((r) => (money ? r.value ?? 0 : r.net));
    const abc = abcOf(basis, th.abcA, th.abcB);
    const top10 = [...cur.perItem].filter((r) => (money ? (r.value ?? 0) : r.net) > 0.0005)
        .sort((a, b) => (money ? (b.value ?? 0) - (a.value ?? 0) : b.net - a.net) || b.net - a.net || a.name.localeCompare(b.name)).slice(0, 10);
    const totalBasis = basis.filter((n) => n > 0.0005).reduce((n, v) => n + v, 0);
    const waste = wasteOf(s, from, to, 5);
    const expired = expiredOnShelf(s, `${to}T23:59:59`);
    const outs = stockOutsOf(s, from, to);
    const loc = (col) => locSql(s, col);
    const inMonth = (col) => `${col} >= '${from}' AND ${col} < date('${to}', '+1 day')`;
    const interventions = featureOn("interventions") ? (() => {
        const l = loc("v.location_id");
        const r = db().get(`SELECT COUNT(*) total, SUM(v.outcome IN ('accepted','modified')) accepted, SUM(v.outcome <> 'pending') decided, SUM(v.significance = 'major') major
       FROM interventions v WHERE ${l.sql} AND ${inMonth("v.at")}`, l.params);
        const kinds = db().all(`SELECT v.kind, COUNT(*) n, SUM(v.outcome IN ('accepted','modified')) accepted FROM interventions v WHERE ${l.sql} AND ${inMonth("v.at")} GROUP BY v.kind ORDER BY n DESC, v.kind`, l.params);
        return { total: r.total, accepted: r.accepted ?? 0, decided: r.decided ?? 0, pending: r.total - (r.decided ?? 0), major: r.major ?? 0,
            acceptance: r.decided ? Math.round(((r.accepted ?? 0) / r.decided) * 10000) / 10000 : null,
            per100Lines: cur.lines ? Math.round((r.total / cur.lines) * 100 * 100) / 100 : null, kinds };
    })() : null;
    const controlled = featureOn("controlled") ? (() => {
        const lc = loc("c.location_id"), lb = loc("b.location_id");
        const rows = db().all(`SELECT i.id AS itemId, COALESCE(i.selection_name, i.name) AS name, i.controlled,
              (SELECT COUNT(*) FROM cd_checks c WHERE c.item_id = i.id AND ${lc.sql} AND ${inMonth("c.at")}) AS checks,
              (SELECT SUM(ABS(c.counted - c.expected) > 0.0005) FROM cd_checks c WHERE c.item_id = i.id AND ${lc.sql} AND ${inMonth("c.at")}) AS discrepancies,
              (SELECT MAX(c.at) FROM cd_checks c WHERE c.item_id = i.id AND ${lc.sql} AND c.at < date('${to}', '+1 day')) AS lastCheck,
              (SELECT SUM(m.qty_delta) FROM stock_movements m JOIN batches b ON b.id = m.batch_id
                WHERE b.item_id = i.id AND ${lb.sql} AND b.is_placeholder = 0 AND m.at <= '${to}T23:59:59') AS onHand
       FROM items i WHERE i.controlled IS NOT NULL ORDER BY i.controlled, name`, [...lc.params, ...lc.params, ...lc.params, ...lb.params])
            .map((r) => ({ ...r, discrepancies: r.discrepancies ?? 0, onHand: round3(r.onHand ?? 0) }))
            .filter((r) => r.onHand > 0.0005 || r.checks > 0);
        return { items: rows.length, checked: rows.filter((r) => r.checks > 0).length, checks: rows.reduce((n, r) => n + r.checks, 0),
            discrepancies: rows.reduce((n, r) => n + r.discrepancies, 0), notChecked: rows.filter((r) => r.checks === 0).length, rows };
    })() : null;
    const fridges = featureOn("fridges") ? (() => {
        const l = loc("f.location_id");
        const rows = db().all(`SELECT f.name, lo.name AS pharmacy, f.readings_per_day AS perDay, f.created_at AS createdAt,
              (SELECT COUNT(*) FROM fridge_readings r WHERE r.fridge_id = f.id AND ${inMonth("r.at")}) AS readings,
              (SELECT COUNT(*) FROM fridge_readings r WHERE r.fridge_id = f.id AND r.out_of_range = 1 AND ${inMonth("r.at")}) AS out,
              (SELECT MIN(temp_c) FROM fridge_readings r WHERE r.fridge_id = f.id AND ${inMonth("r.at")}) AS lowest,
              (SELECT MAX(temp_c) FROM fridge_readings r WHERE r.fridge_id = f.id AND ${inMonth("r.at")}) AS highest
       FROM fridges f JOIN locations lo ON lo.id = f.location_id
       WHERE ${l.sql} AND (f.active = 1 OR EXISTS (SELECT 1 FROM fridge_readings r WHERE r.fridge_id = f.id AND ${inMonth("r.at")}))
       ORDER BY lo.name, f.name`, l.params)
            .map(({ createdAt, ...f }) => {
            // the readings due: from the month's start (or when the fridge was added) to its end (or now), as the accreditation pack
            const start = Math.max(parseLocal(from).getTime(), parseLocal(String(createdAt).slice(0, 19)).getTime());
            const stop = Math.min(addDays(parseLocal(to), 1).getTime(), clockNow().getTime());
            const dst = (new Date(start).getTimezoneOffset() - new Date(stop).getTimezoneOffset()) * 60_000;
            const due = Math.max(0, Math.floor(((stop - start + dst) / 86_400_000) * f.perDay + 1e-9));
            return { ...f, due, compliance: due ? Math.min(1, Math.round((f.readings / due) * 10000) / 10000) : null };
        });
        return { fridges: rows.length, readings: rows.reduce((n, f) => n + f.readings, 0), excursions: rows.reduce((n, f) => n + f.out, 0), rows };
    })() : null;
    return {
        month, from, to, partial, days, money, pharmacy: pharmacyName(s), scope: s.all ? "all" : "location",
        dispensing: { ...cur, perItem: undefined, prev: { lines: prev.lines, patients: prev.patients, net: prev.net, value: prev.value } },
        stock: { opening: avg.opening, closing: avg.closing, average: { value: avg.value, qty: avg.qty },
            turns: turns == null ? null : Math.round(turns * 100) / 100, turnsPerYear: turns == null ? null : Math.round(turns * (365 / days) * 10) / 10,
            basis: money ? "value" : "quantity" },
        abc: { basis: money ? "value" : "quantity", a: abc.a, b: abc.b, c: abc.c, totalItems: abc.totalItems },
        top10: top10.map((r) => ({ itemId: r.itemId, name: r.name, unit: r.unit, net: r.net, value: money ? r.value : undefined, lines: r.lines,
            share: totalBasis ? Math.round(((money ? r.value ?? 0 : r.net) / totalBasis) * 10000) / 10000 : 0 })),
        waste: { qty: waste.totals.qty, value: money ? waste.totals.value : undefined, lines: waste.totals.lines,
            byReason: waste.byReason.map((r) => ({ ...r, label: REASON_LABEL(r.reason), value: money ? r.value : undefined })),
            pctOfStock: money ? waste.pctOfStock : undefined, items: waste.items.map((r) => ({ ...r, value: money ? r.value : undefined })) },
        expired: { batches: expired.batches, qty: expired.qty, value: money ? expired.value : undefined },
        stockOuts: { count: outs.count, ongoingAtStart: outs.ongoingAtStart, openNow: outs.openNow, totalDays: outs.totalDays, rate: outs.rate,
            itemsFollowed: outs.itemsFollowed, itemsOut: outs.itemsOut, items: outs.items.slice(0, 10) },
        interventions, controlled, fridges,
    };
}
/** The figures as the printed sections, in order; a feature that is off leaves its section out. */
export function packSections(m, ctx) {
    const money = m.money;
    const out = [];
    const d = m.dispensing;
    out.push({ key: "dispensing", title: "Dispensing", tables: [], kpis: [
            { label: "Dispensing movements", value: d.lines, kind: "int", prev: d.prev.lines },
            { label: "Patients", value: d.patients, kind: "int", prev: d.prev.patients },
            { label: "Items", value: d.items, kind: "int" },
            ...(money ? [{ label: "Value dispensed (net of returns)", value: d.value, kind: "money", prev: d.prev.value },
                ...(d.unpricedQty > 0 ? [{ label: "Units with no price", value: d.unpricedQty, kind: "qty" }] : [])]
                : [{ label: "Net quantity", value: d.net, kind: "qty", prev: d.prev.net }]),
        ] });
    const st = m.stock;
    out.push({ key: "turns", title: "Inventory turns", tables: [], note: money
            ? "Value dispensed ÷ the average stock value (at the opening and at the month's end)."
            : "Quantity dispensed ÷ the average quantity in stock (at the opening and at the month's end): with prices, by value.",
        kpis: [
            ...(money ? [{ label: "Stock value at the opening", value: st.opening.value, kind: "money" }, { label: "Stock value at the month's end", value: st.closing.value, kind: "money" },
                { label: "Average stock value", value: st.average.value, kind: "money" }]
                : [{ label: "Average units in stock", value: st.average.qty, kind: "qty" }]),
            { label: "Turns in the month", value: st.turns, kind: "ratio" },
            { label: "Turns a year at this rate", value: st.turnsPerYear, kind: "ratio" },
        ] });
    out.push({ key: "abc", title: money ? "ABC analysis by value" : "ABC analysis by quantity", kpis: [], tables: [{
                cols: [{ header: "Class", kind: "label" }, { header: "Items", kind: "int" }, { header: money ? "Share of value" : "Share of quantity", kind: "pct" }],
                rows: ["a", "b", "c"].map((k) => [k.toUpperCase(), m.abc[k].items, m.abc[k].share]),
                total: ["Total", m.abc.totalItems, m.abc.totalItems ? 1 : 0],
            }] });
    out.push({ key: "top10", title: money ? "Top 10 items by value" : "Top 10 items by quantity", kpis: [], tables: [{
                cols: [{ header: "Item", kind: "text" }, { header: "Net quantity", kind: "qty" }, { header: "Unit", kind: "text" },
                    ...(money ? [{ header: "Value (EGP)", kind: "money" }] : []), { header: "Share", kind: "pct" }],
                rows: m.top10.map((r) => [r.name, r.net, r.unit, ...(money ? [r.value ?? null] : []), r.share]),
                total: ["Total of the 10", round3(m.top10.reduce((n, r) => n + r.net, 0)), null, ...(money ? [r2(m.top10.reduce((n, r) => n + (r.value ?? 0), 0))] : []),
                    Math.round(m.top10.reduce((n, r) => n + r.share, 0) * 10000) / 10000],
            }] });
    const w = m.waste;
    out.push({ key: "waste", title: "Waste and expiry", kpis: [
            ...(money ? [{ label: "Written off", value: w.value ?? 0, kind: "money" }, { label: "Waste as a share of the average stock value", value: w.pctOfStock ?? null, kind: "pct" }] : []),
            { label: "Units written off", value: w.qty, kind: "qty" },
            ...(money ? [{ label: "Expired stock still on the shelf", value: m.expired.value ?? 0, kind: "money" }] : []),
            { label: "Expired batches still on the shelf", value: m.expired.batches, kind: "int" },
        ], tables: w.byReason.length ? [{
                cols: [{ header: "Reason", kind: "label" }, { header: "Write-offs", kind: "int" }, { header: "Units", kind: "qty" }, ...(money ? [{ header: "Value (EGP)", kind: "money" }] : [])],
                rows: w.byReason.map((r) => [r.label, r.lines, r.qty, ...(money ? [r.value ?? null] : [])]),
                total: ["Total", w.lines, w.qty, ...(money ? [w.value ?? 0] : [])],
            }] : [] });
    const so = m.stockOuts;
    out.push({ key: "stockOuts", title: "Stock-outs", note: "An item is out when a pharmacy has none of it in date on record (temporary stock does not count).", kpis: [
            { label: "Stock-outs that began in the month", value: so.count, kind: "int" },
            { label: "Days out, all items", value: so.totalDays, kind: "days" },
            { label: "Stock-out rate", value: so.rate, kind: "pct", note: "Item-days out ÷ item-days stocked" },
            { label: "Still out at the month's end", value: so.openNow, kind: "int" },
        ], tables: so.items.length ? [{
                title: "Items most often out", cols: [{ header: "Item", kind: "text" }, { header: "Times out", kind: "int" }, { header: "Days out", kind: "days" }],
                rows: so.items.map((r) => [r.name, r.count, r.days]),
            }] : [] });
    if (m.interventions) {
        const v = m.interventions;
        out.push({ key: "interventions", title: "Pharmacist interventions", kpis: [
                { label: "Interventions", value: v.total, kind: "int" },
                { label: "Accepted or modified", value: v.accepted, kind: "int" },
                { label: "Acceptance rate", value: v.acceptance, kind: "pct", note: "Of those the prescriber answered" },
                { label: "Per 100 dispensing movements", value: v.per100Lines, kind: "ratio" },
                { label: "Major", value: v.major, kind: "int" },
                { label: "Waiting for an answer", value: v.pending, kind: "int" },
            ], tables: v.kinds.length ? [{ cols: [{ header: "Kind", kind: "label" }, { header: "Interventions", kind: "int" }, { header: "Accepted", kind: "int" }],
                    rows: v.kinds.map((k) => [KIND_LABEL[k.kind] ?? k.kind, k.n, k.accepted ?? 0]), total: ["Total", v.total, v.accepted] }] : [] });
    }
    if (m.controlled) {
        const c = m.controlled;
        out.push({ key: "controlled", title: "Controlled medicines register", kpis: [
                { label: "Controlled items in stock", value: c.items, kind: "int" },
                { label: "Witnessed counts", value: c.checks, kind: "int" },
                { label: "Counts with a difference", value: c.discrepancies, kind: "int" },
                { label: "Items not counted in the month", value: c.notChecked, kind: "int" },
            ], tables: c.rows.length ? [{ cols: [{ header: "Item", kind: "text" }, { header: "On hand at the month's end", kind: "qty" }, { header: "Counts", kind: "int" },
                        { header: "Differences", kind: "int" }, { header: "Last count", kind: "date" }],
                    rows: c.rows.map((r) => [r.name, r.onHand, r.checks, r.discrepancies, r.lastCheck ? r.lastCheck.slice(0, 10) : null]) }] : [] });
    }
    if (m.fridges) {
        const f = m.fridges;
        out.push({ key: "fridges", title: "Fridge temperatures", kpis: [
                { label: "Fridges", value: f.fridges, kind: "int" }, { label: "Readings", value: f.readings, kind: "int" },
                { label: "Readings out of range", value: f.excursions, kind: "int" },
            ], tables: f.rows.length ? [{ cols: [{ header: "Fridge", kind: "text" }, ...(ctx.scope.all ? [{ header: "Pharmacy", kind: "text" }] : []),
                        { header: "Readings", kind: "int" }, { header: "Due", kind: "int" }, { header: "Taken", kind: "pct" }, { header: "Out of range", kind: "int" },
                        { header: "Lowest °C", kind: "qty" }, { header: "Highest °C", kind: "qty" }],
                    rows: f.rows.map((r) => [r.name, ...(ctx.scope.all ? [r.pharmacy] : []), r.readings, r.due, r.compliance, r.out, r.lowest, r.highest]) }] : [] });
    }
    // the sections other features add (reconciliation, antimicrobials), each after the section it names, else at the end
    for (const x of EXTRA) {
        if (!featureOn(x.feature))
            continue;
        const sec = x.build(ctx);
        if (!sec)
            continue;
        const at = x.after ? out.findIndex((s) => s.key === x.after) : -1;
        if (at >= 0)
            out.splice(at + 1, 0, sec);
        else
            out.push(sec);
    }
    return out;
}
export default async function management(app) {
    /** Write-offs from..to: by month and reason, the top items, waste as a share of the average stock value. */
    app.get("/waste", async (req, reply) => {
        const q = parse(zPeriod.extend({ top: z.coerce.number().int().min(1).max(500).default(20) }), req.query);
        const s = reportScope(req, q);
        const money = moneyVisible(req);
        const { from, to } = periodOf(q);
        const w = wasteOf(s, from, to, q.format === "json" ? q.top : 500);
        const hide = (r) => (money ? r : { ...r, value: undefined });
        const out = {
            from, to, money, pharmacy: pharmacyName(s),
            totals: hide(w.totals), found: hide(w.found), expiredOnShelf: hide(w.expiredOnShelf),
            byReason: w.byReason.map((r) => ({ ...hide(r), label: REASON_LABEL(r.reason) })),
            byMonth: w.byMonth.map(hide), rows: w.rows.map((r) => ({ ...hide(r), label: REASON_LABEL(r.reason) })),
            items: w.items.map((r) => ({ ...hide(r), reasons: r.reasons.map(REASON_LABEL) })),
            averageStockValue: money ? w.averageStockValue : undefined, pctOfStock: money ? w.pctOfStock : undefined,
        };
        if (q.format !== "json")
            return sendExport(reply, q.format, "waste", out.items, [
                { header: "Item code", value: (r) => r.itemId }, { header: "Item", value: (r) => r.name }, { header: "Unit", value: (r) => r.unit },
                { header: "Write-offs", value: (r) => r.lines }, { header: "Quantity", value: (r) => r.qty }, { header: "Reasons", value: (r) => r.reasons.join(", ") },
                ...(money ? [{ header: "Value (EGP)", value: (r) => r.value }] : []),
            ]);
        return out;
    });
    /** Stock-outs from..to: each one, the items most often out, the totals and the rate. */
    app.get("/stock-outs", async (req, reply) => {
        const q = parse(zPeriod, req.query);
        const s = reportScope(req, q);
        const { from, to } = periodOf(q);
        const r = stockOutsOf(s, from, to);
        if (q.format !== "json")
            return sendExport(reply, q.format, "stock-outs", r.events, [
                { header: "Item code", value: (e) => e.itemId }, { header: "Item", value: (e) => e.itemName }, { header: "Pharmacy", value: (e) => e.location },
                { header: "Out from", value: (e) => e.start.replace("T", " ").slice(0, 16) }, { header: "Back on", value: (e) => (e.end ? e.end.replace("T", " ").slice(0, 16) : "") },
                { header: "Days out in the period", value: (e) => e.days },
            ]);
        return { ...r, pharmacy: pharmacyName(s), events: r.events.slice(-1000).reverse(), eventsTotal: r.events.length };
    });
    /** One month for the director: dispensing, turns, ABC, top 10, waste, stock-outs and the records, as sections. */
    app.get("/month-end", async (req) => {
        const q = parse(z.object({ month: zMonth.optional(), ...zScope }), req.query);
        const s = reportScope(req, q);
        const month = q.month ?? toLocalDate(addDays(parseLocal(`${toLocalDate(clockNow()).slice(0, 7)}-01`), -1)).slice(0, 7);
        const m = monthEndOf(req, s, month);
        return { ...m, sections: packSections(m, { scope: s, from: m.from, to: m.to, money: m.money, partial: m.partial }) };
    });
}
