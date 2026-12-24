import { z } from "zod";
import { db } from "../../db/index.js";
import { HttpError, audit, bad, parse, requirePerm } from "../../lib/http.js";
import { newRunId, now as clockNow, nowIso, toLocalDate } from "../../lib/time.js";
import { assertLocalDepartment, findPatient, isChildFromDob, patientInLocation, patientView } from "./scope.js";
const ARABIC_DIGITS = "٠١٢٣٤٥٦٧٨٩";
export const arabicNumber = (n) => String(n).replace(/\d/g, (d) => ARABIC_DIGITS[Number(d)]);
/** "مجهول ١" or "مجهول ١ - حادث طريق". */
export const unknownName = (n, description) => `مجهول ${arabicNumber(n)}${description ? ` - ${description}` : ""}`;
/**
 * Every table that holds a patient's ID (checked against the schema and the migrations): the orders, allergies and
 * interventions refer to patients(id); dispenses (also returns), the safety alert log and the hospital system's messages
 * keep the ID as text. (1.68) A walk-in ticket written to the unknown patient's temporary ID (its free-text patient
 * reference) moves too, with the real name; a daily run's saved list is history and keeps the ID it printed. (1.74) The
 * home-medication lists of medication reconciliation (med_recs) too, and (1.75) the reports of side effects and errors.
 * (1.77) And the controlled medicines wasted (the narcotic register names the patient) and the stock owed, which kept the
 * temporary ID. (1.78) And the requests for medicines outside the formulary, lab results, monitoring left out, and IV preparations; the
 * creatinine goes with its results.
 */
export const PATIENT_TABLES = ["medication_orders", "patient_allergies", "interventions", "dispenses", "safety_alerts", "his_messages", "med_recs", "adr_reports", "med_errors",
    "cd_waste", "stock_owed", "shift_notes", "drug_questions", "item_requests",
    "lab_results", "lab_monitor_skips", "iv_preps"];
