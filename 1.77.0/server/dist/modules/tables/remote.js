import { db } from "../../db/index.js";
import { featureOn } from "../../core/feature-gate.js";
import { nowIso } from "../../lib/time.js";
import { HttpError } from "../../lib/http.js";
const KEY = "tables_patients_until";
/** Until when patients' tables are open to the owner's remote access; null when they are not. */
export function patientsUntil() {
    const v = db().get("SELECT value FROM schema_meta WHERE key = ?", [KEY])?.value;
    return v && v > nowIso() && featureOn("table_editor") ? v : null;
}
export function setPatientsUntil(v) {
    if (v)
        db().run("INSERT OR REPLACE INTO schema_meta(key, value) VALUES (?, ?)", [KEY, v]);
    else
        db().run("DELETE FROM schema_meta WHERE key = ?", [KEY]);
}
/** Whether this session is kept out of the tables that name patients. */
export const patientsClosed = (req) => !!req.ctx.remote && !patientsUntil();
export const closedError = () => new HttpError(403, "This table names patients: the hospital's administrator can open it to you for a time, in Admin → Tables at the hospital", { code: "patients_closed" });
/** An answer of this screen's routes, which owner-remote.ts lets through with a patient in it while they are open. */
export const isTablesPath = (url) => /^\/api\/admin\/tables(\/|\?|$)/.test(url);
