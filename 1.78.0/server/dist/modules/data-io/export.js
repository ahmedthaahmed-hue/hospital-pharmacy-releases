// (1.74) Export all the data: one ZIP file with every table of the database as a CSV file, the tables' definitions
// (schema.sql) and a data dictionary (README.txt), so a hospital can take its data to another system. The database and
// its backups are encrypted SQLite that only this app opens; this is the way out, in files any program reads.
//
// Left out, always: what would let someone sign in as a user, a pharmacy PC or the server, or reach the hospital's
// online storage or the assistant's account — password, PIN and recovery-code hashes, two-step secrets, badge codes,
// session tokens, the pharmacy PCs' tokens and sync keys, and the keys kept in schema_meta (the online backup's secret,
// the assistant's API key, the server's own keys). The filter is fail-closed: a column whose name looks like a secret
// is left out unless SAFE_COLUMNS lists it, so a later migration cannot add one to the export by accident.
import { db } from "../../db/index.js";
import { nowIso } from "../../lib/time.js";
import { zipFiles } from "../../lib/zip.js";
import { appVersion } from "../../platform/version.js";
/** Tables left out, and why (said in the README). */
export const LEFT_OUT_TABLES = {
    sessions: "sign-in sessions (their tokens sign in as the user)",
    schema_meta: "the server's own keys and secrets (online backup, assistant, pharmacy PCs) and its migration record",
    sqlite_sequence: "SQLite's own counters",
    applied_ops: "the pharmacy PCs' replayed requests, as sent (bookkeeping of sync)",
    outbox: "requests waiting on a pharmacy PC to be sent (bookkeeping of sync)",
    sync_failures: "requests a pharmacy PC could not send, as sent (may hold a password being changed)",
    sync_issues: "the same, as the main server keeps them",
    press_ids: "the screens' double-press guard",
};
/** Names that look like a secret: such a column is left out unless SAFE_COLUMNS lists it. */
export const SECRET = /hash|secret|token|password|recovery|sync_key|(^|_)pin(_|$)|(^|_)key$|(^|_)code$|badge|salt|credential/i;
/** Columns whose names look like a secret but are not (table.column). */
export const SAFE_COLUMNS = new Set(["item_barcodes.code", "his_maps.code", "dispenses.scan_code", "ui_layouts.key", "order_types.code", "dispense_types.code",
    "settings.key", "roles.key", "offsite_backups.object_key"]);
