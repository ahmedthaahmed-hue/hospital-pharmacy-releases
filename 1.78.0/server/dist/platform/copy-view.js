/** Table names, as SQLite lists them (its own tables left out). */
export const tablesOf = (c) => c.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").pluck().all();
/**
 * Rows of the main server's own, never in a copy:
 * - PCs' credentials, sign-ins and sync bookkeeping. No sessions at all: the PC keeps its own sign-ins across copies,
 *   and a main-server session (an admin's working as this pharmacy, say) would be a live sign-in to the main server for
 *   anyone who can read this PC's copy;
 * - press_ids: the answers kept for presses sent again (platform/press.ts) can name patients;
 * - fleet_hospitals: on the owner's server, the hospitals' keys and reports (platform/fleet.ts);
 * - (1.77) table_edits, table_views: Tables is on the main server only, and its history holds deleted records whole;
 * - (1.78) care_days, error_log: how the main server itself does (modules/care).
 */
const SERVER_ONLY = ["nodes", "applied_ops", "replay_ids", "id_aliases", "sync_issues", "sessions", "phone_devices", "press_ids", "fleet_hospitals", "table_edits", "table_views", "care_days", "error_log"];
/**
 * Keys of schema_meta that never leave the main server: the fleet report's key (it signs this hospital's reports to the
 * owner); the online assistant's API key (modules/ai/); (1.71) the online backup's secret (modules/admin/offsite.ts);
 * (1.71) the main server's TLS certificate with its private key and its id (platform/server-move.ts: with the key a PC's
 * copy could answer its PCs as the main server); its keys for its phones and for an in-app relay (platform/phone.ts,
 * relay.ts: with them a PC's copy could answer the hospital's phones, or poll the relay, as the main server); (1.76)
 * the standby server's (platform/standby.ts, reign.ts: which PC it is, where it answers, its machine code and a
 * take-over's record: no key is among them, but which PC holds the whole hospital is not for every counter to know); and
 * whether node.json is sealed, which is each PC's own (platform/node-config.ts). (1.78) The end of its licence, kept
 * for a restore (platform/licence.ts), stays too.
 */
const SECRET_META = `key LIKE 'fleet_%' OR key LIKE 'phone_key_%' OR key LIKE 'relay_key_%' OR key LIKE 'licence_grace_end:%' OR key LIKE 'licence_term%'
  OR key IN ('ai_api_key', 'offsite_backup_secret', 'server_identity', 'node_secrets_sealed', 'standby', 'standby_report', 'took_over', 'reign')`;
/**
 * Works out the view on `c` (the live database, or a fresh copy of it that nothing has been removed from yet). The sets
 * it needs go into temporary tables of that connection: call dropCopyView when done. The rules hold before and after
 * other tables' rows were removed, so the whole copy can apply them in any order.
 *
 * With a pharmacy (plan.locationId not undefined): the password hashes of users pinned to another pharmacy than the PC's
 * go (their work there could never be applied, see hub.ts internalCtx, so the PC has no reason to hold what an offline
 * guesser could use). PINs, badges and two-step secrets stay only for the PC's own staff: a lost PC must not give anyone
 * an administrator's codes, and a 4-digit PIN falls to offline guessing; an administrator (or anyone working across
 * pharmacies) unlocks there with the password, and signs in with two-step on the main server.
 */
export function copyView(c, plan) {
    const view = new Map();
    for (const t of SERVER_ONLY)
        view.set(t, { keep: "0" });
    view.set("schema_meta", { keep: `(${SECRET_META}) IS NOT TRUE` });
    dropCopyView(c);
    if (plan.locationId !== undefined) {
        const loc = location(plan.locationId);
        fill(c, "hps_anywhere", "INTEGER", "SELECT value FROM json_each(?)", JSON.stringify(plan.anywhere));
        fill(c, "hps_keep", "INTEGER", "SELECT value FROM json_each(?)", JSON.stringify(plan.keep));
        const own = (col) => `CASE WHEN id IN (SELECT id FROM temp.hps_keep) THEN ${col} END`;
        view.set("users", { set: {
                password_hash: `CASE WHEN location_id IS NOT NULL AND location_id IS NOT ${loc} AND id NOT IN (SELECT id FROM temp.hps_anywhere) THEN '!' ELSE password_hash END`,
                totp_secret: own("totp_secret"), totp_recovery: own("totp_recovery"), pin_hash: own("pin_hash"), badge_code: own("badge_code"),
            } });
        if (plan.trim)
            for (const [t, r] of trimRules(c, plan.locationId))
                view.set(t, r);
    }
    const have = new Set(tablesOf(c));
    for (const t of [...view.keys()])
        if (!have.has(t))
            view.delete(t);
    return view;
}
const TEMP = ["hps_anywhere", "hps_keep", "hps_gone", "hps_gone_orders", "hps_orders", "hps_gone_recs", "hps_gone_adr", "hps_gone_errors", "hps_gone_questions", "hps_gone_preps"];
export function dropCopyView(c) { for (const t of TEMP)
    c.exec(`DROP TABLE IF EXISTS temp.${t}`); }
