import { db } from "../db/index.js";
import { can, HttpError } from "../lib/http.js";
import { addDays, now as clockNow, parseLocal, toLocalDate, toLocalIso } from "../lib/time.js";
import { featureOn } from "./feature-gate.js";
import { round3 } from "./schedule.js";
/** The cost of one unit of batch `b` of item `i` (SQL; NULL when the hospital records no price for it). */
export const COST = "COALESCE(b.unit_cost, i.unit_price)";
/** May this request see values in EGP: the role sees prices, and the prices feature is on. */
export const moneyVisible = (req) => can(req.ctx, "stock.purchase") && featureOn("prices");
/** EGP to the piastre (once, at the end: rounding each row first made totals a piastre off, 1.74). */
// (1.78) half a piastre goes up at any size (1234.565 made 1,234.56: Number.EPSILON is lost beside a large number), and a
// credit rounds as the same amount owed does
export const r2 = (n) => { const v = Math.round(Number((Math.abs(n) * 100).toPrecision(15))) / 100; return n < 0 && v ? -v : v; };
/**
 * The pharmacies a report is about: "Work in any pharmacy" may choose any one (?locationId=) or every one (?scope=all);
 * everyone else gets the pharmacy their session works as, whatever they ask (Analytics' rule).
 */
export function reportScope(req, q) {
    if (!can(req.ctx, "pharmacies.all"))
        return { all: false, loc: req.ctx.locationId };
    if (q.scope === "all")
        return { all: true, loc: null };
    if (q.locationId != null && !db().get("SELECT 1 FROM locations WHERE id = ?", [q.locationId]))
        throw new HttpError(400, "No such pharmacy");
    return { all: false, loc: q.locationId ?? req.ctx.locationId };
}
/** `col = loc` or nothing (every pharmacy), with its parameters. */
export function locSql(s, col) {
    return s.all ? { sql: "1=1", params: [] } : { sql: `${col} = ?`, params: [s.loc] };
}
const DAY_MS = 86_400_000;
const dayAfter = (date) => toLocalDate(addDays(parseLocal(date), 1));
/**
 * The real stock that was usable at the end of `ts` (local 'YYYY-MM-DDTHH:MM:SS'), from the ledger: every real batch's
 * movements up to then, less the batches already past their expiry date on that day. Its value at each batch's cost.
 * (A batch on hold is counted: the ledger keeps no history of holds. Stock → Value, which is "now", leaves held batches
 * out; with none held the two agree.)
 */
export function stockValueAt(s, ts) {
    const l = locSql(s, "b.location_id");
    const r = db().get(`SELECT SUM(x.q) AS qty, SUM(x.q * x.c) AS value, SUM(CASE WHEN x.c IS NULL THEN x.q ELSE 0 END) AS unpriced, COUNT(DISTINCT x.item) AS items
     FROM (SELECT b.id, b.item_id AS item, SUM(m.qty_delta) AS q, ${COST} AS c
           FROM stock_movements m JOIN batches b ON b.id = m.batch_id JOIN items i ON i.id = b.item_id
           WHERE ${l.sql} AND b.is_placeholder = 0 AND m.at <= ? AND (b.expiry_date IS NULL OR b.expiry_date >= ?)
           GROUP BY b.id) x
     WHERE x.q > 0.0005`, [...l.params, ts, ts.slice(0, 10)]);
    return { qty: round3(r.qty ?? 0), value: r2(r.value ?? 0), unpricedQty: round3(r.unpriced ?? 0), items: r.items };
}
/** The ends of each calendar month in from..to, and the day before `from` (the opening): the points an average is taken over. */
export function valuePoints(from, to) {
    const pts = [`${toLocalDate(addDays(parseLocal(from), -1))}T23:59:59`];
    for (let d = parseLocal(from); toLocalDate(d) <= to; d = addDays(d, 1)) {
        const k = toLocalDate(d), next = dayAfter(k);
        if (next.slice(0, 7) !== k.slice(0, 7) || k === to)
            pts.push(`${k}T23:59:59`);
    }
    return [...new Set(pts)];
}
/** The average of the stock value at the opening and at each month's end of the period (the inventory turns' base). */
export function averageStockValue(s, from, to) {
    const end = cutAtNow(`${to}T23:59:59`);
    const pts = valuePoints(from, to).map((ts) => (ts > end ? end : ts));
    const vals = pts.map((ts) => stockValueAt(s, ts));
    const avg = (k) => vals.reduce((n, v) => n + v[k], 0) / Math.max(1, vals.length);
    return { opening: vals[0], closing: vals[vals.length - 1], value: r2(avg("value")), qty: round3(avg("qty")), points: vals.length };
}
/** A period's end, no later than now (the days ahead have no movements yet). */
const cutAtNow = (ts) => { const n = toLocalIso(clockNow()); return ts > n ? n : ts; };
// ---------------------------------------------------------------------------------------------------------- waste
export const NO_REASON = "none";
/**
 * Stock written off from..to (dates, inclusive): every movement that took real stock away by hand (an adjustment or a
 * count that found less), by month and reason, with its value; the items that lost most; what expired stock is still
 * on the shelf; and the waste as a share of the average stock value. Adjustments before 1.74 have no reason (NO_REASON).
 * Found stock (a count that found more) is reported beside it, not netted: what was lost was lost.
 */
