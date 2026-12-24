import { bad, HttpError, notFound } from "../../lib/http.js";
import { asciiDigits } from "../../lib/fold.js";
import { nowIso } from "../../lib/time.js";
import { moveRecords } from "../patients/unknown.js";
import { syncAllergies } from "./catalog.js";
import { record, shape } from "./engine.js";
const patient = (d, id) => d.get("SELECT * FROM patients WHERE id = ?", [id]);
export function renumberPatient(req, d, fromId, toId, merge, how) {
    const from = asciiDigits(fromId.trim()), to = asciiDigits(toId.trim());
    if (!to || to.length > 30)
        throw bad("Enter the right patient number (at most 30 characters)");
    if (from === to)
        throw bad("This is the number the patient already has");
    return d.tx(() => {
        const p = patient(d, from);
        if (!p)
            throw notFound("Patient");
        const t = patient(d, to), warnings = [];
        if (t && !merge)
            throw new HttpError(409, "Another patient has this number: merge the two only if they are the same person", { code: "exists", patient: { id: t.id, name: t.name } });
        if (t && t.unidentified != null)
            throw bad("That number belongs to an unknown patient: use Identify on the Patients screen");
        let moved;
        if (!t) {
            // the links to the patient hold again when the last of their records has moved, before this is saved
            d.raw.pragma("defer_foreign_keys = ON");
            d.run("UPDATE patients SET id = ?, updated_at = ? WHERE id = ?", [to, nowIso(), from]);
            moved = moveRecords(d, from, to, String(p.name));
        }
        else {
            // the same allergy on both: one is kept
            d.run(`UPDATE patient_allergies SET active = 0, updated_at = ? WHERE patient_id = ? AND active = 1 AND EXISTS (
               SELECT 1 FROM patient_allergies x WHERE x.patient_id = ? AND x.active = 1 AND x.kind = patient_allergies.kind AND x.value = patient_allergies.value COLLATE NOCASE)`, [nowIso(), from, to]);
            const both = d.get(`SELECT COUNT(*) n FROM medication_orders a WHERE a.patient_id = ? AND a.status = 'active' AND EXISTS (
        SELECT 1 FROM medication_orders b WHERE b.patient_id = ? AND b.status = 'active' AND b.item_id = a.item_id)`, [from, to]).n;
            if (both)
                warnings.push(`Medicines now ordered twice for this patient: ${both}. Stop one of each pair before the next dispensing`);
            moved = moveRecords(d, from, to, String(t.name));
            // in hospital under either number: still in hospital, in the department of the record that is
            if (p.active && !t.active)
                d.run("UPDATE patients SET active = 1, department_id = ?, bed = ? WHERE id = ?", [p.department_id, p.bed, to]);
            for (const c of ["dob", "sex", "coverage", "diagnosis", "weight_kg", "weight_at", "height_cm", "height_at", "creatinine_umol", "creatinine_at", "pregnancy", "pregnancy_at"])
                if (t[c] == null && p[c] != null)
                    d.run(`UPDATE patients SET "${c}" = ? WHERE id = ?`, [p[c], to]);
            d.run("UPDATE patients SET is_child = CASE WHEN ? IS NULL THEN ? ELSE is_child END, updated_at = ? WHERE id = ?", [t.dob, p.is_child, nowIso(), to]);
            if (t.allergy_status === "unknown" && p.allergy_status === "nka")
                d.run("UPDATE patients SET allergy_status = 'nka' WHERE id = ?", [to]);
            syncAllergies(d, to);
            d.run("DELETE FROM patients WHERE id = ?", [from]);
        }
        // what was corrected here before stays with the patient
        d.run("UPDATE table_edits SET record = ? WHERE tbl = 'patients' AND record = ?", [to, from]);
        const s = shape(d, "patients"), name = String((t ?? p).name);
        const edit = record(req, d, s, { key: to, name, action: "renumber", changes: [{ col: "id", label: "Patient number", b: from, a: to }], undo: { from, to, merged: !!t }, ...how });
        const LABEL = { medication_orders: "Medication orders", patient_allergies: "Allergies", interventions: "Interventions", dispenses: "Dispensing", safety_alerts: "Safety warnings shown",
            his_messages: "Hospital system messages", med_recs: "Home medicines reviews", adr_reports: "Side-effect reports", med_errors: "Medication errors", cd_waste: "Controlled medicine waste", stock_owed: "Stock owed", shift_notes: "Shift notes", drug_questions: "Medicine questions", walkin_tickets: "Walk-in prescriptions", item_requests: "Medicine requests", lab_results: "Lab results", lab_monitor_skips: "Monitoring left out", iv_preps: "IV preparations" };
        return { edit, warnings, moved: Object.entries(moved).filter(([, n]) => n > 0).map(([t2, count]) => ({ label: LABEL[t2] ?? "Other records", count })) };
    });
}