const location = (id) => {
    if (id !== null && !Number.isSafeInteger(id))
        throw new Error("Not a pharmacy id");
    return id === null ? "NULL" : String(id);
};
/** A set of ids kept beside the database, looked up by its primary key. */
function fill(c, name, type, select, ...params) {
    c.exec(`CREATE TEMP TABLE ${name}(id ${type} PRIMARY KEY)`);
    c.prepare(`INSERT OR IGNORE INTO temp.${name}(id) SELECT * FROM (${select}) WHERE 1`).run(...params);
}
/**
 * A pharmacy PC's copy keeps only its own pharmacy's patients (release 1.8, setting sync.trim_copies): a lost or stolen
 * PC then holds no other pharmacy's patients. Other pharmacies' patients go with their orders, allergies, alerts and
 * interventions; their dispensing and walk-in tickets stay (stock, transfers and analytics need them) without the
 * patient's ID or name; the audit log keeps this pharmacy's lines (less any about those patients); other pharmacies'
 * dispensing runs and the chat between other pharmacies go. Patients with no department stay.
 */
export function trimRules(c, locationId) {
    const loc = location(locationId), have = new Set(tablesOf(c)), rules = new Map();
    fill(c, "hps_gone", "TEXT", `SELECT p.id FROM patients p JOIN departments d ON d.id = p.department_id WHERE d.location_id IS NOT ${loc} AND p.id IS NOT NULL`);
    // (IS NOT TRUE: a row with no patient at all stays)
    const kept = (col) => `(${col} IN (SELECT id FROM temp.hps_gone)) IS NOT TRUE`;
    // (as text: the audit log's entity_id is text)
    fill(c, "hps_gone_orders", "TEXT", "SELECT CAST(id AS TEXT) FROM medication_orders WHERE patient_id IN (SELECT id FROM temp.hps_gone)");
    fill(c, "hps_orders", "INTEGER", `SELECT id FROM medication_orders WHERE ${kept("patient_id")}`);
    rules.set("patients", { keep: kept("id") });
    // the audit lines about those patients and their orders go, whichever pharmacy wrote them (or none)
    rules.set("audit_log", { keep: `(location_id IS NULL OR location_id IS ${loc})
    AND ((entity = 'patient' AND entity_id IN (SELECT id FROM temp.hps_gone)) OR (entity = 'order' AND entity_id IN (SELECT id FROM temp.hps_gone_orders))) IS NOT TRUE` });
    for (const t of ["medication_orders", "patient_allergies", "interventions"])
        rules.set(t, { keep: kept("patient_id") });
    rules.set("safety_alerts", { keep: `${kept("patient_id")} AND location_id IS ${loc}` });
    // (1.74) their home-medication lists (and lines), and the stewardship decisions on their orders
    if (have.has("med_recs")) {
        fill(c, "hps_gone_recs", "INTEGER", "SELECT id FROM med_recs WHERE patient_id IN (SELECT id FROM temp.hps_gone)");
        rules.set("med_recs", { keep: kept("patient_id") });
        rules.set("med_rec_lines", { keep: "(rec_id IN (SELECT id FROM temp.hps_gone_recs)) IS NOT TRUE" });
    }
    for (const t of ["dispensed_slots", "order_edits_after_dispense", "abx_approvals", "abx_reviews"])
        rules.set(t, { keep: "(order_id NOT IN (SELECT id FROM temp.hps_orders)) IS NOT TRUE" });
    const others = (col) => `CASE WHEN location_id IS ${loc} THEN ${col} END`;
    rules.set("dispenses", { set: { patient_id: others("patient_id"), patient_name: others("patient_name") } });
    rules.set("walkin_tickets", { set: { patient_ref: others("patient_ref"), patient_name: others("patient_name") } });
    // (1.75) the reports of side effects and of medication errors are their own pharmacy's; one kept here about a patient
    // who has since moved to another pharmacy keeps no link to them
    for (const [t, lines, col, set] of [["adr_reports", "adr_medicines", "report_id", "hps_gone_adr"], ["med_errors", "med_error_items", "error_id", "hps_gone_errors"]]) {
        if (!have.has(t))
            continue;
        fill(c, set, "INTEGER", `SELECT id FROM ${t} WHERE location_id IS NOT ${loc}`);
        rules.set(t, { keep: `location_id IS ${loc}`, set: { patient_id: `CASE WHEN ${kept("patient_id")} THEN patient_id END` } });
        rules.set(lines, { keep: `(${col} IN (SELECT id FROM temp.${set})) IS NOT TRUE` });
    }
    // (1.78) shift notes, tasks and medicine questions are their own pharmacy's; one about a patient who has since moved to
    // another pharmacy keeps no link to them. (The policies, who read them and the training are the whole hospital's.)
    if (have.has("shift_notes")) {
        const own = { keep: `location_id IS ${loc}` }, unlinked = { patient_id: `CASE WHEN ${kept("patient_id")} THEN patient_id END` };
        fill(c, "hps_gone_questions", "INTEGER", `SELECT id FROM drug_questions WHERE location_id IS NOT ${loc}`);
        for (const t of ["shift_handovers", "tasks", "task_done"])
            rules.set(t, own);
        for (const t of ["shift_notes", "drug_questions"])
            rules.set(t, { ...own, set: unlinked });
        rules.set("drug_question_items", { keep: "(question_id IN (SELECT id FROM temp.hps_gone_questions)) IS NOT TRUE" });
    }
    // (1.78) so are the requests for medicines outside the formulary
    if (have.has("item_requests"))
        rules.set("item_requests", { keep: `location_id IS ${loc}`, set: { patient_id: `CASE WHEN ${kept("patient_id")} THEN patient_id END` } });
    // (1.78) their lab results; and the IV preparations of other pharmacies (a preparation kept here for a patient who has
    // since moved to another pharmacy keeps no link to them)
    for (const t of ["lab_results", "lab_monitor_skips"])
        rules.set(t, { keep: kept("patient_id") });
    if (have.has("iv_preps")) {
        fill(c, "hps_gone_preps", "INTEGER", `SELECT id FROM iv_preps WHERE location_id IS NOT ${loc}`);
        rules.set("iv_preps", { keep: `location_id IS ${loc}`, set: { patient_id: `CASE WHEN ${kept("patient_id")} THEN patient_id END` } });
        for (const t of ["iv_prep_lines", "iv_prep_outcomes"])
            rules.set(t, { keep: "(prep_id IN (SELECT id FROM temp.hps_gone_preps)) IS NOT TRUE" });
    }
    // (1.74) stock owed names the patient a pharmacy PC gave to: another pharmacy's is not this PC's to see
    rules.set("stock_owed", { keep: `location_id IS ${loc}` });
    // other pharmacies' runs hold their printed labels (patient names); their chat, between themselves, is theirs
    rules.set("dispense_runs", { keep: `location_id IS ${loc}` });
    rules.set("chat_messages", { keep: `to_location_id IS NULL OR to_location_id IS ${loc} OR from_location_id IS ${loc}` });
    // what the hospital system sent about patients who are not kept here (or not admitted anywhere yet)
    rules.set("his_messages", { keep: `patient_id IN (SELECT id FROM patients) AND ${kept("patient_id")}` });
    return rules;
}
/** Removes and blanks, in a copy of the database, what the rules leave out. (Foreign keys must be off.) */
export function applyRules(c, rules) {
    const have = new Set(tablesOf(c));
    for (const [t, r] of rules) {
        if (!have.has(t))
            continue;
        if (r.keep !== undefined)
            c.exec(`DELETE FROM "${t}" WHERE (${r.keep}) IS NOT TRUE`);
        // (every expression reads the row as it was: SQLite works them all out before writing any)
        if (r.set)
            c.exec(`UPDATE "${t}" SET ${Object.entries(r.set).map(([k, x]) => `"${k}" = ${x}`).join(", ")}
      WHERE ${Object.entries(r.set).map(([k, x]) => `"${k}" IS NOT (${x})`).join(" OR ")}`);
    }
}
