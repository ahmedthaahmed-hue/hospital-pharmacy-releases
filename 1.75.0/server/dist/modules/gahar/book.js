import { z } from "zod";
import { db } from "../../db/index.js";
import { bad, notFound, parse, zDate } from "../../lib/http.js";
import { addDays, now as clockNow, parseLocal, toLocalDate } from "../../lib/time.js";
import { round3 } from "../../core/schedule.js";
import { allow } from "./gate.js";
function whatOf(r) {
    const inn = r.qty_delta > 0;
    if (r.kind === "import")
        return "opening_stock";
    if (r.kind === "receive")
        return "received";
    if (r.kind === "transfer")
        return inn ? "transfer_in" : "transfer_out";
    if (r.kind === "supplier_return")
        return "supplier_return";
    if (r.kind === "return")
        return "returned";
    if (r.kind === "dispense")
        return r.d_type === "cart" ? "cart" : r.walkin_ticket_id ? "walkin" : "patient";
    if (r.waste_id)
        return "waste";
    if (String(r.ref ?? "").startsWith("destruction:"))
        return "destroyed";
    if (r.kind === "adjust" && !inn && r.reason && r.reason !== "count")
        return "written_off";
    return r.kind === "adjust" ? "count" : "other";
}
const has = (d, table) => !!d.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", [table]);
/** The book of one pharmacy for a period: each controlled item that was in the cupboard or moved. */
export function narcoticBook(d, loc, from, to, itemId) {
    const items = d.all(`SELECT i.id, i.name, i.selection_name, i.active_ingredient, i.strength, i.strength_unit, i.form, i.unit, i.controlled, i.custody_page FROM items i
     WHERE i.controlled IS NOT NULL ${itemId ? "AND i.id = ?" : ""} ORDER BY i.controlled, i.custody_page IS NULL, i.custody_page, i.name COLLATE NOCASE`, itemId ? [itemId] : []);
    const out = [];
    for (const i of items) {
        const opening = round3(d.get(`SELECT COALESCE(SUM(m.qty_delta),0) q FROM stock_movements m JOIN batches b ON b.id = m.batch_id
      WHERE b.item_id = ? AND b.location_id = ? AND b.is_placeholder = 0 AND m.at < ?`, [i.id, loc, from]).q);
        const rows = d.all(`SELECT m.id, m.at, m.kind, m.qty_delta, m.note, m.ref, m.reason, b.batch_no, b.expiry_date, u.display_name AS "user",
         x.type AS d_type, x.order_id, x.walkin_ticket_id, COALESCE(x.patient_id, cw.patient_id) AS patient_id, COALESCE(p.name, x.patient_name, wp.name) AS patient_name,
         COALESCE(p.dob, wp.dob) AS dob, COALESCE(dp.name, wdp.name) AS department, cw.id AS waste_id, cw.reason AS waste_reason,
         COALESCE(ww.display_name, xw.display_name, drw.display_name) AS witness,
         s.name AS supplier, COALESCE(s.address, s.phone) AS supplier_address, po.id AS po_id, sup.name AS back_to, sup.address AS back_address,
         tf.name AS from_pharmacy, tt.name AS to_pharmacy
         ${has(d, "his_messages") ? `, (SELECT json_extract(h.data, '$.prescriber') FROM his_messages h WHERE h.order_id = x.order_id AND h.kind = 'order' AND h.status = 'accepted' AND json_valid(h.data) ORDER BY h.id DESC LIMIT 1) AS prescriber` : ", NULL AS prescriber"}
       FROM stock_movements m JOIN batches b ON b.id = m.batch_id LEFT JOIN users u ON u.id = m.user_id
       LEFT JOIN dispenses x ON x.id = m.dispense_id LEFT JOIN patients p ON p.id = x.patient_id LEFT JOIN departments dp ON dp.id = p.department_id LEFT JOIN users xw ON xw.id = x.witness_id
       LEFT JOIN cd_waste cw ON m.ref = 'cd_waste:' || cw.id LEFT JOIN users ww ON ww.id = cw.witness_id LEFT JOIN patients wp ON wp.id = cw.patient_id LEFT JOIN departments wdp ON wdp.id = wp.department_id
       LEFT JOIN destruction_records dr ON m.ref = 'destruction:' || dr.id LEFT JOIN users drw ON drw.id = dr.witness_id
       LEFT JOIN purchase_orders po ON m.kind = 'receive' AND m.ref = 'po:' || po.id LEFT JOIN suppliers s ON s.id = po.supplier_id
       LEFT JOIN supplier_returns sr ON m.ref = 'supplier_return:' || sr.id LEFT JOIN suppliers sup ON sup.id = sr.supplier_id
       LEFT JOIN transfers t ON m.ref = 'transfer:' || t.id LEFT JOIN locations tf ON tf.id = t.from_location_id LEFT JOIN locations tt ON tt.id = t.to_location_id
       WHERE b.item_id = ? AND b.location_id = ? AND b.is_placeholder = 0 AND m.at >= ? AND m.at < date(?, '+1 day') AND ABS(m.qty_delta) > 0.0000001
       ORDER BY m.at, m.id`, [i.id, loc, from, to]);
        let bal = opening, inQty = 0, outQty = 0;
        const lines = rows.map((r) => {
            const what = whatOf(r), inn = r.qty_delta > 0, qty = round3(Math.abs(r.qty_delta));
            bal = round3(bal + r.qty_delta);
            if (inn)
                inQty += qty;
            else
                outQty += qty;
            const received = what === "received";
            return {
                id: r.id, at: r.at, side: inn ? "in" : "out", what, qty, balance: bal, batchNo: r.batch_no, expiry: r.expiry_date,
                party: received ? r.supplier : what === "transfer_in" ? r.from_pharmacy : what === "transfer_out" ? r.to_pharmacy : what === "supplier_return" ? r.back_to : null,
                address: received ? r.supplier_address : what === "supplier_return" ? r.back_address : null,
                invoice: received ? r.note : null,
                patientId: r.patient_id, patient: r.patient_name, dob: r.dob, department: r.department, prescriber: r.prescriber ?? null,
                orderNo: r.order_id ? String(r.order_id) : r.walkin_ticket_id ? String(r.walkin_ticket_id) : null,
                reason: r.waste_id ? r.waste_reason : r.reason, note: received ? null : r.note, user: r.user, witness: r.witness,
            };
        });
        // given from TEMP stock: no batch was on record, so it is in no balance
        const temp = round3(d.get(`SELECT COALESCE(SUM(CASE WHEN x.type = 'return' THEN -x.qty ELSE x.qty END),0) q FROM dispenses x JOIN batches b ON b.id = x.batch_id
      WHERE x.item_id = ? AND x.location_id = ? AND b.is_placeholder = 1 AND x.at >= ? AND x.at < date(?, '+1 day')`, [i.id, loc, from, to]).q);
        if (!itemId && !lines.length && Math.abs(opening) < 0.0005 && !temp)
            continue;
        out.push({ itemId: i.id, name: i.name, selectionName: i.selection_name, ingredient: i.active_ingredient, strength: i.strength, strengthUnit: i.strength_unit, form: i.form, unit: i.unit,
            controlled: i.controlled, page: i.custody_page, opening, in: round3(inQty), out: round3(outQty), closing: bal, lines, tempGiven: temp });
    }
    return out;
}
export default async function book(app) {
    const zQ = z.object({ from: zDate.optional(), to: zDate.optional(), itemId: z.string().trim().max(40).optional() });
    app.get("/narcotic-book", async (req) => {
        allow(req, "controlled", "reports", "records");
        const q = parse(zQ, req.query);
        const to = q.to ?? toLocalDate(clockNow()), from = q.from ?? toLocalDate(addDays(parseLocal(to), -29));
        if (from > to)
            throw bad("The start of the period is after its end");
        if ((parseLocal(to).getTime() - parseLocal(from).getTime()) / 86_400_000 > 366)
            throw bad("Choose a period of a year at most");
        const items = narcoticBook(db(), req.ctx.locationId, from, to, q.itemId);
        if (q.itemId && !items.length)
            throw notFound("Item");
        return { from, to, pharmacy: db().get("SELECT name FROM locations WHERE id = ?", [req.ctx.locationId]).name, items };
    });
    /** Article 23: received, given out and remaining of each item, for a half-year (or any period). */
    app.get("/narcotic-statement", async (req) => {
        allow(req, "controlled", "reports", "records");
        const q = parse(z.object({ from: zDate, to: zDate }), req.query);
        if (q.from > q.to)
            throw bad("The start of the period is after its end");
        const sum = (i, ...w) => round3(i.lines.filter((l) => w.includes(l.what)).reduce((n, l) => n + (l.side === "in" ? l.qty : -l.qty), 0));
        return { from: q.from, to: q.to, pharmacy: db().get("SELECT name FROM locations WHERE id = ?", [req.ctx.locationId]).name,
            rows: narcoticBook(db(), req.ctx.locationId, q.from, q.to).map((i) => {
                const received = sum(i, "received", "opening_stock"), dispensed = -sum(i, "patient", "walkin", "cart", "returned"), destroyed = -sum(i, "waste", "destroyed", "written_off");
                return { itemId: i.itemId, name: i.name, selectionName: i.selectionName, strength: i.strength, strengthUnit: i.strengthUnit, form: i.form, unit: i.unit, controlled: i.controlled, page: i.page,
                    opening: i.opening, received, dispensed: round3(dispensed), destroyed: round3(destroyed),
                    // transfers, supplier returns and counts, as one figure with its sign
                    other: round3(i.closing - i.opening - received + dispensed + destroyed), closing: i.closing };
            }) };
    });
}
