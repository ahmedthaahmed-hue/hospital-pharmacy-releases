import { addDays, parseLocal, toLocalDate } from "../../lib/time.js";
// (the hospital system's admissions and discharges too, his/apply.ts; a transfer that brought a discharged patient back)
// (an unknown emergency patient merged into a discharged one: their stay began when the unknown patient was registered)
const EVENTS_SQL = `SELECT entity_id AS pid, at, action, CASE WHEN action = 'patient.merge' THEN json_extract(details, '$.since') END AS since FROM audit_log
  WHERE entity = 'patient' AND entity_id IN (%IDS%) AND (action IN ('patient.create','patient.reactivate','patient.deactivate','patient.discharge','his.admit','his.discharge')
    OR (action = 'his.transfer' AND json_extract(details, '$.wasActive') = 0) OR (action = 'patient.merge' AND json_extract(details, '$.reopened') = 1)) ORDER BY entity_id, at, id`;
/** The stays of one patient from their audit events, oldest first; the current stay has no end. */
export function staysFromEvents(p, events) {
    const stays = [];
    let open = events.some((e) => e.action === "patient.create") ? null : p.created_at; // imported before the audit log
    for (const e of events) {
        if (e.action === "patient.deactivate" || e.action === "patient.discharge" || e.action === "his.discharge") {
            if (open) {
                stays.push({ from: open, to: e.at });
                open = null;
            }
        }
        else if (!open)
            open = e.since ?? e.at;
    }
    if (open || (!stays.length && p.active))
        stays.push({ from: open ?? p.created_at, to: p.active ? null : p.updated_at });
    return stays;
}
/** The stays of these patients (id → stays, oldest first). */
export function staysOf(d, patients) {
    const events = new Map();
    for (let i = 0; i < patients.length; i += 500) {
        const ids = patients.slice(i, i + 500).map((p) => p.id);
        for (const e of d.all(EVENTS_SQL.replace("%IDS%", ids.map(() => "?").join(",")), ids)) {
            if (!events.has(e.pid))
                events.set(e.pid, []);
            events.get(e.pid).push(e);
        }
    }
    return new Map(patients.map((p) => [p.id, staysFromEvents(p, events.get(p.id) ?? [])]));
}
/** The patient's current stay (an active patient's open stay), or null. */
export function currentStay(d, p) {
    if (!p.active)
        return null;
    const s = staysOf(d, [p]).get(p.id) ?? [];
    return s.find((x) => !x.to) ?? null;
}
/** The patients whose department is at this pharmacy (every pharmacy: null), with their department. */
export function locationPatients(d, locationId) {
    return d.all(`SELECT p.id, p.created_at, p.updated_at, p.active, p.department_id, dp.name AS department FROM patients p JOIN departments dp ON dp.id = p.department_id
     ${locationId == null ? "" : "WHERE dp.location_id = ?"}`, locationId == null ? [] : [locationId]);
}
/**
 * The calendar days of [from, to] (dates, both included) on which the patient was in hospital at any time ("days
 * present", as NHSN counts the denominator of antimicrobial use): each stay's days from its admission date to its
 * discharge date (or today), a day two stays share counted once. Today is the latest day counted.
 */
export function daysPresent(stays, from, to, today) {
    const out = new Set();
    const last = to < today ? to : today;
    for (const s of stays) {
        const a = s.from.slice(0, 10) > from ? s.from.slice(0, 10) : from;
        const b0 = (s.to ?? today).slice(0, 10);
        const b = b0 < last ? b0 : last;
        for (let t = parseLocal(a); toLocalDate(t) <= b; t = addDays(t, 1))
            out.add(toLocalDate(t));
    }
    return out;
}
