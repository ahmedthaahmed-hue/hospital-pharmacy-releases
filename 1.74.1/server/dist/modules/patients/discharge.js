import { z } from "zod";
import { db } from "../../db/index.js";
import { requireFeature } from "../../core/feature-gate.js";
import { settingBool } from "../../core/settings.js";
import { HttpError, audit, bad, parse, requirePerm, zOptStr } from "../../lib/http.js";
import { nowIso, parseLocal, toLocalIso, now as clockNow } from "../../lib/time.js";
import { findPatient, patientInLocation, patientView } from "./scope.js";
import { loadOrderRows, ordersWithSchedule } from "../orders/view.js";
export const DESTINATIONS = ["home", "transfer", "death", "against_advice"];
/**
 * Discharges a patient (inside the caller's transaction or its own): inactive, the discharge recorded, the bed freed,
 * and their active and held orders stopped (marked discharge_stopped_at) when the setting asks for it. Returns the
 * stopped orders' ids. `userId` null: the hospital system (his/apply.ts).
 */
export function dischargePatient(d, id, o) {
    return d.tx(() => {
        const p = findPatient(d, id);
        if (!p)
            throw new HttpError(404, "Patient not found");
        const stop = settingBool("patients.discharge_stops_orders");
        const stopped = stop
            ? d.all("SELECT id FROM medication_orders WHERE patient_id = ? AND status IN ('active','hold')", [id]).map((r) => r.id)
            : [];
        const now = nowIso();
        for (const oid of stopped)
            d.run("UPDATE medication_orders SET status = 'stopped', discharge_stopped_at = ?, updated_at = ? WHERE id = ?", [o.at, now, oid]);
        d.run(`UPDATE patients SET active = 0, discharged_at = ?, discharge_destination = ?, discharge_note = ?, bed = NULL, updated_at = ? WHERE id = ?`, [o.at, o.destination, o.note, now, id]);
        return { stopped, bed: p.bed ?? null };
    });
}
/** The orders the patient's last discharge stopped and that are still stopped (to review when they come back). */
export function stoppedAtDischarge(d, id) {
    const p = findPatient(d, id);
    if (!p?.discharged_at)
        return [];
    return ordersWithSchedule(d, loadOrderRows(d, "o.patient_id = ? AND o.status = 'stopped' AND o.discharge_stopped_at = ?", [id, p.discharged_at]));
}
const zAt = z.string().trim().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/, "Enter the date and time of the discharge").nullish();
export function dischargeRoutes(app) {
    /** Discharge: when, where to, a note. 409 when the patient is already inactive. */
    app.post("/:id/discharge", async (req) => {
        requirePerm(req, "patients");
        requireFeature("discharge");
        const id = req.params.id;
        const d = db();
        const p = patientInLocation(d, id, req.ctx.locationId);
        if (!p.active)
            throw new HttpError(409, "The patient is already discharged or inactive");
        const b = parse(z.object({
            at: zAt, destination: z.enum(DESTINATIONS, { message: "Choose where the patient went" }), note: zOptStr,
        }), req.body);
        const now = clockNow();
        const at = b.at ? parseLocal(b.at) : now;
        // (a discharge entered afterwards is dated when it happened; never in the future, nor before the stay began)
        if (at.getTime() > now.getTime() + 60_000)
            throw bad("The discharge cannot be dated in the future");
        if (toLocalIso(at) < String(p.created_at).slice(0, 19))
            throw bad("The discharge cannot be dated before the patient was added");
        const r = dischargePatient(d, id, { at: toLocalIso(at), destination: b.destination, note: b.note ?? null, userId: req.ctx.userId });
        audit(req, "patient.discharge", "patient", id, { at: toLocalIso(at), destination: b.destination, note: b.note ?? null, bed: r.bed, stoppedOrders: r.stopped });
        return { ...patientView(findPatient(d, id)), stoppedOrders: r.stopped.length };
    });
    /** The orders stopped by the patient's last discharge, still stopped: what to review on restore. */
    app.get("/:id/discharge-review", async (req) => {
        const p = patientInLocation(db(), req.params.id, req.ctx.locationId);
        return { patientId: p.id, dischargedAt: p.discharged_at ?? null, orders: stoppedAtDischarge(db(), p.id) };
    });
}
