import { z } from "zod";
import { db } from "../../db/index.js";
import { audit, bad, can, HttpError, parse, requirePerm, zDate, zId, zNumber } from "../../lib/http.js";
import { nowIso, parseLocal } from "../../lib/time.js";
import { heldSql } from "../../core/fefo.js";
import { locSql, r2, stockOutsOf } from "../../core/finance.js";
import { round3 } from "../../core/schedule.js";
import { thresholds } from "../analytics/routes.js";
import { gate, ITEM, itemExists, mine, today, zAmount, zPast, zText, zWhy } from "./shared.js";
/** Fewer days of use than this say too little about a year. */
export const MIN_DAYS = 28;
/** An item out of stock for more of the period than this is given no corrected use: too few days are left to tell from. */
export const MAX_OUT_SHARE = 0.5;
/**
 * The need of one item:
 *   per month  the use (recorded, or corrected when the user chose it) / days x 365 / 12
 *   the year   12 months of it, with the growth
 *   safety     the months of safety stock of it, with the growth
 *   need       the year + safety - stock on hand - on order, never below 0, up to the next whole unit
 */
export function needOf(x) {
    const use = x.useCorrected && x.usedCorrected != null ? x.usedCorrected : x.used;
    const month = ((use / x.days) * 365) / 12, grown = month * (1 + x.growthPct / 100);
    const year = grown * 12, safety = grown * x.safetyMonths;
    return { perMonth: round3(month), year: round3(year), safety: round3(safety), need: Math.max(0, Math.ceil(year + safety - x.stock - x.onOrder - 1e-6)) };
}
/** The use had the item never run out: the use on the days it was in stock, spread over the whole period. Null when it is no more than what was recorded (given from temporary stock meanwhile), or when it was out too long to tell. */
export function correctedUse(used, usedInStock, days, daysOut) {
    if (daysOut <= 0 || daysOut > days * MAX_OUT_SHARE)
        return null;
    const c = round3((usedInStock / (days - daysOut)) * days);
    return c > used + 0.0005 ? c : null;
}
const DAY = 86_400_000;
const dayCount = (a, b) => Math.round((parseLocal(b).getTime() - parseLocal(a).getTime()) / DAY) + 1;
/** Stock on hand (in date, not held, not temporary) and what suppliers still owe on sent orders, per item. */
function onHand(s) {
    const l = locSql(s, "b.location_id"), o = locSql(s, "p.location_id"), m = (r) => new Map(r.map((x) => [x.id, round3(x.q)]));
    return {
        stock: m(db().all(`SELECT b.item_id AS id, SUM(b.qty) AS q FROM batches b WHERE ${l.sql} AND b.is_placeholder = 0 AND b.qty > 0 AND (b.expiry_date IS NULL OR b.expiry_date >= ?) AND NOT ${heldSql("b")} GROUP BY 1`, [...l.params, today()])),
        onOrder: m(db().all(`SELECT pl.item_id AS id, SUM(MAX(0, pl.qty - pl.received_qty)) AS q FROM purchase_order_lines pl JOIN purchase_orders p ON p.id = pl.po_id WHERE ${o.sql} AND p.status IN ('sent', 'partial') GROUP BY 1`, o.params)),
    };
}
/** The latest price an item was received at, else what it cost on its last invoice. */
const PRICE = `COALESCE(i.unit_price, (SELECT x.unit_cost FROM supplier_invoice_lines x JOIN supplier_invoices v ON v.id = x.invoice_id WHERE x.item_id = i.id AND v.voided_at IS NULL ORDER BY v.dated DESC, x.id DESC LIMIT 1))`;
/** What a new version is made from. `from` moves up to the first dispense on record: days before it would halve the use. */
export function draw(s, asked, to) {
    const l = locSql(s, "d.location_id");
    const first = db().get(`SELECT MIN(d.at) AS at FROM dispenses d WHERE ${l.sql}`, l.params)?.at?.slice(0, 10);
    const from = first && first > asked ? first : asked;
    const days = first && from <= to ? dayCount(from, to) : 0;
    if (days < MIN_DAYS)
        throw bad(`There are only ${Math.max(0, days)} days of dispensing on record in this period: choose one with ${MIN_DAYS} days or more`);
    const NET = "CASE WHEN d.type = 'return' THEN -d.qty ELSE d.qty END", range = [`${from}T00:00:00`, `${to}T23:59:59`];
    const used = db().all(`SELECT d.item_id AS id, SUM(${NET}) AS q, i.active, i.ven, ${PRICE} AS price FROM dispenses d JOIN items i ON i.id = d.item_id WHERE ${l.sql} AND d.at >= ? AND d.at <= ? GROUP BY 1 HAVING q > 0.0005`, [...l.params, ...range]);
    // the days without stock, and what was given meanwhile (from temporary stock)
    const outs = new Map(), k = (i, p) => `${i}|${p}`;
    for (const e of stockOutsOf(s, from, to).events)
        (outs.get(k(e.itemId, e.locationId)) ?? outs.set(k(e.itemId, e.locationId), []).get(k(e.itemId, e.locationId))).push(e);
    const outItems = [...new Set([...outs.keys()].map((x) => x.split("|")[0]))];
    const by = new Map();
    for (const d of db().all(`SELECT d.item_id AS id, d.location_id AS loc, d.at, ${NET} AS q FROM dispenses d WHERE ${l.sql} AND d.at >= ? AND d.at <= ? AND d.item_id IN (SELECT value FROM json_each(?))`, [...l.params, ...range, JSON.stringify(outItems)])) {
        const key = k(d.id, d.loc), r = by.get(key) ?? by.set(key, { used: 0, inStock: 0 }).get(key);
        r.used += d.q;
        if (!outs.get(key)?.some((e) => d.at > e.start && (e.end == null || d.at < e.end)))
            r.inStock += d.q;
    }
    const out = new Map();
    for (const [key, ev] of outs) {
        const id = key.split("|")[0], o = out.get(id) ?? out.set(id, { days: 0, add: 0, tooLong: false }).get(id), n = ev.reduce((x, e) => x + e.days, 0), u = by.get(key);
        o.days += n;
        if (!u || u.used <= 0.0005)
            continue;
        if (n > days * MAX_OUT_SHARE) {
            o.tooLong = true;
            continue;
        }
        const c = correctedUse(u.used, u.inStock, days, n);
        if (c != null)
            o.add += c - u.used;
    }
    const h = onHand(s), live = used.filter((r) => r.active);
    // ABC by value when most prices are known, else by quantity, with the hospital's own shares (as Clinical → ABC × VEN)
    const byValue = live.length > 0 && live.filter((r) => r.price != null).length / live.length >= 0.8;
    const val = (r) => (byValue ? r.q * (r.price ?? 0) : r.q), total = live.reduce((n, r) => n + val(r), 0), { abcA, abcB } = thresholds();
    let cum = 0;
    const items = [...live].sort((a, b) => val(b) - val(a)).map((r) => {
        const before = total ? cum / total : 0;
        cum += val(r);
        const o = out.get(r.id);
        return { itemId: r.id, used: round3(r.q), daysOut: Math.round((o?.days ?? 0) * 10) / 10, usedCorrected: o && !o.tooLong && o.add > 0.0005 ? round3(r.q + o.add) : null, tooLong: !!o?.tooLong,
            stock: h.stock.get(r.id) ?? 0, onOrder: h.onOrder.get(r.id) ?? 0, price: r.price, abc: before < abcA ? "A" : before < abcB ? "B" : "C", ven: r.ven };
    });
    return { from, days, inactive: used.length - live.length, items };
}
const PLAN = `SELECT p.id, p.year, p.version, p.location_id AS "locationId", l.name AS "locationName", p.date_from AS "from", p.date_to AS "to", p.days, p.growth_pct AS "growthPct", p.safety_months AS "safetyMonths", p.status, p.note,
  u.display_name AS "user", p.at, p.updated_at AS "updatedAt", p.approved_on AS "approvedOn", p.approved_by AS "approvedBy", a.display_name AS "approvedUser"
  FROM need_plans p LEFT JOIN locations l ON l.id = p.location_id LEFT JOIN users u ON u.id = p.user_id LEFT JOIN users a ON a.id = p.approved_user_id`;