export function wasteOf(s, from, to, topN = 10) {
    const l = locSql(s, "b.location_id");
    const W = `${l.sql} AND m.kind = 'adjust' AND b.is_placeholder = 0 AND m.at >= ? AND m.at <= ?`;
    const P = [...l.params, `${from}T00:00:00`, `${to}T23:59:59`];
    const raw = db().all(`SELECT substr(m.at, 1, 7) AS month, COALESCE(m.reason, '${NO_REASON}') AS reason, SUM(-m.qty_delta) AS qty, SUM(-m.qty_delta * ${COST}) AS value,
            SUM(CASE WHEN ${COST} IS NULL THEN -m.qty_delta ELSE 0 END) AS unpriced, COUNT(*) AS lines
     FROM stock_movements m JOIN batches b ON b.id = m.batch_id JOIN items i ON i.id = b.item_id
     WHERE ${W} AND m.qty_delta < 0 GROUP BY 1, 2 ORDER BY 1, 2`, P);
    const rows = raw.map((r) => ({ month: r.month, reason: r.reason, qty: round3(r.qty), value: r2(r.value ?? 0), unpricedQty: round3(r.unpriced), lines: r.lines }));
    const exact = raw.reduce((n, r) => n + (r.value ?? 0), 0);
    const byReason = new Map();
    const byMonth = new Map();
    for (const r of raw) {
        const a = byReason.get(r.reason) ?? { reason: r.reason, qty: 0, value: 0, lines: 0 };
        a.qty += r.qty;
        a.value += r.value ?? 0;
        a.lines += r.lines;
        byReason.set(r.reason, a);
        const m = byMonth.get(r.month) ?? { month: r.month, qty: 0, value: 0, lines: 0 };
        m.qty += r.qty;
        m.value += r.value ?? 0;
        m.lines += r.lines;
        byMonth.set(r.month, m);
    }
    const fix = (x) => ({ ...x, qty: round3(x.qty), value: r2(x.value) });
    const items = db().all(`SELECT b.item_id AS itemId, COALESCE(MAX(i.name), b.item_id) AS name, MAX(i.unit) AS unit, SUM(-m.qty_delta) AS qty,
            SUM(-m.qty_delta * ${COST}) AS value, COUNT(*) AS lines, GROUP_CONCAT(DISTINCT COALESCE(m.reason, '${NO_REASON}')) AS reasons
     FROM stock_movements m JOIN batches b ON b.id = m.batch_id JOIN items i ON i.id = b.item_id
     WHERE ${W} AND m.qty_delta < 0 GROUP BY b.item_id
     ORDER BY COALESCE(SUM(-m.qty_delta * ${COST}), 0) DESC, SUM(-m.qty_delta) DESC, name LIMIT ?`, [...P, topN])
        .map((r) => ({ ...r, qty: round3(r.qty), value: r2(r.value ?? 0), reasons: r.reasons.split(",") }));
    const found = db().get(`SELECT SUM(m.qty_delta) AS qty, SUM(m.qty_delta * ${COST}) AS value
     FROM stock_movements m JOIN batches b ON b.id = m.batch_id JOIN items i ON i.id = b.item_id WHERE ${W} AND m.qty_delta > 0`, P);
    const avg = averageStockValue(s, from, to);
    const totals = { qty: round3(raw.reduce((n, r) => n + r.qty, 0)), value: r2(exact), unpricedQty: round3(raw.reduce((n, r) => n + r.unpriced, 0)), lines: raw.reduce((n, r) => n + r.lines, 0) };
    return {
        from, to, rows, totals,
        byReason: [...byReason.values()].map(fix).sort((a, b) => b.value - a.value || b.qty - a.qty),
        byMonth: [...byMonth.values()].map(fix),
        items,
        found: { qty: round3(found.qty ?? 0), value: r2(found.value ?? 0) },
        expiredOnShelf: expiredOnShelf(s, cutAtNow(`${to}T23:59:59`)),
        averageStockValue: avg.value,
        /** The period's waste ÷ its average stock value (null with no priced stock). */
        pctOfStock: avg.value > 0 ? Math.round((exact / avg.value) * 10000) / 10000 : null,
    };
}
/** Real stock past its expiry date on the shelf at the end of `ts` (not written off yet): batches, quantity, value. */
export function expiredOnShelf(s, ts) {
    const l = locSql(s, "b.location_id");
    const r = db().get(`SELECT COUNT(*) AS batches, SUM(x.q) AS qty, SUM(x.q * x.c) AS value FROM (
       SELECT b.id, SUM(m.qty_delta) AS q, ${COST} AS c FROM stock_movements m JOIN batches b ON b.id = m.batch_id JOIN items i ON i.id = b.item_id
       WHERE ${l.sql} AND b.is_placeholder = 0 AND b.expiry_date IS NOT NULL AND b.expiry_date < ? AND m.at <= ? GROUP BY b.id) x
     WHERE x.q > 0.0005`, [...l.params, ts.slice(0, 10), ts]);
    return { batches: r.batches, qty: round3(r.qty ?? 0), value: r2(r.value ?? 0) };
}
/** How far before a period a stock-out may have begun and still count: an item out for longer is not stocked there. */
export const STOCK_OUT_LOOKBACK_DAYS = 90;
/**
 * When each item's usable stock at a pharmacy ran out (real batches, in date: TEMP stock is not stock on record) and
 * when it came back, from..to (dates, inclusive; up to now), derived from the ledger: the movements of real batches and
 * the midnight after each batch's expiry date (when what is left of it stops being usable).
 * An item is followed at a pharmacy when it had usable stock there at some moment in the period or in the
 * STOCK_OUT_LOOKBACK_DAYS before it (so an item long gone from a pharmacy's shelf is not "out" every day).
 *  - events: every stock-out that overlaps the period (begun before it: `start` before `from`), with its days in the
 *    period (to 0.1 day); `end` null: still out at the period's end.
 *  - rate: the item-days out ÷ the item-days followed (items followed × days of the period).
 */