/** The lowest number no unknown patient has now (active or not): numbers are freed when a patient is identified. */
function nextNumber(d) {
    const used = new Set(d.all("SELECT unidentified AS n FROM patients WHERE unidentified IS NOT NULL").map((r) => r.n));
    let n = 1;
    while (used.has(n))
        n++;
    return n;
}
/** A date of birth that gives the estimated age today (the age is all that is known; children's dose limits use it). */
function dobForAge(age) {
    const today = toLocalDate(clockNow());
    const [y, m, d] = today.split("-");
    return `${Number(y) - age}-${m}-${m === "02" && d === "29" ? "28" : d}`;
}
const unknownSchema = z.object({
    departmentId: z.coerce.number().int().positive("Choose the department"),
    sex: z.enum(["M", "F"], { message: "Choose male or female" }).nullish().transform((v) => v ?? null),
    ageYears: z.preprocess((v) => (v === "" || v == null ? null : Number(v)), z.number({ message: "Age must be a number" }).int("Age must be whole years").min(0, "Age looks wrong").max(120, "Age looks wrong").nullable()).optional(),
    description: z.string().trim().max(60, "Keep the description short (60 letters at most)").nullish().transform((v) => v || null),
});
const identifySchema = z.object({
    id: z.string().trim().min(1, "Patient ID is required").max(30, "Patient ID is too long"),
    name: z.string().trim().max(200).nullish().transform((v) => v || null),
    /** The real patient is registered already: merge the unknown patient's records into theirs (asked first). */
    merge: z.boolean().optional(),
});
/** Moves every record of patient `from` to patient `to`; returns how many rows of each kind moved. */
export function moveRecords(d, from, to, toName) {
    const moved = {};
    for (const t of PATIENT_TABLES) {
        const set = t === "dispenses" ? "patient_id = ?, patient_name = ?" : "patient_id = ?";
        const params = t === "dispenses" ? [to, toName, from] : [to, from];
        moved[t] = d.run(`UPDATE ${t} SET ${set} WHERE patient_id = ?`, params).changes;
    }
    moved.walkin_tickets = d.run("UPDATE walkin_tickets SET patient_ref = ?, patient_name = ? WHERE patient_ref = ?", [to, toName, from]).changes;
    return moved;
}
/** "has" with any allergy recorded, back to unknown when none is (as the allergy routes keep it). */
function syncAllergyStatus(d, id) {
    const has = !!d.get("SELECT 1 FROM patient_allergies WHERE patient_id = ? AND active = 1", [id]);
    d.run("UPDATE patients SET allergy_status = CASE WHEN ? THEN 'has' WHEN allergy_status = 'has' THEN 'unknown' ELSE allergy_status END WHERE id = ?", [has ? 1 : 0, id]);
}
export function unknownPatientRoutes(app) {
    /** Register an unknown patient: only the department is needed. */
    app.post("/unknown", async (req) => {
        requirePerm(req, "patients");
        const b = parse(unknownSchema, req.body);
        const d = db();
        assertLocalDepartment(d, b.departmentId, req.ctx.locationId);
        const created = d.tx(() => {
            let id = "";
            for (let i = 0; i < 5 && (!id || findPatient(d, id)); i++)
                id = `UNK-${newRunId().replace(/-/g, "").slice(0, 8).toUpperCase()}`;
            if (findPatient(d, id))
                throw new HttpError(409, "Could not make a temporary ID — try again");
            const n = nextNumber(d);
            const dob = b.ageYears != null ? dobForAge(b.ageYears) : null;
            const now = nowIso();
            d.run(`INSERT INTO patients(id, name, department_id, dob, is_child, active, created_at, updated_at, sex, allergy_status, unidentified)
             VALUES (?,?,?,?,?,1,?,?,?,'unknown',?)`, [id, unknownName(n, b.description), b.departmentId, dob, isChildFromDob(dob) ? 1 : 0, now, now, b.sex, n]);
            return { id, n };
        });
        // patient.create: the stay starts here (clinical "history across stays")
        audit(req, "patient.create", "patient", created.id, { departmentId: b.departmentId, unidentified: created.n, ageEstimated: b.ageYears ?? null, description: b.description });
        return patientView(findPatient(d, created.id));
    });
    /**
     * Identify an unknown patient: their real ID and name. A new ID: the patient takes it, with every record. An ID
     * already registered: with merge, the unknown patient's records join that patient's (who becomes active here, if
     * they were discharged) and the unknown record is removed; without it, 409 exists with that patient, to ask first.
     */
    app.post("/:id/identify", async (req) => identify(req));
}
async function identify(req) {
    requirePerm(req, "patients");
    const d = db();
    const p = patientInLocation(d, req.params.id, req.ctx.locationId);
    if (p.unidentified == null)
        throw new HttpError(409, "This patient is already identified");
    const b = parse(identifySchema, req.body);
    if (b.id === p.id)
        throw bad("Enter the patient's real hospital ID");
    const existing = findPatient(d, b.id);
    if (!existing) {
        if (!b.name)
            throw bad("Enter the patient's real name");
        const name = b.name;
        const moved = d.tx(() => {
            // (1.78) the pregnancy, the bed and — with their lab results, below — the creatinine used to be left behind
            // a new row with the real ID, the records moved to it, then the temporary one removed (patients.id is referred to)
            d.run(`INSERT INTO patients(id, name, coverage, department_id, status, diagnosis, dob, is_child, notes, operation_id, active, created_at, updated_at,
               sex, weight_kg, weight_at, height_cm, height_at, allergy_status, pregnancy, pregnancy_at, bed, unidentified)
             SELECT ?, ?, coverage, department_id, status, diagnosis, dob, is_child, notes, operation_id, active, created_at, ?,
               sex, weight_kg, weight_at, height_cm, height_at, allergy_status, pregnancy, pregnancy_at, bed, NULL FROM patients WHERE id = ?`, [b.id, name, nowIso(), p.id]);
            const m = moveRecords(d, p.id, b.id, name);
            d.run("DELETE FROM patients WHERE id = ?", [p.id]);
            return m;
        });
        audit(req, "patient.identify", "patient", p.id, { to: b.id, name, moved });
        audit(req, "patient.identify", "patient", b.id, { from: p.id, fromName: p.name, moved });
        return { patient: patientView(findPatient(d, b.id)), merged: false, moved };
    }
    if (existing.unidentified != null)
        throw bad("That ID belongs to another unknown patient");
    if (existing.active && existing.location_id !== req.ctx.locationId)
        throw new HttpError(409, `This patient is active in ${existing.location_name ?? "another pharmacy"} — receive them here first (Patients → New patient with their ID offers Transfer), then identify`, { code: "active_elsewhere" });
    if (!b.merge)
        throw new HttpError(409, "This ID belongs to a registered patient", { code: "exists", patient: patientView(existing) });
    const target = existing;
    const wasActive = !!target.active;
    const moved = d.tx(() => {
        // the same allergy recorded on both: one is kept (the real patient's)
        d.run(`UPDATE patient_allergies SET active = 0, updated_at = ? WHERE patient_id = ? AND active = 1 AND EXISTS (
             SELECT 1 FROM patient_allergies x WHERE x.patient_id = ? AND x.active = 1 AND x.kind = patient_allergies.kind AND x.value = patient_allergies.value COLLATE NOCASE)`, [nowIso(), p.id, target.id]);
        const m = moveRecords(d, p.id, target.id, target.name);
        // what the emergency team measured, where the record has nothing; the department is where the patient is now (an
        // unknown patient discharged before being identified leaves the real patient's stay as it was)
        const here = p.active ? 1 : 0;
        d.run(`UPDATE patients SET active = CASE WHEN ${here} THEN 1 ELSE active END, department_id = CASE WHEN ${here} THEN ? ELSE department_id END, is_child = ?, updated_at = ?,
             sex = COALESCE(sex, ?), weight_kg = COALESCE(weight_kg, ?), weight_at = CASE WHEN weight_kg IS NULL THEN ? ELSE weight_at END,
             height_cm = COALESCE(height_cm, ?), height_at = CASE WHEN height_cm IS NULL THEN ? ELSE height_at END,
             notes = CASE WHEN ? IS NULL OR instr(COALESCE(notes, ''), ?) > 0 THEN notes WHEN notes IS NULL OR notes = '' THEN ? ELSE notes || char(10) || ? END
           WHERE id = ?`, [p.department_id, isChildFromDob(target.dob) ? 1 : 0, nowIso(), p.sex ?? null, p.weight_kg ?? null, p.weight_at ?? null, p.height_cm ?? null, p.height_at ?? null,
            p.notes, p.notes, p.notes, p.notes, target.id]);
        // (1.78) and the pregnancy and the bed, which were lost (the creatinine is the latest of both: their results moved)
        d.run("UPDATE patients SET pregnancy_at = CASE WHEN pregnancy IS NULL THEN ? ELSE pregnancy_at END, pregnancy = COALESCE(pregnancy, ?), bed = CASE WHEN ? THEN COALESCE(?, bed) ELSE bed END WHERE id = ?", [p.pregnancy_at ?? null, p.pregnancy ?? null, here, p.bed ?? null, target.id]);
        if (target.allergy_status === "unknown" && p.allergy_status === "nka")
            d.run("UPDATE patients SET allergy_status = 'nka' WHERE id = ?", [target.id]);
        syncAllergyStatus(d, target.id);
        d.run("DELETE FROM patients WHERE id = ?", [p.id]);
        return m;
    });
    audit(req, "patient.identify", "patient", p.id, { to: target.id, merged: true, moved });
    // reopened: a discharged patient back in hospital — their stay began when the unknown patient was registered (`since`,
    // clinical "history across stays")
    audit(req, "patient.merge", "patient", target.id, { from: p.id, fromName: p.name, reopened: !wasActive && !!p.active, since: p.created_at, departmentId: p.department_id, moved });
    return { patient: patientView(findPatient(d, target.id)), merged: true, moved };
}