function lines(p) {
    return db().all(`SELECT x.item_id AS "itemId", ${ITEM}, i.class, x.used, x.days_out AS "daysOut", x.used_corrected AS "usedCorrected", x.use_corrected AS "useCorrected", x.out_too_long AS "tooLong", x.stock, x.on_order AS "onOrder", x.price,
      x.abc, x.ven, x.qty AS "myQty", x.new_price AS "myPrice", x.why, u.display_name AS "changedBy"
    FROM need_plan_lines x JOIN items i ON i.id = x.item_id LEFT JOIN users u ON u.id = x.user_id WHERE x.plan_id = ?`, [p.id]).map((x) => {
        const n = needOf({ ...x, useCorrected: !!x.useCorrected, days: p.days, growthPct: p.growthPct, safetyMonths: p.safetyMonths });
        const qty = x.myQty ?? n.need, price = x.myPrice ?? x.price;
        return { ...x, useCorrected: !!x.useCorrected, tooLong: !!x.tooLong, ...n, qty, unitPrice: price, total: price == null ? null : r2(qty * price) };
    }).sort((a, b) => (b.total ?? -1) - (a.total ?? -1) || a.itemName.localeCompare(b.itemName));
}
const totalsOf = (rows) => ({ items: rows.length, toBuy: rows.filter((r) => r.qty > 0).length, value: r2(rows.reduce((n, r) => n + (r.total ?? 0), 0)),
    unpriced: rows.filter((r) => r.qty > 0 && r.unitPrice == null).length, changed: rows.filter((r) => r.myQty != null || r.myPrice != null).length,
    understated: rows.filter((r) => r.usedCorrected != null && !r.useCorrected).length, outTooLong: rows.filter((r) => r.tooLong).length });