export function stockOutsOf(s, from, to) {
    const startTs = `${from}T00:00:00`;
    const endTs = cutAtNow(`${to}T23:59:59`);
    const lookTs = `${toLocalDate(addDays(parseLocal(from), -STOCK_OUT_LOOKBACK_DAYS))}T00:00:00`;
    const l = locSql(s, "b.location_id");
    const batches = new Map();
    for (const r of db().all(`SELECT b.id, b.item_id AS item, b.location_id AS loc, b.expiry_date AS exp, SUM(m.qty_delta) AS q
     FROM stock_movements m JOIN batches b ON b.id = m.batch_id
     WHERE ${l.sql} AND b.is_placeholder = 0 AND m.at < ? GROUP BY b.id`, [...l.params, lookTs]))
        batches.set(r.id, r);
    const moves = db().all(`SELECT m.at, b.id, b.item_id AS item, b.location_id AS loc, b.expiry_date AS exp, m.qty_delta AS d
     FROM stock_movements m JOIN batches b ON b.id = m.batch_id
     WHERE ${l.sql} AND b.is_placeholder = 0 AND m.at >= ? AND m.at <= ? ORDER BY m.at, m.id`, [...l.params, lookTs, endTs]);
    for (const m of moves)
        if (!batches.has(m.id))
            batches.set(m.id, { id: m.id, item: m.item, loc: m.loc, exp: m.exp, q: 0 });
    const evs = [];
    const keyOf = (b) => `${b.item}|${b.loc}`;
    const byKey = new Map();
    for (const b of batches.values()) {
        const k = keyOf(b);
        (byKey.get(k) ?? byKey.set(k, []).get(k)).push(b);
    }
    for (const b of batches.values())
        if (b.exp) {
            const at = `${dayAfter(b.exp)}T00:00:00`;
            if (at > lookTs && at <= endTs)
                evs.push({ at, key: keyOf(b), order: 0 });
        }
    for (const k of byKey.keys())
        evs.push({ at: startTs, key: k, order: 1 });
    for (const m of moves)
        evs.push({ at: m.at, key: keyOf(m), order: 2, batch: batches.get(m.id), d: m.d });
    evs.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.order - b.order));
    const usable = (k, at) => (byKey.get(k) ?? []).reduce((n, b) => n + (b.exp == null || b.exp >= at.slice(0, 10) ? b.q : 0), 0);
    // per item × pharmacy: whether it ever had stock, the stock-out in progress, whether it had stock in the period
    const state = new Map();
    const stateOf = (k) => state.get(k) ?? state.set(k, { had: false, outSince: null, inPeriod: false }).get(k);
    const done = [];
    const step = (k, at) => {
        const st = stateOf(k);
        if (usable(k, at) > 0.0005) {
            if (at >= startTs)
                st.inPeriod = true;
            if (st.outSince && st.outSince < at)
                done.push({ key: k, start: st.outSince, end: at });
            st.outSince = null;
            st.had = true;
        }
        else if (st.had && !st.outSince)
            st.outSince = at;
    };
    // when the lookback begins: an item already out then has been out too long to be followed (until it has stock again)
    for (const k of byKey.keys())
        if (usable(k, lookTs) > 0.0005)
            stateOf(k).had = true;
    for (const e of evs) {
        if (e.batch)
            e.batch.q += e.d;
        step(e.key, e.at);
    }
    for (const [k, st] of state)
        if (st.outSince)
            done.push({ key: k, start: st.outSince, end: null });
    const startMs = parseLocal(startTs).getTime(), endMs = parseLocal(endTs).getTime();
    const periodDays = Math.max(0, (endMs - startMs) / DAY_MS);
    const events = done
        .filter((x) => (x.end == null || x.end > startTs) && x.start <= endTs)
        .map((x) => {
        const [itemId, loc] = x.key.split("|");
        const a = Math.max(startMs, parseLocal(x.start).getTime()), b = x.end ? Math.min(endMs, parseLocal(x.end).getTime()) : endMs;
        return { itemId, locationId: Number(loc), start: x.start, end: x.end, days: Math.round(Math.max(0, b - a) / DAY_MS * 10) / 10 };
    })
        .sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : a.itemId.localeCompare(b.itemId)));
    // followed: had usable stock in the period, or ran out in it or during the lookback
    const followed = new Set();
    for (const [k, st] of state)
        if (st.inPeriod)
            followed.add(k);
    for (const e of events)
        followed.add(`${e.itemId}|${e.locationId}`);
    const itemDays = events.reduce((n, e) => n + Math.max(0, Math.min(endMs, e.end ? parseLocal(e.end).getTime() : endMs) - Math.max(startMs, parseLocal(e.start).getTime())), 0) / DAY_MS;
    const begun = events.filter((e) => e.start >= startTs);
    const names = new Map(db().all(`SELECT id, name, unit FROM items WHERE id IN (SELECT value FROM json_each(?))`, [JSON.stringify([...new Set(events.map((e) => e.itemId))])]).map((r) => [r.id, r]));
    const locNames = new Map(db().all("SELECT id, name FROM locations").map((r) => [r.id, r.name]));
    const perItem = new Map();
    for (const e of events) {
        const it = perItem.get(e.itemId) ?? { itemId: e.itemId, name: names.get(e.itemId)?.name ?? e.itemId, unit: names.get(e.itemId)?.unit ?? null, count: 0, days: 0, open: false };
        it.count += 1;
        it.days = Math.round((it.days + e.days) * 10) / 10;
        it.open ||= e.end == null;
        perItem.set(e.itemId, it);
    }
    return {
        from, to, periodDays: Math.round(periodDays * 10) / 10,
        /** Stock-outs that began in the period (count) and every one that overlapped it (events). */
        count: begun.length, ongoingAtStart: events.length - begun.length, openNow: events.filter((e) => e.end == null).length,
        totalDays: Math.round(itemDays * 10) / 10, itemsFollowed: followed.size, itemsOut: new Set(events.map((e) => `${e.itemId}|${e.locationId}`)).size,
        rate: followed.size && periodDays > 0 ? Math.round((itemDays / (followed.size * periodDays)) * 10000) / 10000 : 0,
        events: events.map((e) => ({ ...e, itemName: names.get(e.itemId)?.name ?? e.itemId, location: locNames.get(e.locationId) ?? String(e.locationId) })),
        items: [...perItem.values()].sort((a, b) => b.count - a.count || b.days - a.days || a.name.localeCompare(b.name)),
    };
}
