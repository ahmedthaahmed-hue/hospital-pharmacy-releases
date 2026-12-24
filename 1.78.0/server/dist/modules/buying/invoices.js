import { z } from "zod";
import { db } from "../../db/index.js";
import { audit, bad, HttpError, notFound, parse, zDate, zId } from "../../lib/http.js";
import { addDays, nowIso, parseLocal, toLocalDate } from "../../lib/time.js";
import { locSql, r2, reportScope } from "../../core/finance.js";
import { round3 } from "../../core/schedule.js";
import { invoiceTotals, owedNow, settle } from "./money.js";
import { gate, ITEM, itemExists, mine, today, zAmount, zPast, zPeriod, zRef, zScope, zText, zWhy } from "./shared.js";
const zPct = (what) => zAmount(what, 0, 100).default(0);
const zLine = z.object({
    itemId: z.string({ error: "Choose the item on every line" }).trim().min(1, "Choose the item on every line"),
    qty: zAmount("Quantity charged", 0, 1_000_000).default(0), bonusQty: zAmount("Free quantity", 0, 1_000_000).default(0),
    unitPrice: zAmount("Price", 0, 10_000_000), discountPct: zPct("Discount %"), taxPct: zPct("Tax %"),
}).refine((l) => round3(l.qty) + round3(l.bonusQty) >= 0.001, "Enter the quantity charged for or the free quantity");
const zInvoice = z.object({
    supplierId: zId, poId: zId.nullish().transform((v) => v ?? null), number: zRef("Enter the invoice number"),
    dated: zPast("The invoice date is in the future"), dueOn: zDate.nullish().transform((v) => v ?? null),
    discount: zAmount("Discount").default(0), statedTotal: zAmount("Total on the invoice").nullish().transform((v) => (v == null ? null : r2(v))),
    note: zText(500), movementIds: z.array(zId).max(500).default([]), lines: z.array(zLine).max(300).default([]),
});
/** The sums of an invoice as typed, refused where they make no sense. */
function sums(b) {
    if (!b.lines.length && !b.statedTotal)
        throw bad("Add the lines of the invoice, or its total alone");
    if (!b.lines.length && b.discount)
        throw bad("Write the total after the discount when the lines are not entered");
    const t = invoiceTotals(b.lines, b.discount, b.statedTotal);
    if (t.discount > t.subtotal)
        throw bad("The discount is more than the lines add up to");
    return t;
}
/** Checks what an invoice names, and returns its deliveries. `self`: the invoice being changed. */
function check(b, loc, self = 0) {
    const d = db();
    if (!d.get("SELECT 1 FROM suppliers WHERE id = ?", [b.supplierId]))
        throw bad("Choose the supplier");
    if (b.dueOn && b.dueOn < b.dated)
        throw bad("The date to pay by is before the invoice's date");
    const same = d.get("SELECT dated FROM supplier_invoices WHERE supplier_id = ? AND number = ? COLLATE NOCASE AND voided_at IS NULL AND id <> ?", [b.supplierId, b.number, self]);
    if (same)
        throw new HttpError(409, `Invoice ${b.number} of this supplier is already entered (dated ${same.dated})`);
    if (b.poId) {
        const po = d.get("SELECT supplier_id, location_id, status FROM purchase_orders WHERE id = ?", [b.poId]);
        if (!po || po.location_id !== loc)
            throw bad("Purchase order not found");
        if (po.supplier_id !== b.supplierId)
            throw bad("This purchase order is for another supplier");
        if (["draft", "cancelled"].includes(po.status))
            throw bad("This purchase order was never sent");
    }
    b.lines.forEach((l, i) => itemExists(l.itemId, i + 1));
    for (const id of new Set(b.movementIds)) {
        const m = d.get(`SELECT m.kind, b.location_id AS loc, m.ref, r.invoice_id AS other, v.number, p.supplier_id AS supplier FROM stock_movements m JOIN batches b ON b.id = m.batch_id
       LEFT JOIN supplier_invoice_receipts r ON r.movement_id = m.id LEFT JOIN supplier_invoices v ON v.id = r.invoice_id
       LEFT JOIN purchase_orders p ON m.ref = 'po:' || p.id WHERE m.id = ?`, [id]);
        if (!m || m.kind !== "receive" || m.loc !== loc)
            throw bad("A delivery chosen is not in this pharmacy's receipts");
        if (m.other && m.other !== self)
            throw new HttpError(409, `A delivery chosen is already on invoice ${m.number}`);
        if (m.supplier && m.supplier !== b.supplierId)
            throw bad("A delivery chosen came from another supplier's order");
    }
}
function write(id, b, t) {
    const d = db();
    d.run("DELETE FROM supplier_invoice_lines WHERE invoice_id = ?", [id]);
    d.run("DELETE FROM supplier_invoice_receipts WHERE invoice_id = ?", [id]);
    b.lines.forEach((l, i) => d.run("INSERT INTO supplier_invoice_lines(invoice_id, item_id, qty, bonus_qty, unit_price, discount_pct, tax_pct, total, unit_cost) VALUES (?,?,?,?,?,?,?,?,?)", [id, l.itemId, round3(l.qty), round3(l.bonusQty), l.unitPrice, l.discountPct, l.taxPct, t.lines[i].total, t.lines[i].unitCost]));
    for (const m of new Set(b.movementIds))
        d.run("INSERT INTO supplier_invoice_receipts(invoice_id, movement_id) VALUES (?,?)", [id, m]);
}
const rounded = (b) => ({ ...b, discount: r2(b.discount), lines: b.lines.map((l) => ({ ...l, qty: round3(l.qty), bonusQty: round3(l.bonusQty) })) });
/** The invoices still counted, and what was paid, each supplier and pharmacy settled apart. */
function accounts(s, supplierId) {
    const l = locSql(s, "location_id");
    const where = `${l.sql} AND voided_at IS NULL${supplierId ? " AND supplier_id = ?" : ""}`;
    const p = [...l.params, ...(supplierId ? [supplierId] : [])];
    const inv = db().all(`SELECT id, supplier_id AS sup, location_id AS loc, dated, due_on AS dueOn, total FROM supplier_invoices WHERE ${where}`, p);
    const pay = db().all(`SELECT supplier_id AS sup, location_id AS loc, invoice_id AS invoiceId, amount FROM supplier_payments WHERE ${where}`, p);
    const groups = new Map();
    const g = (x) => { const k = `${x.sup}|${x.loc}`; return groups.get(k) ?? groups.set(k, { sup: x.sup, inv: [], pay: [] }).get(k); };
    for (const x of inv)
        g(x).inv.push(x);
    for (const x of pay)
        g(x).pay.push(x);
    const left = new Map(), bySupplier = new Map();
    for (const x of groups.values()) {
        const r = settle(x.inv, x.pay);
        for (const [id, v] of r.left)
            left.set(id, v);
        const b = bySupplier.get(x.sup) ?? bySupplier.set(x.sup, { inv: [], ahead: 0 }).get(x.sup);
        b.inv.push(...x.inv);
        b.ahead = r2(b.ahead + r.ahead);
    }
    const t = today();
    return { left, of: (sup) => { const b = bySupplier.get(sup) ?? { inv: [], ahead: 0 }; return owedNow(b.inv, { left, paid: new Map(), ahead: b.ahead }, t); }, suppliers: [...bySupplier.keys()] };
}
const INVOICE = `v.id, v.supplier_id AS "supplierId", s.name AS "supplierName", v.location_id AS "locationId", l.name AS "locationName", v.po_id AS "poId", v.number, v.dated, v.due_on AS "dueOn",
  v.subtotal, v.discount, v.tax, v.stated_total AS "statedTotal", v.total, v.note, v.at, u.display_name AS "user", v.voided_at AS "voidedAt", v.void_reason AS "voidReason"
  FROM supplier_invoices v JOIN suppliers s ON s.id = v.supplier_id JOIN locations l ON l.id = v.location_id LEFT JOIN users u ON u.id = v.user_id`;