/** Settings that are not the hospital's to read elsewhere (none today: secrets live in schema_meta; a guard for later). */
const SECRET_SETTING = /secret|password|token|api_?key|credential/i;
/** What a table is (the README), for the tables a hospital will look for first. */
const ABOUT = {
    locations: "The pharmacies (and the main store).",
    departments: "Departments and wards; location_id is the pharmacy that serves each one's patients.",
    users: "Staff accounts (no passwords, PINs or two-step secrets). role_id: roles.id.",
    roles: "Roles and their permissions (a JSON list).",
    items: "The drug and supply catalogue. id (A00012) is what other tables call item_id.",
    item_barcodes: "Barcodes (GTINs) linked to items.",
    patients: "Patients: id is the hospital's patient ID; department_id: departments.id.",
    patient_allergies: "Each patient's allergies.",
    medication_orders: "Patients' medication orders (dose, frequency in hours, route, start, status).",
    dispenses: "Every dispense and return (a return has type 'return' and is counted back), with the batch it came from.",
    dispensed_slots: "Which scheduled doses of an order were dispensed, and when.",
    dispense_runs: "Each daily run: when, by whom, what it gave.",
    batches: "Stock: one row per item, pharmacy, batch number and expiry; qty is on hand now.",
    stock_movements: "Every change to a batch's quantity (receipt, dispense, return, count, transfer…); their sum is the batch's qty.",
    walkin_tickets: "Walk-in (outpatient) prescriptions.",
    walkin_lines: "The lines of each walk-in prescription.",
    transfers: "Stock requested and sent between pharmacies; transfer_lines and transfer_batches hold what and which batches.",
    stock_levels: "Minimum and maximum levels per item and pharmacy.",
    suppliers: "Suppliers.",
    purchase_orders: "Purchase orders; purchase_order_lines their lines.",
    supplier_returns: "Stock returned to suppliers.",
    batch_holds: "Batches quarantined or recalled.",
    cd_checks: "Witnessed counts of controlled medicines.",
    fridges: "Fridges; fridge_readings their temperatures.",
    carts: "Emergency carts and ward stock; cart_items their contents, cart_checks and cart_check_lines their checks.",
    interventions: "Pharmacists' interventions.",
    adr_reports: "Reports of suspected side effects (the EDA's yellow card); adr_medicines their medicines.",
    med_errors: "Medication errors, near misses and therapy problems (an anonymous one has no reporter); med_error_items their medicines.",
    inspections: "Inspections of the places medicines are stored (inspection_areas); inspection_results the answers and corrective actions, inspection_items the checklist.",
    shift_handovers: "Shift handovers (figures: what the system counted then, as JSON); shift_notes what each shift left for the next.",
    tasks: "The pharmacies' tasks; task_done each time one was done, and by whom.",
    drug_questions: "Questions about medicines with their answers and references; drug_question_items their medicines.",
    policies: "Policies and procedures; policy_versions their versions, policy_files the PDFs (base64), policy_reads who confirmed reading which version.",
    training_records: "The staff's training, one line per person.",
    lab_results: "Patients' lab results (a removed one has void_at); lab_tests the tests and the hospital's limits, lab_monitor_rules what is watched.",
    iv_preps: "IV preparations; iv_prep_lines their ingredients and batches, iv_prep_outcomes what was wasted or returned, iv_cards the preparation cards.",
    safety_alerts: "Every safety warning shown, and who went ahead and why.",
    interaction_rules: "The pharmacists' drug interaction rules.",
    audit_log: "Who did what, and when (details as JSON).",
    settings: "The hospital's settings.",
    operations: "Operations; operation_kits and operation_kit_lines the items each one uses.",
    order_templates: "Order templates; order_template_lines their lines.",
    rx_templates: "Walk-in prescription templates; rx_template_lines their lines.",
    his_messages: "What came from the hospital system (admissions, orders) and what became of it.",
    chat_messages: "Messages between the pharmacies.",
    formulary_versions: "The formulary's approved versions, with the list as it was approved (JSON).",
    formulary_items: "The items on the formulary now.",
    formulary_changes: "Items added to and taken off the formulary, with the reason (version_id empty: waiting for the committee).",
    shortage_notices: "Shortage notices to the prescribers; shortage_notice_lines the items in each, with the alternatives.",
    safety_list_approvals: "Each approval of the high-alert and look-alike lists (item_ids: what was on the list, as JSON).",
    destruction_records: "The minutes of medicines destroyed; destruction_lines the batches in each.",
    table_edits: "Corrections made in Admin → Tables: before and after, who and why.",
    table_views: "Saved views of Admin → Tables.",
    care_days: "One line a day about how the main server itself does (Admin → System health).",
    error_log: "The main server's last internal errors: where in the program, without any data.",
    supplier_invoices: "Suppliers' invoices; supplier_invoice_lines their lines, supplier_invoice_receipts the deliveries (stock_movements) each one charges for.",
    supplier_payments: "What was paid to suppliers, and their credit notes.",
    need_plans: "Saved versions of the yearly need; need_plan_lines the items, with what the user corrected and why.",
    item_requests: "Requests for medicines outside the formulary, or to change it, with the decision.",
    ddd_items: "Items whose WHO defined daily dose the hospital set itself.",
};
/** The comment written after a column in its CREATE TABLE (SQLite keeps the statement as written). */
function comments(sql) {
    const out = new Map();
    for (const line of (sql ?? "").split("\n")) {
        const m = /^\s*"?([A-Za-z_][A-Za-z0-9_]*)"?\s+[A-Z][^-]*?--\s*(.+)$/.exec(line);
        if (m && !/^(PRIMARY|UNIQUE|FOREIGN|CHECK|CONSTRAINT)$/i.test(m[1]))
            out.set(m[1], m[2].trim());
    }
    return out;
}
/** A CSV cell: numbers as numbers, text quoted when it must be, and text Excel would run as a formula made harmless. */
export function cell(v) {
    if (v == null)
        return "";
    if (typeof v === "number")
        return Number.isInteger(v) ? String(v) : String(Number(v.toPrecision(15)));
    if (typeof v === "bigint")
        return v.toString();
    let s = Buffer.isBuffer(v) || v instanceof Uint8Array ? `base64:${Buffer.from(v).toString("base64")}` : String(v);
    if (/^[=+\-@\t\r]/.test(s) && !/^[+-]?\d+(\.\d+)?$/.test(s))
        s = `'${s}`;
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
/** The ZIP file of the whole database, and what is in it. */
export function exportAll(by) {
    const d = db();
    const at = nowIso();
    const hospital = d.get("SELECT value FROM settings WHERE key = 'hospital.name'")?.value ?? "";
    const tables = d.all("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name");
    const files = [];
    const summary = { tables: [], leftOutColumns: [], bytes: 0 };
    const dictionary = [];
    const schema = [];
    for (const t of tables) {
        if (LEFT_OUT_TABLES[t.name])
            continue;
        const cols = d.all(`PRAGMA table_info("${t.name}")`);
        const keep = cols.filter((c) => !SECRET.test(c.name) || SAFE_COLUMNS.has(`${t.name}.${c.name}`));
        for (const c of cols)
            if (!keep.includes(c))
                summary.leftOutColumns.push(`${t.name}.${c.name}`);
        if (!keep.length)
            continue;
        const fks = new Map(d.all(`PRAGMA foreign_key_list("${t.name}")`).map((f) => [f.from, `${f.table}.${f.to ?? "id"}`]));
        const notes = comments(t.sql);
        const chunks = ["\ufeff" + keep.map((c) => cell(c.name)).join(",")];
        let rows = 0;
        const sel = d.raw.prepare(`SELECT ${keep.map((c) => `"${c.name}"`).join(", ")} FROM "${t.name}"`).raw(true);
        for (const r of sel.iterate()) {
            if (t.name === "settings" && SECRET_SETTING.test(String(r[keep.findIndex((c) => c.name === "key")] ?? "")))
                continue;
            chunks.push(r.map(cell).join(","));
            rows++;
        }
        const data = Buffer.from(chunks.join("\r\n") + "\r\n", "utf8");
        files.push({ name: `${t.name}.csv`, data });
        summary.tables.push({ name: t.name, rows, columns: keep.length });
        summary.bytes += data.length;
        schema.push(`${t.sql};`);
        dictionary.push("", `${t.name}.csv — ${rows.toLocaleString("en-US")} ${rows === 1 ? "row" : "rows"}${ABOUT[t.name] ? `\n  ${ABOUT[t.name]}` : ""}`);
        for (const c of keep) {
            const bits = [c.type || "any", c.pk ? "key" : "", c.notnull && !c.pk ? "required" : "", fks.has(c.name) ? `→ ${fks.get(c.name)}` : ""].filter(Boolean).join(", ");
            dictionary.push(`    ${c.name.padEnd(24)} ${bits}${notes.get(c.name) ? ` — ${notes.get(c.name)}` : ""}`);
        }
        const out = cols.filter((c) => !keep.includes(c)).map((c) => c.name);
        if (out.length)
            dictionary.push(`    (left out: ${out.join(", ")})`);
    }
    const readme = [
        "HOSPITAL PHARMACY SYSTEM — ALL THE DATA",
        "",
        `Hospital:    ${hospital}`,
        `Exported:    ${at.replace("T", " ")} (the server's local time)`,
        `By:          ${by}`,
        `Version:     ${appVersion() ?? "unknown"}`,
        "",
        "WHAT IS HERE",
        "  One CSV file per table of the database, the tables' definitions (schema.sql) and this file.",
        "  Every patient, order, dispense, stock movement and the audit log are in it: keep it as safely as the database.",
        "",
        "HOW THE FILES ARE WRITTEN",
        "  - UTF-8 with a byte-order mark, so Excel shows Arabic as it is; comma between columns; the first row names them.",
        "  - Numbers are plain numbers with a point for decimals (0.5 is half a tablet); quantities can have decimals.",
        "  - Times are the hospital's local time, YYYY-MM-DDTHH:MM:SS; dates YYYY-MM-DD. Yes/no columns are 1 and 0.",
        "  - A text that starts with = + - or @ has an apostrophe in front, so a spreadsheet does not run it as a formula.",
        "  - Tables point at each other by id: items.id is what other tables call item_id, patients.id patient_id, and so on",
        "    (each column's → below says where it points).",
        "",
        "LEFT OUT ON PURPOSE",
        ...Object.entries(LEFT_OUT_TABLES).map(([t, why]) => `  - ${t}: ${why}`),
        `  - These columns, which would let someone sign in or reach the hospital's accounts: ${summary.leftOutColumns.join(", ") || "none"}.`,
        "  New accounts in another system need new passwords anyway.",
        "",
        "TAKING THE DATA TO ANOTHER SYSTEM",
        "  1. Make this export on the main server (Admin → Import & export) and copy the ZIP file to the new system's people.",
        "  2. Start with locations, departments, items, users; then patients, medication_orders, batches; then dispenses,",
        "     stock_movements and the records. schema.sql has each table's definition, for a database that wants it.",
        "  3. Keep the last backup of this system (Admin → Backups) with its recovery key: it holds everything, secrets",
        "     included, and this system opens it again if it is ever needed.",
        "",
        "DATA DICTIONARY (each file, its columns: type, key, required, → the table and column it points to — what it holds)",
        ...dictionary,
        "",
    ].join("\r\n");
    files.unshift({ name: "README.txt", data: Buffer.from("\ufeff" + readme, "utf8") }, { name: "schema.sql", data: Buffer.from(schema.join("\n\n") + "\n", "utf8") });
    const stamp = at.slice(0, 16).replace(/[-:]/g, "").replace("T", "-");
    return { zip: zipFiles(files), fileName: `hospital-data-${stamp}.zip`, summary };
}
