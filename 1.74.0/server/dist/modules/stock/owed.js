import { HttpError, bad } from "../../lib/http.js";
import { round3 } from "../../core/schedule.js";
import { nowIso } from "../../lib/time.js";
import { move } from "./service.js";
/** Open stock owed at a pharmacy, oldest first. */
export function openOwed(d, locationId) {
    return d.all(`SELECT o.id, o.at, o.item_id AS itemId, COALESCE(i.selection_name, i.name, o.item_id) AS itemName, i.unit, o.batch_id AS batchId,
       b.batch_no AS batchNo, b.expiry_date AS expiry, b.is_placeholder AS placeholder, o.qty, o.patient_id AS patientId,
       (SELECT x.patient_name FROM dispenses x WHERE x.id = o.dispense_id) AS patientName, n.name AS pcName, u.display_name AS userName
     FROM stock_owed o JOIN batches b ON b.id = o.batch_id LEFT JOIN items i ON i.id = o.item_id
       LEFT JOIN nodes n ON n.id = o.node_id LEFT JOIN users u ON u.id = o.user_id
     WHERE o.location_id = ? AND o.resolved_at IS NULL ORDER BY o.at, o.id LIMIT 500`, [locationId])
        .map((r) => ({ ...r, qty: round3(r.qty), placeholder: !!r.placeholder }));
}
/**
 * The units given offline came from a delivery entered since (or late): the stock owed added them to the ledger, and
 * the receipt adds them again, so they are taken back from the batch the receipt went into. Must be that item's batch at
 * that pharmacy, holding at least the quantity owed.
 */
export function settleByReceipt(d, id, locationId, batchId, userId) {
    return d.tx(() => {
        const o = d.get("SELECT item_id, qty, resolved_at, location_id FROM stock_owed WHERE id = ?", [id]);
        if (!o || o.location_id !== locationId)
            throw new HttpError(404, "Stock owed not found");
        if (o.resolved_at)
            throw new HttpError(409, "This stock owed is already settled");
        const b = d.get("SELECT item_id, location_id, qty, is_placeholder, batch_no FROM batches WHERE id = ?", [batchId]);
        if (!b || b.item_id !== o.item_id || b.location_id !== locationId || b.is_placeholder)
            throw bad("Choose a received batch of this item in this pharmacy");
        if (b.qty + 1e-9 < o.qty)
            throw bad(`Batch ${b.batch_no} holds ${round3(b.qty)}: less than the ${round3(o.qty)} owed — count the item instead`);
        const now = nowIso();
        move(d, batchId, "adjust", -o.qty, userId, `Stock owed settled: the units given offline came from this receipt`, now, `owed:${id}`);
        d.run("UPDATE stock_owed SET resolved_at = ?, resolved_by = ?, resolution = 'receipt', resolution_note = ? WHERE id = ?", [now, userId, `batch ${b.batch_no}`, id]);
        return { id, batchId, qty: round3(o.qty) };
    });
}