const state = (v, left, t) => v.voidedAt ? "void" : left <= 0 ? "paid" : v.dueOn && v.dueOn < t ? "overdue" : left < v.total ? "part" : "unpaid";
const RECEIPT = `m.id, m.at, b.id AS "batchId", b.item_id AS "itemId", ${ITEM}, b.batch_no AS "batchNo", b.expiry_date AS expiry, m.qty_delta AS qty, b.unit_cost AS "unitCost", i.unit_price AS "lastPrice",
  m.note AS reference, p.id AS "poId", p.supplier_id AS "supplierId", s.name AS "supplierName",
  (SELECT pl.unit_price FROM purchase_order_lines pl WHERE pl.po_id = p.id AND pl.item_id = b.item_id AND pl.unit_price IS NOT NULL LIMIT 1) AS "orderPrice"
  FROM stock_movements m JOIN batches b ON b.id = m.batch_id JOIN items i ON i.id = b.item_id LEFT JOIN purchase_orders p ON m.ref = 'po:' || p.id LEFT JOIN suppliers s ON s.id = p.supplier_id`;
/** An invoice whole: its lines, its deliveries, ordered / received / charged side by side, and the costs it would give. */
function invoiceView(req, id) {
    const d = db();
    const v = mine(req, d.get(`SELECT ${INVOICE} WHERE v.id = ?`, [id]), "Invoice");
    const lines = d.all(`SELECT x.id, x.item_id AS "itemId", ${ITEM}, x.qty, x.bonus_qty AS "bonusQty", x.unit_price AS "unitPrice", x.discount_pct AS "discountPct", x.tax_pct AS "taxPct", x.total, x.unit_cost AS "unitCost"
    FROM supplier_invoice_lines x JOIN items i ON i.id = x.item_id WHERE x.invoice_id = ? ORDER BY x.id`, [id]);
    const receipts = d.all(`SELECT ${RECEIPT} JOIN supplier_invoice_receipts r ON r.movement_id = m.id WHERE r.invoice_id = ? ORDER BY m.at, m.id`, [id]);
    const left = v.voidedAt ? 0 : accounts({ all: false, loc: v.locationId }, v.supplierId).left.get(id) ?? 0;
    return { ...v, left, paid: v.voidedAt ? 0 : r2(v.total - left), state: state(v, left, today()), computed: r2(v.subtotal - v.discount + v.tax), lines, receipts, compare: compare(v.poId, lines, receipts), costs: v.voidedAt ? [] : costs(id) };
}
/** Ordered, received (the deliveries on this invoice) and charged, per item, and the order's price beside the invoice's. */
export function compare(poId, lines, receipts) {
    const m = new Map();
    const row = (x) => m.get(x.itemId) ?? m.set(x.itemId, { itemId: x.itemId, itemName: x.itemName, unit: x.unit, ordered: null, received: 0, charged: 0, free: 0, orderPrice: null, price: null }).get(x.itemId);
    for (const l of lines) {
        const r = row(l);
        r.charged += l.qty;
        r.free += l.bonusQty;
        if (l.qty > 0)
            r.price = l.unitPrice;
    }
    for (const x of receipts)
        row(x).received += x.qty;
    if (poId)
        for (const o of db().all(`SELECT pl.item_id AS "itemId", ${ITEM}, pl.qty, pl.unit_price AS price FROM purchase_order_lines pl JOIN items i ON i.id = pl.item_id WHERE pl.po_id = ?`, [poId])) {
            if (!m.has(o.itemId))
                continue; // an item of the order this invoice says nothing about comes on another one
            const r = row(o);
            r.ordered = (r.ordered ?? 0) + o.qty;
            r.orderPrice ??= o.price;
        }
    return [...m.values()].map((r) => {
        const x = { ...r, received: round3(r.received), charged: round3(r.charged), free: round3(r.free) };
        const difference = round3(x.charged + x.free - x.received);
        return { ...x, difference, priceDifference: x.price != null && x.orderPrice != null ? Math.round((x.price - x.orderPrice) * 10000) / 10000 : null };
    });
}
/**
 * The cost each batch of the invoice's deliveries would have from its invoices: the average over every delivery of the
 * batch. Offered only when each of them has its invoice; `blocked` says why not. Worked out from the invoices alone, so
 * applying it twice changes nothing.
 */
