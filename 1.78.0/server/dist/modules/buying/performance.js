import { z } from "zod";
import { db } from "../../db/index.js";
import { bad, parse, zDate } from "../../lib/http.js";
import { addDays, parseLocal, toLocalDate } from "../../lib/time.js";
import { locSql, r2, reportScope } from "../../core/finance.js";
import { gate, ITEM, today, zPeriod, zScope } from "./shared.js";
const DAY = 86_400_000;
const daysFrom = (a, b) => Math.max(0, Math.round((parseLocal(b.slice(0, 10)).getTime() - parseLocal(a.slice(0, 10)).getTime()) / DAY));
const avg = (x) => (x.length ? Math.round((x.reduce((n, v) => n + v, 0) / x.length) * 10) / 10 : null);
const pct = (n, of) => (of ? Math.round((n / of) * 1000) / 10 : null);
/** Goods sent back this soon after they came in count as refused on arrival. */
export const SOON_DAYS = 7;
/**
 * Per supplier, for the orders sent in the period:
 *   first / full    days from sending the order to the first delivery, and to the last one of an order received whole
 *   short           lines of closed orders that came with less than was ordered; `missing`: how many of the ordered lines
 *   waiting         orders sent and not received whole yet, and the days the oldest has waited
 * and, for the deliveries and returns of the period: lines that expired within `months` of arriving, and what was sent back.
 */
export function performance(s, from, to, months) {
    const l = locSql(s, "p.location_id"), range = [`${from}T00:00:00`, `${to}T23:59:59`], t = today();
    const m = new Map(), names = new Map(db().all("SELECT id, name FROM suppliers").map((x) => [x.id, x.name]));
    const g = (id) => m.get(id) ?? m.set(id, { supplierId: id, supplierName: names.get(id) ?? "", orders: 0, first: [], full: [], lines: 0, short: 0, waiting: 0, waitingDays: 0, received: 0, nearExpiry: 0, returns: 0, returnedSoon: 0 }).get(id);
    const got = new Map(db().all("SELECT ref, MIN(at) AS a, MAX(at) AS z FROM stock_movements WHERE kind = 'receive' AND ref LIKE 'po:%' GROUP BY ref").map((x) => [x.ref, x]));
    const shortLines = [];
    for (const o of db().all(`SELECT p.id, p.supplier_id AS sup, p.status, p.sent_at AS sent, p.reference FROM purchase_orders p WHERE ${l.sql} AND p.sent_at >= ? AND p.sent_at <= ? AND p.status IN ('sent', 'partial', 'received')`, [...l.params, ...range])) {
        const x = g(o.sup), r = got.get(`po:${o.id}`);
        x.orders++;
        if (r)
            x.first.push(daysFrom(o.sent, r.a));
        if (o.status !== "received") {
            x.waiting++;
            x.waitingDays = Math.max(x.waitingDays, daysFrom(o.sent, t));
            continue;
        }
        const ls = db().all(`SELECT pl.item_id AS "itemId", ${ITEM}, pl.qty, pl.received_qty AS received FROM purchase_order_lines pl JOIN items i ON i.id = pl.item_id WHERE pl.po_id = ?`, [o.id]);
        const short = ls.filter((y) => y.received < y.qty - 0.0005);
        x.lines += ls.length;
        x.short += short.length;
        if (!short.length && r)
            x.full.push(daysFrom(o.sent, r.z));
        for (const y of short)
            shortLines.push({ supplierId: o.sup, supplierName: x.supplierName, poId: o.id, reference: o.reference, sentAt: o.sent, ...y });
    }
    // what arrived: of an order, or on an invoice when it came without one
    const b = locSql(s, "b.location_id"), near = [];
    for (const r of db().all(`SELECT m.at, m.qty_delta AS qty, b.item_id AS "itemId", ${ITEM}, b.batch_no AS "batchNo", b.expiry_date AS expiry, COALESCE(p.supplier_id, v.supplier_id) AS sup
      FROM stock_movements m JOIN batches b ON b.id = m.batch_id JOIN items i ON i.id = b.item_id LEFT JOIN purchase_orders p ON m.ref = 'po:' || p.id
      LEFT JOIN supplier_invoice_receipts x ON x.movement_id = m.id LEFT JOIN supplier_invoices v ON v.id = x.invoice_id
      WHERE m.kind = 'receive' AND ${b.sql} AND m.at >= ? AND m.at <= ? AND COALESCE(p.supplier_id, v.supplier_id) IS NOT NULL ORDER BY m.at DESC`, [...b.params, ...range])) {
        const x = g(r.sup), d = parseLocal(r.at.slice(0, 10));
        x.received++;
        if (r.expiry && r.expiry <= toLocalDate(new Date(d.getFullYear(), d.getMonth() + months, d.getDate()))) {
            x.nearExpiry++;
            const { sup, ...rest } = r;
            near.push({ supplierId: sup, supplierName: x.supplierName, ...rest });
        }
    }
    const rl = locSql(s, "r.location_id");
    for (const r of db().all(`SELECT r.supplier_id AS sup, r.at, (SELECT MAX(m.at) FROM stock_movements m WHERE m.batch_id = r.batch_id AND m.kind = 'receive' AND m.at <= r.at) AS came
      FROM supplier_returns r WHERE ${rl.sql} AND r.at >= ? AND r.at <= ?`, [...rl.params, ...range])) {
        const x = g(r.sup);
        x.returns++;
        if (r.came && daysFrom(r.came, r.at) <= SOON_DAYS)
            x.returnedSoon++;
    }
    return {
        from, to, months, soonDays: SOON_DAYS,
        rows: [...m.values()].map(({ first, full, ...x }) => ({ ...x, delivered: first.length, firstDays: avg(first), slowest: first.length ? Math.max(...first) : null, fullDays: avg(full), shortPct: pct(x.short, x.lines), nearPct: pct(x.nearExpiry, x.received) }))
            .sort((a, c) => c.orders - a.orders || a.supplierName.localeCompare(c.supplierName)),
        shortLines: shortLines.sort((a, c) => (a.sentAt < c.sentAt ? 1 : -1)).slice(0, 200), nearExpiry: near.slice(0, 200),
    };
}
/**
 * What each item cost, supplier by supplier: the unit cost of its invoices (free quantities, discounts and tax counted), and
 * the prices of the orders sent that no invoice charges that item for.
 */