function own(req, id) { return mine(req, db().get(`${PLAN} WHERE p.id = ?`, [id]), "Version"); }
function draft(req, id) {
    const p = own(req, id);
    if (p.status !== "draft")
        throw new HttpError(409, "This version is approved and does not change: make a new version");
    return p;
}
function view(req, id) {
    const p = own(req, id), rows = lines(p);
    return { ...p, rows, totals: totalsOf(rows) };
}
const zGrowth = zNumber(z.coerce.number({ error: "Growth % must be a number" }).finite().min(-100, "Growth % cannot be below -100").max(1000, "Growth % is too large"));
const zMonths = zAmount("Months of safety stock", 0, 24);
export default async function needs(app) {
    app.get("/needs", async (req) => {
        gate(req, "annual_need");
        const every = can(req.ctx, "pharmacies.all");
        return { rows: db().all(`${PLAN} ${every ? "" : "WHERE p.location_id = ?"} ORDER BY p.year DESC, p.id DESC LIMIT 200`, every ? [] : [req.ctx.locationId]).map((p) => {
                const rows = lines(p);
                return { ...p, items: rows.length, value: r2(rows.reduce((n, r) => n + (r.total ?? 0), 0)) };
            }) };
    });
    app.get("/needs/:id", async (req) => { gate(req, "annual_need"); return view(req, parse(zId, req.params.id)); });
    /** A new version. `keepFrom`: another version whose corrections are kept while the numbers are made anew. */
    app.post("/needs", async (req) => {
        gate(req, "annual_need");
        const b = parse(z.object({ year: z.coerce.number({ error: "Choose the year" }).int().min(2020).max(2100), from: zDate, to: zPast("The last day is in the future"), growthPct: zGrowth.default(0), safetyMonths: zMonths.default(0),
            scope: z.enum(["all", "mine"]).default("mine"), note: zText(500), keepFrom: zId.optional() }), req.body);
        if (b.from > b.to)
            throw bad("The first day is after the last one");
        if (b.scope === "all" && !can(req.ctx, "pharmacies.all"))
            requirePerm(req, "pharmacies.all");
        const loc = b.scope === "all" ? null : req.ctx.locationId, kept = b.keepFrom ? own(req, b.keepFrom) : null;
        const s = draw({ all: loc == null, loc }, b.from, b.to);
        const id = db().tx(() => {
            const version = (db().get("SELECT MAX(version) AS v FROM need_plans WHERE year = ? AND location_id IS ?", [b.year, loc]).v ?? 0) + 1;
            const id = db().run("INSERT INTO need_plans(year, version, location_id, date_from, date_to, days, growth_pct, safety_months, note, user_id, at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)", [b.year, version, loc, s.from, b.to, s.days, b.growthPct, b.safetyMonths, b.note, req.ctx.userId, nowIso(), nowIso()]).lastId;
            for (const x of s.items)
                insert(id, x);
            if (kept) {
                const h = onHand({ all: loc == null, loc });
                for (const x of db().all("SELECT * FROM need_plan_lines WHERE plan_id = ? AND (qty IS NOT NULL OR new_price IS NOT NULL OR use_corrected = 1)", [kept.id])) {
                    if (!db().get("SELECT 1 FROM need_plan_lines WHERE plan_id = ? AND item_id = ?", [id, x.item_id])) {
                        if (x.qty == null)
                            continue; // no longer used, and only its price or use was changed
                        insert(id, bare(x.item_id, h));
                    }
                    db().run("UPDATE need_plan_lines SET qty = ?, new_price = ?, why = ?, user_id = ?, changed_at = ?, use_corrected = CASE WHEN used_corrected IS NULL THEN 0 ELSE ? END WHERE plan_id = ? AND item_id = ?", [x.qty, x.new_price, x.why, x.user_id, x.changed_at, x.use_corrected, id, x.item_id]);
                }
            }
            return id;
        });
        const v = view(req, id);
        audit(req, "item.need_make", "need_plan", id, { year: v.year, version: v.version, items: v.rows.length, from: v.from, to: v.to });
        return { ...v, inactive: s.inactive, asked: b.from };
    });
    /** The choices of a draft: its numbers follow. */
    app.patch("/needs/:id", async (req) => {
        gate(req, "annual_need");
        const p = draft(req, parse(zId, req.params.id));
        const b = parse(z.object({ growthPct: zGrowth.optional(), safetyMonths: zMonths.optional(), note: zText(500).optional() }).strict(), req.body);
        const n = { growthPct: b.growthPct ?? p.growthPct, safetyMonths: b.safetyMonths ?? p.safetyMonths, note: b.note === undefined ? p.note : b.note };
        db().run("UPDATE need_plans SET growth_pct = ?, safety_months = ?, note = ?, updated_at = ? WHERE id = ?", [n.growthPct, n.safetyMonths, n.note, nowIso(), p.id]);
        audit(req, "item.need_choices", "need_plan", p.id, { year: p.year, version: p.version, growth: [p.growthPct, n.growthPct], safety: [p.safetyMonths, n.safetyMonths] });
        return view(req, p.id);
    });
    /** Which use the need is made from, for some items or every one with a corrected use. */
    app.post("/needs/:id/use", async (req) => {
        gate(req, "annual_need");
        const p = draft(req, parse(zId, req.params.id));
        const b = parse(z.object({ corrected: z.boolean(), itemIds: z.array(z.string().trim().min(1)).max(5000).optional() }), req.body);
        const n = db().run(`UPDATE need_plan_lines SET use_corrected = ? WHERE plan_id = ? AND used_corrected IS NOT NULL AND use_corrected <> ? ${b.itemIds ? "AND item_id IN (SELECT value FROM json_each(?))" : ""}`, [b.corrected ? 1 : 0, p.id, b.corrected ? 1 : 0, ...(b.itemIds ? [JSON.stringify(b.itemIds)] : [])]).changes;
        if (n) {
            db().run("UPDATE need_plans SET updated_at = ? WHERE id = ?", [nowIso(), p.id]);
            audit(req, "item.need_use", "need_plan", p.id, { year: p.year, version: p.version, corrected: b.corrected, n });
        }
        return view(req, p.id);
    });
    /** The user's own quantity or price for a line, with why; both empty: back to the worked-out need. Adds the item when the version has none of it. */
    app.put("/needs/:id/lines/:itemId", async (req) => {
        gate(req, "annual_need");
        const p = draft(req, parse(zId, req.params.id)), itemId = String(req.params.itemId);
        const b = parse(z.object({ qty: zAmount("Quantity", 0, 100_000_000).nullable(), price: zAmount("Price", 0, 10_000_000).nullable(), why: z.string().max(300).nullish() }), req.body);
        const undo = b.qty == null && b.price == null, why = undo ? null : parse(zWhy, b.why ?? "");
        itemExists(itemId);
        db().tx(() => {
            if (!db().get("SELECT 1 FROM need_plan_lines WHERE plan_id = ? AND item_id = ?", [p.id, itemId])) {
                if (b.qty == null)
                    throw bad("Write the quantity to buy");
                insert(p.id, bare(itemId, onHand({ all: p.locationId == null, loc: p.locationId })));
            }
            db().run("UPDATE need_plan_lines SET qty = ?, new_price = ?, why = ?, user_id = ?, changed_at = ? WHERE plan_id = ? AND item_id = ?", [b.qty == null ? null : round3(b.qty), b.price, why, undo ? null : req.ctx.userId, undo ? null : nowIso(), p.id, itemId]);
            // an item the user added and took back leaves the version
            if (undo)
                db().run("DELETE FROM need_plan_lines WHERE plan_id = ? AND item_id = ? AND used = 0", [p.id, itemId]);
            db().run("UPDATE need_plans SET updated_at = ? WHERE id = ?", [nowIso(), p.id]);
        });
        audit(req, undo ? "item.need_line_undo" : "item.need_line", "item", itemId, { planId: p.id, year: p.year, version: p.version, ...(undo ? {} : { qty: b.qty, price: b.price, reason: why }) });
        return view(req, p.id);
    });
    app.post("/needs/:id/approve", async (req) => {
        gate(req, "annual_need", "pharmacies.all");
        const p = draft(req, parse(zId, req.params.id));
        const b = parse(z.object({ approvedOn: zPast("The approval date is in the future"), approvedBy: z.string({ error: "Write who approved it" }).trim().min(3, "Write who approved it").max(200), note: zText(500) }), req.body);
        if (!lines(p).some((x) => x.qty > 0))
            throw bad("There is nothing to buy in this version");
        db().run("UPDATE need_plans SET status = 'approved', approved_on = ?, approved_by = ?, approved_user_id = ?, approved_at = ?, note = COALESCE(?, note), updated_at = ? WHERE id = ?", [b.approvedOn, b.approvedBy, req.ctx.userId, nowIso(), b.note, nowIso(), p.id]);
        audit(req, "item.need_approve", "need_plan", p.id, { year: p.year, version: p.version, approvedOn: b.approvedOn, approvedBy: b.approvedBy });
        return view(req, p.id);
    });
    app.delete("/needs/:id", async (req) => {
        gate(req, "annual_need");
        const p = draft(req, parse(zId, req.params.id));
        db().run("DELETE FROM need_plans WHERE id = ?", [p.id]);
        audit(req, "item.need_delete", "need_plan", p.id, { year: p.year, version: p.version });
        return { ok: true };
    });
}
const insert = (planId, x) => db().run("INSERT INTO need_plan_lines(plan_id, item_id, used, days_out, used_corrected, out_too_long, stock, on_order, price, abc, ven) VALUES (?,?,?,?,?,?,?,?,?,?,?)", [planId, x.itemId, x.used, x.daysOut, x.usedCorrected, x.tooLong ? 1 : 0, x.stock, x.onOrder, x.price, x.abc, x.ven]);
/** An item with no use on record, added by hand. */
function bare(itemId, h) {
    const i = db().get(`SELECT i.ven, ${PRICE} AS price FROM items i WHERE i.id = ?`, [itemId]);
    return { itemId, used: 0, daysOut: 0, usedCorrected: null, tooLong: false, stock: h.stock.get(itemId) ?? 0, onOrder: h.onOrder.get(itemId) ?? 0, price: i.price, abc: null, ven: i.ven };
}
