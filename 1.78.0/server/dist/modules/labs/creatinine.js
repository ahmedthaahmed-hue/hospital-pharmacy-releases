import { HttpError } from "../../lib/http.js";
import { nowIso } from "../../lib/time.js";
import { featureOn } from "../../core/feature-gate.js";
const day = (t) => (t ? t.slice(0, 10) : null);
/** The creatinine the record gets, from the one the patient form sent. */
export function creatinineOnRecord(req, d, p, b) {
    const cur = { v: p.creatinine_umol ?? null, at: p.creatinine_at ?? null };
    if (b.v === cur.v && day(b.at) === day(cur.at))
        return cur;
    const replay = req.ctx.token === "replay", on = featureOn("labs");
    if (cur.v == null || (!on && !replay))
        return b;
    if (b.v == null) {
        if (on && !replay)
            throw new HttpError(409, "The creatinine is one of the patient's lab results: remove a wrong one in Lab results, with the reason", { code: "lab_result" });
        return b;
    }
    if (day(b.at) >= day(cur.at))
        return b;
    // an earlier result than the latest one: a form opened before it was typed says nothing new
    if (d.get("SELECT 1 FROM lab_results WHERE patient_id = ? AND umol = ? AND substr(taken_at, 1, 10) = ? AND void_at IS NULL", [p.id, b.v, day(b.at)]))
        return cur;
    if (!replay)
        throw new HttpError(409, `The latest creatinine on record is ${cur.v} µmol/L from ${day(cur.at)}. Add an earlier result in Lab results`, { code: "lab_result" });
    // typed on a pharmacy PC while a later one was typed here: kept as the earlier result it is
    d.run(`INSERT INTO lab_results(patient_id, test_id, value, unit, umol, taken_at, time_known, source, entered_at, entered_by)
    SELECT ?, id, ?, 'µmol/L', ?, ? || 'T00:00:00', 0, 'record', ?, ? FROM lab_tests WHERE code = 'creatinine'`, [p.id, b.v, b.v, day(b.at), nowIso(), req.ctx.userId]);
    return cur;
}
/** Who wrote the creatinine the patient form just made a result (the database does not know). */
export function signRecordCreatinine(req, d, patientId, at) {
    d.run("UPDATE lab_results SET entered_by = ? WHERE patient_id = ? AND source = 'record' AND entered_by IS NULL AND entered_at = ?", [req.ctx.userId, patientId, at]);
}