export function pricePoints(s, itemId) {
    const v = locSql(s, "v.location_id"), p = locSql(s, "p.location_id"), one = itemId ? [itemId] : [];
    return db().all(`SELECT * FROM (
       SELECT x.item_id AS "itemId", v.supplier_id AS "supplierId", s.name AS "supplierName", v.dated AS date, ROUND(SUM(x.unit_cost * (x.qty + x.bonus_qty)) / SUM(x.qty + x.bonus_qty), 4) AS price, 'invoice' AS "from", v.number AS ref, v.id AS n
       FROM supplier_invoice_lines x JOIN supplier_invoices v ON v.id = x.invoice_id JOIN suppliers s ON s.id = v.supplier_id
       WHERE ${v.sql} AND v.voided_at IS NULL AND x.unit_cost IS NOT NULL ${itemId ? "AND x.item_id = ?" : ""} GROUP BY v.id, x.item_id
       UNION ALL
       SELECT pl.item_id, p.supplier_id, s.name, substr(p.sent_at, 1, 10), pl.unit_price, 'order', COALESCE(p.reference, '#' || p.id), p.id
       FROM purchase_order_lines pl JOIN purchase_orders p ON p.id = pl.po_id JOIN suppliers s ON s.id = p.supplier_id
       WHERE ${p.sql} AND p.status IN ('sent', 'partial', 'received') AND p.sent_at IS NOT NULL AND pl.unit_price IS NOT NULL ${itemId ? "AND pl.item_id = ?" : ""}
         AND NOT EXISTS (SELECT 1 FROM supplier_invoices v JOIN supplier_invoice_lines x ON x.invoice_id = v.id WHERE v.po_id = p.id AND v.voided_at IS NULL AND x.item_id = pl.item_id))
     ORDER BY "itemId", date, "from" DESC, n`, [...v.params, ...one, ...p.params, ...one]).map(({ n: _n, ...x }) => x);
}
/** Each item's price now and before: its last price, the change over the period, and the supplier whose last price is the lowest. */
export function prices(s, from, to) {
    const by = new Map();
    for (const p of pricePoints(s))
        if (p.date <= to)
            (by.get(p.itemId) ?? by.set(p.itemId, []).get(p.itemId)).push(p);
    const items = new Map(db().all(`SELECT i.id, ${ITEM} FROM items i WHERE i.id IN (SELECT value FROM json_each(?))`, [JSON.stringify([...by.keys()])]).map((i) => [i.id, i]));
    const rows = [...by].map(([itemId, pts]) => {
        const last = pts[pts.length - 1], lastOf = new Map(pts.map((p) => [p.supplierId, p]));
        // the price the period began with: the last one before it, else its first
        const before = pts.filter((p) => p.date < from), start = before.length ? before[before.length - 1] : pts[0];
        const cheapest = [...lastOf.values()].reduce((a, p) => (p.price < a.price ? p : a));
        return { itemId, itemName: items.get(itemId)?.itemName ?? itemId, unit: items.get(itemId)?.unit ?? null, last, start: { price: start.price, date: start.date }, changePct: start.price > 0 && last !== start ? Math.round(((last.price - start.price) / start.price) * 1000) / 10 : null,
            lowest: Math.min(...pts.map((p) => p.price)), highest: Math.max(...pts.map((p) => p.price)), points: pts.length, suppliers: lastOf.size, cheapest, saving: last.price > cheapest.price ? r2(last.price - cheapest.price) : 0 };
    });
    return rows.sort((a, b) => Math.abs(b.changePct ?? 0) - Math.abs(a.changePct ?? 0) || a.itemName.localeCompare(b.itemName));
}
export default async function supplierPerformance(app) {
    const period = (q) => {
        const to = q.to ?? today(), from = q.from ?? toLocalDate(addDays(parseLocal(to), -364));
        if (from > to)
            throw bad("The first day is after the last one");
        return [from, to];
    };
    app.get("/performance", async (req) => {
        gate(req, "supplier_performance");
        const q = parse(z.object({ ...zScope, ...zPeriod, months: z.coerce.number().int().min(1).max(36).default(6) }), req.query);
        return performance(reportScope(req, q), ...period(q), q.months);
    });
    app.get("/prices", async (req) => {
        gate(req, "supplier_performance");
        const q = parse(z.object({ ...zScope, ...zPeriod }), req.query), [from, to] = period(q);
        return { from, to, rows: prices(reportScope(req, q), from, to) };
    });
    /** One item's prices, oldest first. */
    app.get("/prices/:itemId", async (req) => {
        gate(req, "supplier_performance");
        const q = parse(z.object({ ...zScope, to: zDate.optional() }), req.query), id = String(req.params.itemId);
        const i = db().get(`SELECT ${ITEM} FROM items i WHERE i.id = ?`, [id]);
        return { itemId: id, itemName: i?.itemName ?? id, unit: i?.unit ?? null, points: pricePoints(reportScope(req, q), id) };
    });
}