function costs(invoiceId) {
    const d = db();
    const out = [];
    const unitCost = (inv, item) => d.get("SELECT SUM(unit_cost * (qty + bonus_qty)) / SUM(qty + bonus_qty) AS c FROM supplier_invoice_lines WHERE invoice_id = ? AND item_id = ?", [inv, item])?.c ?? null;
    for (const b of d.all(`SELECT DISTINCT b.id AS "batchId", b.item_id AS "itemId", ${ITEM}, b.batch_no AS "batchNo", b.unit_cost AS now
      FROM supplier_invoice_receipts r JOIN stock_movements m ON m.id = r.movement_id JOIN batches b ON b.id = m.batch_id JOIN items i ON i.id = b.item_id WHERE r.invoice_id = ? ORDER BY "itemName"`, [invoiceId])) {
        const ins = d.all(`SELECT m.kind, m.qty_delta AS qty, r.invoice_id AS inv FROM stock_movements m LEFT JOIN supplier_invoice_receipts r ON r.movement_id = m.id
       WHERE m.batch_id = ? AND m.qty_delta > 0 AND (m.kind IN ('receive', 'import') OR (m.kind = 'transfer'
         AND NOT EXISTS (SELECT 1 FROM transfer_batches t WHERE t.from_batch_id = m.batch_id AND m.ref = 'transfer:' || t.transfer_id)))`, [b.batchId]); // (its own stock coming back from a refused transfer is not another delivery)
        const row = { batchId: b.batchId, itemId: b.itemId, itemName: b.itemName, batchNo: b.batchNo, now: b.now };
        if (ins.some((x) => x.kind === "transfer")) {
            out.push({ ...row, cost: null, blocked: "transfer" });
            continue;
        }
        if (ins.some((x) => !x.inv)) {
            out.push({ ...row, cost: null, blocked: "uninvoiced" });
            continue;
        }
        let sum = 0, qty = 0, none = false;
        for (const x of ins) {
            const c = unitCost(x.inv, b.itemId);
            if (c == null)
                none = true;
            else {
                sum += c * x.qty;
                qty += x.qty;
            }
        }
        out.push(none || !qty ? { ...row, cost: null, blocked: "no_line" } : { ...row, cost: Math.round((sum / qty) * 10000) / 10000, blocked: null });
    }
    return out;
}
export default async function invoices(app) {
    app.get("/invoices", async (req) => {
        gate(req, "invoices");
        const q = parse(z.object({ ...zScope, ...zPeriod, supplierId: zId.optional(), show: z.enum(["open", "overdue", "all"]).default("open") }), req.query);
        const s = reportScope(req, q), l = locSql(s, "v.location_id"), t = today(), a = accounts(s, q.supplierId);
        const rows = db().all(`SELECT ${INVOICE} WHERE ${l.sql} ${q.supplierId ? "AND v.supplier_id = ?" : ""} ${q.from ? "AND v.dated >= ?" : ""} ${q.to ? "AND v.dated <= ?" : ""} ORDER BY v.dated DESC, v.id DESC`, [...l.params, ...[q.supplierId, q.from, q.to].filter((x) => x !== undefined)])
            .map((v) => { const left = v.voidedAt ? 0 : a.left.get(v.id) ?? 0; return { ...v, left, paid: v.voidedAt ? 0 : r2(v.total - left), state: state(v, left, t) }; })
            .filter((v) => q.show === "all" || (q.show === "overdue" ? v.state === "overdue" : ["unpaid", "part", "overdue"].includes(v.state)));
        const counted = rows.filter((v) => !v.voidedAt);
        return { rows: rows.slice(0, 1000), more: Math.max(0, rows.length - 1000), totals: { total: r2(counted.reduce((n, v) => n + v.total, 0)), left: r2(counted.reduce((n, v) => n + v.left, 0)) } };
    });
    /** The sums of an invoice being typed. (A GET: nothing is written, so a pharmacy PC queues nothing for the main server.) */
    app.get("/invoices/total", async (req) => {
        gate(req, "invoices");
        const q = parse(z.object({ l: z.string().max(12_000).default(""), discount: z.string().optional(), stated: z.string().optional() }), req.query);
        const n = (v) => { const x = Number(v); return v && Number.isFinite(x) && x >= 0 ? x : 0; };
        const lines = q.l ? q.l.split(";").map((x) => { const [a, b, c, e, f] = x.split(","); return { qty: n(a), bonusQty: n(b), unitPrice: n(c), discountPct: Math.min(100, n(e)), taxPct: Math.min(100, n(f)) }; }) : [];
        return invoiceTotals(lines, n(q.discount), q.stated ? r2(n(q.stated)) : null);
    });
    app.get("/invoices/:id", async (req) => { gate(req, "invoices"); return invoiceView(req, parse(zId, req.params.id)); });
    /** Stock received here that no invoice charges for yet: of an order, or without one. */
    app.get("/receipts", async (req) => {
        gate(req, "invoices");
        const q = parse(z.object({ days: z.coerce.number().int().min(1).max(730).default(120), supplierId: zId.optional() }), req.query);
        const since = toLocalDate(addDays(parseLocal(today()), -q.days));
        return { since, rows: db().all(`SELECT ${RECEIPT} WHERE m.kind = 'receive' AND b.location_id = ? AND m.at >= ? AND NOT EXISTS (SELECT 1 FROM supplier_invoice_receipts r WHERE r.movement_id = m.id)
      ${q.supplierId ? "AND (p.supplier_id IS NULL OR p.supplier_id = ?)" : ""} ORDER BY m.at DESC, m.id LIMIT 500`, [req.ctx.locationId, since, ...(q.supplierId ? [q.supplierId] : [])]) };
    });
    app.post("/invoices", async (req) => {
        gate(req, "invoices");
        const b = rounded(parse(zInvoice, req.body));
        const t = sums(b);
        check(b, req.ctx.locationId);
        const id = db().tx(() => {
            const id = db().run(`INSERT INTO supplier_invoices(supplier_id, location_id, po_id, number, dated, due_on, subtotal, discount, tax, stated_total, total, note, user_id, at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [b.supplierId, req.ctx.locationId, b.poId, b.number, b.dated, b.dueOn, t.subtotal, t.discount, t.tax, b.statedTotal, t.total, b.note, req.ctx.userId, nowIso(), nowIso()]).lastId;
            write(id, b, t);
            return id;
        });
        audit(req, "supplier.invoice_add", "supplier_invoice", id, { supplierId: b.supplierId, number: b.number, total: t.total });
        return invoiceView(req, id);
    });
    app.put("/invoices/:id", async (req) => {
        gate(req, "invoices");
        const id = parse(zId, req.params.id);
        const v = mine(req, db().get("SELECT location_id AS locationId, voided_at, total, number FROM supplier_invoices WHERE id = ?", [id]), "Invoice");
        if (v.voided_at)
            throw new HttpError(409, "This invoice was taken out: enter it again");
        const b = rounded(parse(zInvoice, req.body));
        const t = sums(b);
        check(b, v.locationId, id);
        db().tx(() => {
            db().run("UPDATE supplier_invoices SET supplier_id = ?, po_id = ?, number = ?, dated = ?, due_on = ?, subtotal = ?, discount = ?, tax = ?, stated_total = ?, total = ?, note = ?, updated_at = ? WHERE id = ?", [b.supplierId, b.poId, b.number, b.dated, b.dueOn, t.subtotal, t.discount, t.tax, b.statedTotal, t.total, b.note, nowIso(), id]);
            write(id, b, t);
        });
        audit(req, "supplier.invoice_edit", "supplier_invoice", id, { supplierId: b.supplierId, number: b.number, from: v.total, to: t.total });
        return invoiceView(req, id);
    });
    /** Takes out an invoice entered by mistake: it counts nowhere, and its deliveries can be charged again. */
    app.post("/invoices/:id/void", async (req) => {
        gate(req, "invoices");
        const id = parse(zId, req.params.id);
        const b = parse(z.object({ reason: zWhy }), req.body);
        const v = mine(req, db().get("SELECT location_id AS locationId, voided_at, total, number, supplier_id FROM supplier_invoices WHERE id = ?", [id]), "Invoice");
        if (v.voided_at)
            throw new HttpError(409, "This invoice was already taken out");
        db().tx(() => {
            db().run("UPDATE supplier_invoices SET voided_at = ?, voided_by = ?, void_reason = ?, updated_at = ? WHERE id = ?", [nowIso(), req.ctx.userId, b.reason, nowIso(), id]);
            db().run("DELETE FROM supplier_invoice_receipts WHERE invoice_id = ?", [id]);
        });
        audit(req, "supplier.invoice_void", "supplier_invoice", id, { supplierId: v.supplier_id, number: v.number, total: v.total, reason: b.reason });
        return { ok: true };
    });
    /** Puts the invoice's cost on the batches chosen (what stock is worth; the quantities stay). */
    app.post("/invoices/:id/costs", async (req) => {
        gate(req, "invoices");
        const id = parse(zId, req.params.id);
        const b = parse(z.object({ batchIds: z.array(zId).min(1, "Choose the batches").max(500) }), req.body);
        const v = mine(req, db().get("SELECT location_id AS locationId, voided_at, number FROM supplier_invoices WHERE id = ?", [id]), "Invoice");
        if (v.voided_at)
            throw new HttpError(409, "This invoice was taken out: enter it again");
        const by = new Map(costs(id).map((c) => [c.batchId, c]));
        let changed = 0;
        db().tx(() => {
            for (const batchId of new Set(b.batchIds)) {
                const c = by.get(batchId);
                if (!c || c.cost == null)
                    throw bad("This batch's cost cannot be taken from the invoice");
                if (c.now != null && Math.abs(c.now - c.cost) < 0.00005)
                    continue;
                db().run("UPDATE batches SET unit_cost = ? WHERE id = ?", [c.cost, batchId]);
                audit(req, "stock.cost_from_invoice", "batch", batchId, { itemId: c.itemId, batchNo: c.batchNo, from: c.now, to: c.cost, invoice: v.number, invoiceId: id });
                changed++;
            }
        });
        return { changed };
    });
    // ---- what is owed
    app.get("/accounts", async (req) => {
        gate(req, "invoices");
        const s = reportScope(req, parse(z.object(zScope), req.query)), a = accounts(s);
        const names = new Map(db().all("SELECT id, name, phone FROM suppliers").map((r) => [r.id, r]));
        const last = new Map(db().all(`SELECT supplier_id AS sup, MAX(paid_on) AS at FROM supplier_payments WHERE voided_at IS NULL AND kind = 'payment' AND ${locSql(s, "location_id").sql} GROUP BY 1`, locSql(s, "location_id").params).map((r) => [r.sup, r.at]));
        const rows = a.suppliers.map((id) => ({ supplierId: id, supplierName: names.get(id)?.name ?? "", phone: names.get(id)?.phone ?? null, lastPaid: last.get(id) ?? null, ...a.of(id) }))
            .sort((x, y) => y.owed - x.owed || x.supplierName.localeCompare(y.supplierName));
        const sum = (f) => r2(rows.reduce((n, r) => n + f(r), 0));
        return { rows, totals: { owed: sum((r) => r.owed), overdue: sum((r) => r.overdue), ahead: sum((r) => r.ahead), balance: sum((r) => r.balance), ages: [0, 1, 2, 3].map((i) => sum((r) => r.ages[i])) } };
    });
    /** A supplier's statement: the balance before, each invoice and payment, and the balance after each. */
    app.get("/accounts/:id", async (req) => {
        gate(req, "invoices");
        const id = parse(zId, req.params.id);
        const q = parse(z.object({ ...zScope, ...zPeriod }), req.query);
        const sup = db().get("SELECT id, name, phone, address FROM suppliers WHERE id = ?", [id]);
        if (!sup)
            throw notFound("Supplier");
        const s = reportScope(req, q), l = locSql(s, "x.location_id"), to = q.to ?? today(), from = q.from ?? `${to.slice(0, 4)}-01-01`;
        if (from > to)
            throw bad("The first day is after the last one");
        const inv = db().all(`SELECT x.id, x.dated AS date, x.number, x.due_on AS "dueOn", x.total, x.note, l.name AS "locationName" FROM supplier_invoices x JOIN locations l ON l.id = x.location_id WHERE x.supplier_id = ? AND ${l.sql} AND x.voided_at IS NULL AND x.dated <= ?`, [id, ...l.params, to]);
        const pay = db().all(`SELECT x.id, x.kind, x.paid_on AS date, x.amount, x.method, x.reference, x.note, v.number AS "forInvoice", l.name AS "locationName", u.display_name AS "user"
      FROM supplier_payments x JOIN locations l ON l.id = x.location_id LEFT JOIN supplier_invoices v ON v.id = x.invoice_id LEFT JOIN users u ON u.id = x.user_id
      WHERE x.supplier_id = ? AND ${l.sql} AND x.voided_at IS NULL AND x.paid_on <= ?`, [id, ...l.params, to]);
        const all = [
            ...inv.map((v) => ({ kind: "invoice", id: v.id, date: v.date, number: v.number, dueOn: v.dueOn, owed: v.total, paid: 0, note: v.note, locationName: v.locationName, method: null, forInvoice: null })),
            ...pay.map((p) => ({ kind: p.kind, id: p.id, date: p.date, number: p.reference, dueOn: null, owed: 0, paid: p.amount, note: p.note, locationName: p.locationName, method: p.method, forInvoice: p.forInvoice })),
        ].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.kind === b.kind ? a.id - b.id : a.kind === "invoice" ? -1 : 1));
        const before = all.filter((x) => x.date < from), inside = all.filter((x) => x.date >= from);
        const opening = r2(before.reduce((n, x) => n + x.owed - x.paid, 0));
        let balance = opening;
        const rows = inside.map((x) => { balance = r2(balance + x.owed - x.paid); return { ...x, balance }; });
        const a = accounts(s, id);
        return { supplier: sup, from, to, opening, rows, closing: balance, owed: r2(inside.reduce((n, x) => n + x.owed, 0)), paid: r2(inside.reduce((n, x) => n + x.paid, 0)), now: a.of(id),
            open: db().all(`SELECT x.id, x.number, x.dated, x.due_on AS "dueOn", x.total FROM supplier_invoices x WHERE x.supplier_id = ? AND ${l.sql} AND x.voided_at IS NULL ORDER BY x.dated, x.id`, [id, ...l.params])
                .map((x) => ({ ...x, left: a.left.get(x.id) ?? 0 })).filter((x) => x.left > 0) };
    });
    app.post("/payments", async (req) => {
        gate(req, "invoices");
        const b = parse(z.object({ supplierId: zId, kind: z.enum(["payment", "credit"]).default("payment"), amount: zAmount("Amount", 0.01), paidOn: zPast("The date is in the future"),
            method: z.enum(["cash", "cheque", "transfer", "other"]).nullish().transform((v) => v ?? null), reference: zText(100), invoiceId: zId.nullish().transform((v) => v ?? null), note: zText(500) }), req.body);
        if (!db().get("SELECT 1 FROM suppliers WHERE id = ?", [b.supplierId]))
            throw bad("Choose the supplier");
        if (b.invoiceId) {
            const v = db().get("SELECT supplier_id, location_id, voided_at FROM supplier_invoices WHERE id = ?", [b.invoiceId]);
            if (!v || v.supplier_id !== b.supplierId || v.location_id !== req.ctx.locationId || v.voided_at)
                throw bad("Choose an invoice of this supplier");
        }
        const amount = r2(b.amount);
        const id = db().run("INSERT INTO supplier_payments(supplier_id, location_id, kind, amount, paid_on, method, reference, invoice_id, note, user_id, at) VALUES (?,?,?,?,?,?,?,?,?,?,?)", [b.supplierId, req.ctx.locationId, b.kind, amount, b.paidOn, b.kind === "payment" ? b.method : null, b.reference, b.invoiceId, b.note, req.ctx.userId, nowIso()]).lastId;
        audit(req, b.kind === "credit" ? "supplier.credit_add" : "supplier.payment_add", "supplier_payment", id, { supplierId: b.supplierId, amount, paidOn: b.paidOn, reference: b.reference });
        const now = accounts({ all: false, loc: req.ctx.locationId }, b.supplierId).of(b.supplierId);
        return { id, owed: now.owed, ahead: now.ahead };
    });
    app.post("/payments/:id/void", async (req) => {
        gate(req, "invoices");
        const id = parse(zId, req.params.id);
        const b = parse(z.object({ reason: zWhy }), req.body);
        const p = mine(req, db().get("SELECT location_id AS locationId, voided_at, amount, supplier_id FROM supplier_payments WHERE id = ?", [id]), "Payment");
        if (p.voided_at)
            throw new HttpError(409, "This was already taken out");
        db().run("UPDATE supplier_payments SET voided_at = ?, voided_by = ?, void_reason = ? WHERE id = ?", [nowIso(), req.ctx.userId, b.reason, id]);
        audit(req, "supplier.payment_void", "supplier_payment", id, { supplierId: p.supplier_id, amount: p.amount, reason: b.reason });
        return { ok: true };
    });
}
