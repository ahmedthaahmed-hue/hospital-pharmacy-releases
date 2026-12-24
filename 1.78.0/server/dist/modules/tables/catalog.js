import { asciiDigits, fold } from "../../lib/fold.js";
import { bad, HttpError } from "../../lib/http.js";
import { nowIso, now as clockNow, toLocalDate } from "../../lib/time.js";
import { normalizeGtin } from "../../core/gs1.js";
import { isChildFromDob } from "../patients/scope.js";
import { INTERVENTION_KINDS } from "../records/routes.js";
export const GROUPS = [
    { key: "patients", label: "Patients and orders" },
    { key: "stock", label: "Stock and supply" },
    { key: "catalogue", label: "Medicines" },
    { key: "setup", label: "Hospital setup" },
    { key: "templates", label: "Templates and kits" },
    { key: "records", label: "Records" },
    { key: "history", label: "History and accounts" },
];
/** Nothing for a person in them: keys and secrets, sign-ins, the pharmacy PCs' bookkeeping, this screen's own. */
export const HIDDEN = new Set(["schema_meta", "sessions", "nodes", "phone_devices", "outbox", "sent_ops", "applied_ops", "replay_ids", "id_aliases",
    "sync_failures", "sync_issues", "press_ids", "fleet_hospitals", "his_files", "backup_checks", "offsite_backups", "ui_layouts",
    "order_edits_after_dispense", "knowledge_decisions", "knowledge_rules", "chat_presence", "table_edits", "table_views", "care_days", "error_log", "supplier_invoice_receipts",
    // (1.78) the policies' PDFs: files, opened on the Pharmacy desk
    "policy_files"]);
/** Links the database does not declare: table, column, the table it points to. */
export const LINKS = [
    ["dispenses", "patient_id", "patients"], ["safety_alerts", "patient_id", "patients"], ["his_messages", "patient_id", "patients"],
    ["cd_waste", "patient_id", "patients"], ["stock_owed", "patient_id", "patients"], ["walkin_tickets", "patient_ref", "patients"],
    ["safety_alerts", "item_id", "items"], ["stock_movements", "dispense_id", "dispenses"], ["interventions", "order_id", "medication_orders"],
    ["dispenses", "walkin_ticket_id", "walkin_tickets"], ["audit_log", "location_id", "locations"],
];
const e = (type, more = {}) => ({ ...(type ? { type } : {}), edit: true, ...more });
const why = (text) => ({ why: text });
const opt = (...o) => o.map(([value, label]) => ({ value, label }));
const distinct = (table, col) => (d) => d.all(`SELECT DISTINCT "${col}" v FROM "${table}" WHERE "${col}" IS NOT NULL ORDER BY 1`).map((r) => ({ value: r.v, label: r.v }));
const VEN = opt(["V", "Vital"], ["E", "Essential"], ["N", "Non-essential"]);
const IN_ORDER = "Change it in the patient's order, where the dose and safety checks run";
const IN_SAFETY = "Set in Safety, where the checks that use it are kept";
const HISTORY = "This is a record of what happened: it is corrected by a new entry, not rewritten";
const DOSE = { type: "number", min: 0 };
const today = () => toLocalDate(clockNow());
const one = (d, sql, p) => !!d.get(sql, p);
/** A name typed twice for the same thing: refused where the names must differ, warned of elsewhere. */
function sameName(c, table, what) {
    if (!c.changed.has("name"))
        return;
    const dup = c.d.get(`SELECT name FROM "${table}" WHERE hps_fold(name) = ? AND id <> ? LIMIT 1`, [fold(String(c.after.name)), c.after.id ?? -1]);
    if (dup)
        c.warn(`${what}: ${dup.name}`);
}
/** (as the allergy routes keep it) "has" with any allergy recorded, back to unknown when none is. */
export function syncAllergies(d, patientId) {
    const has = one(d, "SELECT 1 FROM patient_allergies WHERE patient_id = ? AND active = 1", [patientId]);
    d.run("UPDATE patients SET allergy_status = CASE WHEN ? THEN 'has' WHEN allergy_status = 'has' THEN 'unknown' ELSE allergy_status END WHERE id = ?", [has ? 1 : 0, patientId]);
}
const LINE_COLS = {
    item_id: e("ref"), qty: e("number", { min: 0 }), notes: e("long"), route: e(), conc: e(), unit: e(),
};
export const TABLES = {
    /* ---------------- patients and orders ---------------- */
    patients: {
        label: "Patients", group: "patients", mode: "checked", patients: true, name: "r.name", sort: [["active", "desc"], ["name", "asc"]], delete: true, renumber: true,
        note: "A patient is added, discharged and restored on the Patients screen. A wrong patient number is changed here with Change the number.",
        fixAt: { path: "/patients", label: "Patients" },
        cols: {
            id: { label: "Patient number", ...why("Use Change the number: everything recorded for the patient moves with it") },
            name: e(undefined, { required: true, maxLen: 200 }), coverage: e(), department_id: e("ref"), status: e("enum", { options: distinct("patient_statuses", "name") }),
            diagnosis: e("long"), dob: e("date", { label: "Date of birth" }), is_child: { label: "Child", why: "Worked out from the date of birth" }, notes: e("long"), operation_id: e("ref"),
            active: { label: "In hospital", why: "Discharge or restore the patient on the Patients screen: their orders are stopped or reviewed there" },
            sex: e("enum", { options: opt(["M", "Male"], ["F", "Female"]) }), weight_kg: e("number", { min: 0.2, max: 400, label: "Weight (kg)" }), weight_at: { label: "Weighed" },
            height_cm: e("number", { min: 20, max: 260, label: "Height (cm)" }), height_at: { label: "Height measured" },
            allergy_status: { label: "Allergies", type: "enum", options: opt(["unknown", "Not known"], ["nka", "No known allergies"], ["has", "Has allergies"]), why: "Follows the patient's list of allergies" },
            creatinine_umol: e("number", { min: 1, max: 3000, label: "Creatinine (µmol/L)" }), creatinine_at: { label: "Creatinine measured" },
            unidentified: { label: "Unknown patient no.", why: "Use Identify on the Patients screen" },
            pregnancy: { type: "enum", options: opt(["pregnant", "Pregnant"], ["breastfeeding", "Breastfeeding"], ["no", "Not pregnant"]), why: "Set on the patient's record, where the safety checks read it" },
            pregnancy_at: { label: "Pregnancy recorded" }, bed: e(undefined, { maxLen: 30 }),
            discharged_at: { label: "Last discharge" }, discharge_destination: { label: "Discharged to" }, discharge_note: e("long", { label: "Discharge note" }),
        },
        check(c) {
            if (c.changed.has("dob") && c.after.dob != null && String(c.after.dob) > today())
                throw bad("Date of birth cannot be in the future");
            if (c.changed.has("department_id")) {
                if (c.after.department_id == null)
                    throw bad("Choose the department: a patient without one is seen by no pharmacy");
                const l = (id) => c.d.get("SELECT location_id l FROM departments WHERE id = ?", [id])?.l;
                if (c.before && l(c.before.department_id) !== l(c.after.department_id))
                    c.warn("This department is served by another pharmacy: the patient is now on that pharmacy's screens");
            }
            if (c.changed.has("name")) {
                const dup = c.d.get("SELECT id FROM patients WHERE hps_fold(name) = ? AND id <> ? LIMIT 1", [fold(String(c.after.name)), c.after.id]);
                if (dup)
                    c.warn(`Another patient has the same name: ${dup.id}`);
            }
        },
        after(c) {
            const id = c.after.id, now = nowIso();
            c.d.run("UPDATE patients SET is_child = ? WHERE id = ?", [isChildFromDob(c.after.dob) ? 1 : 0, id]);
            for (const [v, at] of [["weight_kg", "weight_at"], ["height_cm", "height_at"]])
                if (c.changed.has(v))
                    c.d.run(`UPDATE patients SET ${at} = ? WHERE id = ?`, [c.after[v] == null ? null : now, id]);
            if (c.changed.has("creatinine_umol")) {
                const v = c.after.creatinine_umol;
                // (1.78) the value was written with the date of the one before, and became a result of that day (labs/schema.ts):
                // only the result of today is meant
                if (v != null && c.before?.creatinine_at != null)
                    c.d.run(`DELETE FROM lab_results WHERE id = (SELECT MAX(id) FROM lab_results WHERE patient_id = ?) AND source = 'record' AND umol = ?
          AND substr(taken_at, 1, 10) = substr(?, 1, 10)`, [id, v, c.before.creatinine_at]);
                c.d.run("UPDATE patients SET creatinine_umol = ?, creatinine_at = ? WHERE id = ?", [v, v == null ? null : now, id]);
            }
        },
    },
    patient_allergies: {
        label: "Allergies", group: "patients", mode: "checked", patients: true, name: "r.value", sort: [["id", "desc"]], delete: true,
        note: "An allergy is added on the patient's record, where it is matched to the medicines it covers.",
        cols: {
            kind: { type: "enum", options: opt(["ingredient", "Active ingredient"], ["class", "Class of medicines"], ["item", "One item"], ["other", "Other"]), why: "Add the allergy again on the patient's record" },
            value: { label: "Allergic to", why: "Add the allergy again on the patient's record, where it is matched to the medicines it covers" },
            reaction: e("long"), severity: e("enum", { options: opt(["mild", "Mild"], ["moderate", "Moderate"], ["severe", "Severe"]), required: true }), active: e("bool"),
        },
        after(c) { syncAllergies(c.d, c.after.patient_id); },
    },
    medication_orders: {
        label: "Medication orders", group: "patients", mode: "checked", patients: true, sort: [["id", "desc"]],
        name: "(SELECT COALESCE(NULLIF(i.selection_name, ''), i.name) FROM items i WHERE i.id = r.item_id)",
        note: "The medicine, dose and times of an order are changed in Ward dispensing, where the dose, allergy and interaction checks run.",
        fixAt: { path: "/", label: "Ward dispensing" },
        cols: {
            patient_id: why(IN_ORDER), item_id: why(IN_ORDER), sec_item_id: { label: "Additional item", ...why(IN_ORDER) }, dose: why(IN_ORDER),
            frequency_hours: { label: "Every (hours)", ...why(IN_ORDER) }, drip_rate: { label: "Drip rate", ...why(IN_ORDER) }, qty_per_dose: { label: "Quantity per dose", ...why(IN_ORDER) },
            total_daily_qty: { label: "Quantity a day", ...why(IN_ORDER) }, route: why(IN_ORDER), order_type: { label: "Type", ...why(IN_ORDER) }, start_date: { label: "Starts", ...why(IN_ORDER) },
            first_dose_time: { label: "First dose", ...why(IN_ORDER) }, duration_days: { label: "Days", ...why(IN_ORDER) },
            status: e("enum", { required: true, options: opt(["active", "Active"], ["hold", "On hold"], ["stopped", "Stopped"]) }), notes: e("long"),
            next_dispense_at: { hide: true }, is_auto_from_operation: { label: "From an operation's kit", type: "bool" }, source_operation_id: { label: "Operation" }, source_kit_id: { hide: true },
            display_order: { label: "Place in the list" }, double_checked_by: { label: "Second pharmacist" }, verified_values: { hide: true },
            drug_amount: { label: "Drug in the bag", ...why(IN_ORDER) }, bag_volume_ml: { label: "Bag volume (ml)", ...why(IN_ORDER) },
            prn_max_per_day: { label: "At most a day", ...why(IN_ORDER) }, prn_min_hours: { label: "At least hours apart", ...why(IN_ORDER) }, prn_indication: e(undefined, { label: "Given when" }),
            discharge_stopped_at: { label: "Stopped by a discharge" },
        },
        check(c) {
            if (c.changed.has("status") && c.after.status === "active" && !c.undo)
                throw bad("An order is made active again in Ward dispensing, where its safety checks run");
        },
    },
    walkin_tickets: {
        label: "Walk-in prescriptions", group: "patients", mode: "checked", patients: true, name: "COALESCE(r.patient_name, '#' || r.id)", sort: [["id", "desc"]],
        note: "The name and number on a prescription are corrected here; its medicines on the Walk-in screen.", fixAt: { path: "/walkin", label: "Walk-in Rx" },
        cols: { patient_ref: e("text", { label: "Patient number" }), patient_name: e(undefined, { label: "Patient", maxLen: 200 }), dispensed_at: { label: "Dispensed" } },
    },
    walkin_lines: {
        label: "Walk-in prescription lines", group: "patients", mode: "read", patients: true, sort: [["id", "desc"]],
        name: "(SELECT COALESCE(NULLIF(i.selection_name, ''), i.name) FROM items i WHERE i.id = r.item_id)", note: "The lines are changed on the prescription itself.", fixAt: { path: "/walkin", label: "Walk-in Rx" },
        cols: { ticket_id: { label: "Prescription" }, dispensed_qty: { label: "Dispensed quantity" }, to_dispense: { type: "bool", label: "To dispense" }, to_print: { type: "bool", label: "To print" } },
    },
    dispenses: {
        label: "Dispensing", group: "patients", mode: "read", patients: true, sort: [["id", "desc"]], note: HISTORY, fixAt: { path: "/", label: "Ward dispensing" },
        name: "(SELECT COALESCE(NULLIF(i.selection_name, ''), i.name) FROM items i WHERE i.id = r.item_id)",
        cols: { run_id: { label: "Daily run" }, walkin_ticket_id: { label: "Walk-in prescription" }, scan_code: { label: "Scanned code" } },
    },
    dispensed_slots: { label: "Doses dispensed", group: "patients", mode: "read", patients: true, name: "r.slot_at", sort: [["at", "desc"]], note: HISTORY, cols: { slot_at: { label: "Dose time" }, run_id: { label: "Daily run" } } },
    dispense_runs: { label: "Daily runs", group: "patients", mode: "read", patients: true, name: "r.at", sort: [["at", "desc"]], note: HISTORY, cols: { params: { hide: true }, summary: { hide: true }, labels: { hide: true } } },
    med_recs: { label: "Home medicines reviews", group: "patients", mode: "read", patients: true, name: "'#' || r.id", sort: [["id", "desc"]], note: "Changed on the patient's record.",
        cols: { stay_from: { label: "Stay from" }, no_home_meds: { type: "bool", label: "No home medicines" }, discharge_orders: { hide: true } } },
    med_rec_lines: { label: "Home medicines", group: "patients", mode: "read", patients: true, name: "r.text", sort: [["id", "desc"]], note: "Changed on the patient's record.", cols: { rec_id: { label: "Review" } } },
    abx_approvals: { label: "Restricted antimicrobial approvals", group: "patients", mode: "read", patients: true, name: "'#' || r.id", sort: [["id", "desc"]], note: HISTORY },
    abx_reviews: { label: "Antimicrobial reviews", group: "patients", mode: "read", patients: true, name: "'#' || r.id", sort: [["id", "desc"]], note: HISTORY },
    lab_results: { label: "Lab results", group: "patients", mode: "read", patients: true, name: "(SELECT t.name FROM lab_tests t WHERE t.id = r.test_id) || ' ' || r.value", sort: [["id", "desc"]],
        note: "A wrong result is removed, with the reason, in Clinical → Lab results, and typed again.", fixAt: { path: "/clinical", label: "Clinical" },
        cols: { test_id: { label: "Test" }, qualifier: { label: "Less or more than" }, umol: { label: "Creatinine (µmol/L)" }, taken_at: { label: "Sample taken" }, time_known: { type: "bool", label: "Time known" }, last_dose_at: { label: "Last dose" },
            last_dose_from: { label: "Last dose known from" }, source: { label: "Typed in" }, entered_at: { label: "Entered" }, entered_by: { label: "Entered by" }, void_at: { label: "Removed" }, void_by: { label: "Removed by" }, void_reason: { label: "Why removed" } } },
    lab_monitor_skips: { label: "Monitoring left out", group: "patients", mode: "read", patients: true, name: "r.reason", sort: [["id", "desc"]], note: HISTORY, cols: { rule_id: { label: "Monitoring rule" }, until: { label: "Until" } } },
    iv_preps: { label: "IV preparations", group: "patients", mode: "read", patients: true, name: "(SELECT COALESCE(NULLIF(i.selection_name, ''), i.name) FROM items i WHERE i.id = r.item_id)", sort: [["id", "desc"]], note: HISTORY, fixAt: { path: "/clinical", label: "Clinical" },
        cols: { card_id: { label: "Preparation card" }, card: { hide: true }, findings: { hide: true }, bags: { label: "Bags or syringes" }, dose_amount: { label: "Drug in each" }, dose_unit: { label: "Dose unit" }, draw_ml: { label: "Volume drawn up (ml)" },
            diluent: { label: "Diluent" }, final_ml: { label: "Final volume (ml)" }, conc: { label: "Concentration (per ml)" }, storage: { label: "Kept" }, protect_light: { type: "bool", label: "Protect from light" }, rate: { label: "Rate" },
            prepared_at: { label: "Prepared" }, prepared_by: { label: "Prepared by" }, use_before: { label: "Use before" }, use_before_from: { label: "Use before known from" }, checked_at: { label: "Checked" }, cancelled_at: { label: "Cancelled" },
            cancelled_by: { label: "Cancelled by" }, cancel_reason: { label: "Why cancelled" } } },
    iv_prep_lines: { label: "IV preparation ingredients", group: "patients", mode: "read", patients: true, name: "r.name", sort: [["id", "desc"]], note: HISTORY, cols: { prep_id: { label: "IV preparation" }, role: { label: "Used as" }, expiry: { label: "Expiry", type: "date" }, source: { label: "Taken from" } } },
    iv_prep_outcomes: { label: "IV preparations wasted or returned", group: "patients", mode: "read", patients: true, name: "r.reason", sort: [["id", "desc"]], note: HISTORY, cols: { prep_id: { label: "IV preparation" }, bags: { label: "Bags or syringes" } } },
    his_messages: { label: "Hospital system messages", group: "patients", mode: "read", patients: true, name: "r.kind", sort: [["id", "desc"]], note: HISTORY, cols: { data: { hide: true } } },
    /* ---------------- stock and supply ---------------- */
    batches: {
        label: "Stock batches", group: "stock", mode: "checked", name: "r.batch_no", sort: [["id", "desc"]], delete: true, merge: true,
        note: "A quantity changed here is written to the stock record as an adjustment, with your reason. New stock is received on the Stock screen.",
        fixAt: { path: "/stock", label: "Stock" },
        cols: {
            item_id: why("Stock under the wrong item: set its quantity to 0 here, then receive it under the right item"),
            location_id: why("Stock moves between pharmacies by a transfer"),
            batch_no: e(undefined, { label: "Batch no.", required: true, maxLen: 60 }), expiry_date: e("date", { label: "Expiry" }), qty: e("number", { min: 0, label: "Quantity", required: true, noBulk: true }),
            is_placeholder: { type: "bool", label: "Temporary stock" }, unit_cost: e("number", { min: 0, label: "Unit cost" }),
        },
        check(c) {
            const b = c.before;
            if (!b)
                return;
            if (b.is_placeholder)
                throw bad("Temporary stock is not corrected by hand: use the temporary stock tab in Stock");
            if (c.changed.has("batch_no") || c.changed.has("expiry_date")) {
                const no = String(c.after.batch_no).trim();
                if (no.toUpperCase() === "XXX666")
                    throw bad("That batch number is kept for temporary stock");
                const held = c.d.get(`SELECT batch_no FROM batch_holds WHERE active = 1 AND item_id = ? AND batch_no COLLATE NOCASE IN (?, ?) AND (location_id IS NULL OR location_id = ?)`, [b.item_id, b.batch_no, no, b.location_id]);
                if (held && c.changed.has("batch_no"))
                    throw bad(`Batch ${held.batch_no} is on hold or recalled: release the hold first, so that renaming never frees recalled stock`);
                const same = c.d.get("SELECT id FROM batches WHERE item_id = ? AND location_id = ? AND batch_no = ? COLLATE NOCASE AND IFNULL(expiry_date, '') = IFNULL(?, '') AND id <> ?", [b.item_id, b.location_id, no, c.after.expiry_date, b.id]);
                if (same)
                    throw new HttpError(409, "This pharmacy already has that batch with that expiry: merge the two instead", { code: "merge", into: String(same.id) });
            }
            if (c.changed.has("expiry_date")) {
                if (c.after.expiry_date == null)
                    throw bad("Enter the expiry date: stock without one is never warned about");
                if (String(c.after.expiry_date) < today())
                    c.warn("This expiry date has passed: the batch is no longer dispensed");
            }
        },
    },
    stock_movements: { label: "Stock movements", group: "stock", mode: "read", patients: true, name: "r.kind", sort: [["id", "desc"]], note: HISTORY, cols: { qty_delta: { label: "Change" }, dispense_id: { label: "Dispense" }, ref: { label: "Reference" } } },
    stock_levels: {
        label: "Minimum and maximum levels", group: "stock", mode: "edit", add: true, delete: true, sort: [["item_id", "asc"]],
        name: "(SELECT COALESCE(NULLIF(i.selection_name, ''), i.name) FROM items i WHERE i.id = r.item_id)",
        cols: { item_id: { add: true, required: true, why: "Delete this level and add it for the right item" }, location_id: { add: true, required: true, why: "Delete this level and add it for the right pharmacy" },
            min_qty: e("number", { min: 0, label: "Minimum" }), max_qty: e("number", { min: 0, label: "Maximum" }) },
        check(c) { if (c.after.min_qty != null && c.after.max_qty != null && Number(c.after.min_qty) > Number(c.after.max_qty))
            throw bad("The minimum is more than the maximum"); },
    },
    batch_holds: { label: "Holds and recalls", group: "stock", mode: "read", name: "r.batch_no", sort: [["id", "desc"]], note: "Holds are placed and released on the Stock screen.", fixAt: { path: "/stock", label: "Stock" } },
    stock_owed: { label: "Stock owed", group: "stock", mode: "read", patients: true, name: "'#' || r.id", sort: [["id", "desc"]], note: "Settled on the Stock screen.", fixAt: { path: "/stock", label: "Stock" }, cols: { node_id: { hide: true } } },
    transfers: { label: "Transfers", group: "stock", mode: "read", name: "'#' || r.id", sort: [["id", "desc"]], note: "Changed on the Supply screen, where both pharmacies' stock follows.", fixAt: { path: "/supply", label: "Supply" } },
    transfer_lines: { label: "Transfer lines", group: "stock", mode: "read", name: "'#' || r.id", sort: [["id", "desc"]], note: "Changed on the Supply screen, where both pharmacies' stock follows.", fixAt: { path: "/supply", label: "Supply" } },
    transfer_batches: { label: "Transferred batches", group: "stock", mode: "read", name: "r.batch_no", sort: [["id", "desc"]], note: HISTORY },
    suppliers: {
        label: "Suppliers", group: "stock", mode: "edit", add: true, delete: true, merge: true, name: "r.name", sort: [["name", "asc"]],
        cols: { name: e(undefined, { required: true, maxLen: 120 }), phone: e(), email: e(), address: e("long"), notes: e("long"), active: e("bool") },
        check(c) { sameName(c, "suppliers", "Another supplier has nearly the same name"); },
    },
    purchase_orders: {
        label: "Purchase orders", group: "stock", mode: "checked", name: "COALESCE(r.reference, '#' || r.id)", sort: [["id", "desc"]], note: "What was ordered and received is changed on the Supply screen.", fixAt: { path: "/supply", label: "Supply" },
        cols: { reference: e(), note: e("long") },
    },
    purchase_order_lines: {
        label: "Purchase order lines", group: "stock", mode: "checked", sort: [["id", "desc"]], name: "(SELECT COALESCE(NULLIF(i.selection_name, ''), i.name) FROM items i WHERE i.id = r.item_id)",
        note: "Only the price is corrected here.", cols: { po_id: { label: "Purchase order" }, unit_price: e("number", { min: 0, label: "Unit price" }), received_qty: { label: "Received quantity" } },
    },
    supplier_invoices: { label: "Supplier invoices", group: "stock", mode: "read", name: "r.number", sort: [["id", "desc"]], note: "Changed on the invoice itself, in Supply, where its total is worked out again.", fixAt: { path: "/supply", label: "Supply" }, cols: { po_id: { label: "Purchase order" }, dated: { label: "Invoice date" }, due_on: { label: "To be paid by" }, stated_total: { label: "Total on the paper" }, at: { label: "Entered" } } },
    supplier_invoice_lines: { label: "Supplier invoice lines", group: "stock", mode: "read", name: "(SELECT COALESCE(NULLIF(i.selection_name, ''), i.name) FROM items i WHERE i.id = r.item_id)", sort: [["id", "desc"]], note: "Changed on the invoice itself, in Supply, where its total is worked out again.", fixAt: { path: "/supply", label: "Supply" } },
    supplier_payments: { label: "Payments to suppliers", group: "stock", mode: "read", name: "'#' || r.id", sort: [["id", "desc"]], note: "Entered and taken back in Supply, on the supplier's account.", fixAt: { path: "/supply", label: "Supply" } },
    need_plans: { label: "Yearly need: versions", group: "stock", mode: "read", name: "r.year || ' / ' || r.version", sort: [["id", "desc"]], note: "Made and approved in Supply.", fixAt: { path: "/supply", label: "Supply" } },
    need_plan_lines: { label: "Yearly need: items", group: "stock", mode: "read", name: "(SELECT COALESCE(NULLIF(i.selection_name, ''), i.name) FROM items i WHERE i.id = r.item_id)", sort: [["id", "desc"]], note: "Corrected in Supply, with the reason.", fixAt: { path: "/supply", label: "Supply" } },
    item_requests: { label: "Medicine requests", group: "stock", mode: "read", patients: true, name: "r.medicine", sort: [["id", "desc"]], note: "Decided in Records.", fixAt: { path: "/records", label: "Records" } },
    supplier_returns: { label: "Returns to suppliers", group: "stock", mode: "read", name: "'#' || r.id", sort: [["id", "desc"]], note: HISTORY },
    /* ---------------- medicines ---------------- */
    items: {
        label: "Items", group: "catalogue", mode: "checked", add: true, delete: true, name: "COALESCE(NULLIF(r.selection_name, ''), r.name)", sort: [["name", "asc"]],
        note: "An item with stock, orders or past dispensing is made inactive instead of deleted.", fixAt: { path: "/items", label: "Items" },
        cols: {
            id: { label: "Item ID", why: "Other records point to it" }, item_no: { label: "Item no.", why: "Given by the system" },
            name: e(undefined, { required: true, maxLen: 300 }), selection_name: e(undefined, { label: "Arabic name", maxLen: 300 }), active_ingredient: e(undefined, { label: "Active ingredient" }),
            strength: e(), strength_unit: e(undefined, { label: "Strength unit" }), form: e(), class: e(), type: e(), unit: e(), special: e(),
            default_dose: e(undefined, { label: "Usual dose" }), default_frequency: e("number", { min: 1 / 12, max: 1440, label: "Usual hours between doses" }), default_route: e(undefined, { label: "Usual route" }), default_notes: e("long", { label: "Usual notes" }),
            use_window: e(undefined, { label: "Use within, once opened" }), custody_page: e("int", { min: 0, label: "Custody page" }), active: e("bool"),
            high_alert: e("bool", { label: "High alert", required: true }), tall_man_name: e(undefined, { label: "Tall-man name" }), lasa_group: e(undefined, { label: "Look-alike group" }),
            dose_unit: e(undefined, { label: "Dose unit" }), max_single_dose: e("number", { ...DOSE, label: "Highest single dose" }), max_daily_dose: e("number", { ...DOSE, label: "Highest daily dose" }),
            max_single_per_kg: e("number", { ...DOSE, label: "Highest single dose per kg" }), max_daily_per_kg: e("number", { ...DOSE, label: "Highest daily dose per kg" }),
            unit_price: e("number", { min: 0, label: "Unit price" }), controlled: { type: "enum", options: opt(["narcotic", "Narcotic"], ["psychotropic", "Psychotropic"]), why: "Set in Records, where the controlled medicines are kept" },
            ven: e("enum", { label: "VEN", options: VEN }), pack_size: e("number", { min: 0, label: "Pack size" }),
            abx: { type: "bool", label: "Antimicrobial", ...why(IN_SAFETY) }, abx_restricted: { type: "bool", label: "Restricted antimicrobial", ...why(IN_SAFETY) }, abx_group: { label: "Antimicrobial group", ...why(IN_SAFETY) },
            inn: { label: "Generic name (INN)", ...why(IN_SAFETY) }, drug_group: { label: "Drug group", ...why(IN_SAFETY) }, inn_confirmed_by: { label: "Generic name confirmed by" }, inn_confirmed_at: { label: "Generic name confirmed" },
            pregnancy_risk: { type: "bool", label: "Pregnancy risk", ...why(IN_SAFETY) }, indications: e("long"), side_effects: e("long", { label: "Side effects" }),
            concentrated_electrolyte: { type: "bool", label: "Concentrated electrolyte", ...why(IN_SAFETY) },
        },
        check(c) {
            const a = c.after;
            if (Number(a.active) && (["name", "strength", "form", "active"].some((k) => c.changed.has(k)))) {
                const dup = c.d.get("SELECT id FROM items WHERE active = 1 AND TRIM(name) = ? COLLATE NOCASE AND IFNULL(strength, '') = IFNULL(?, '') AND IFNULL(form, '') = IFNULL(?, '') AND id <> ?", [String(a.name).trim(), a.strength, a.form, a.id ?? ""]);
                if (dup)
                    throw new HttpError(409, `An active item with the same name, strength and form exists (${dup.id})`);
            }
            for (const [s, day] of [["max_single_dose", "max_daily_dose"], ["max_single_per_kg", "max_daily_per_kg"]])
                if ((c.changed.has(s) || c.changed.has(day)) && a[s] != null && a[day] != null && Number(a[s]) > Number(a[day]))
                    throw bad("The highest single dose is more than the highest daily dose");
            if (!c.before)
                return;
            if (["strength", "strength_unit", "active_ingredient", "dose_unit", "max_single_dose", "max_daily_dose", "max_single_per_kg", "max_daily_per_kg", "high_alert"].some((k) => c.changed.has(k)))
                c.warn("The safety checks use this from the next order on: orders already written are not checked again");
            if (c.changed.has("active") && !Number(a.active)) {
                const n = c.d.get("SELECT COUNT(*) n FROM medication_orders o JOIN patients p ON p.id = o.patient_id AND p.active = 1 WHERE o.status = 'active' AND (o.item_id = ?1 OR o.sec_item_id = ?1)", [a.id]).n;
                if (n)
                    c.warn(`Active orders still use this item: ${n}`);
            }
        },
    },
    item_barcodes: {
        label: "Barcodes", group: "catalogue", mode: "edit", add: true, delete: true, name: "r.code", sort: [["created_at", "desc"]],
        cols: { code: { label: "Barcode", add: true, required: true, why: "Delete this barcode and add the right one" }, item_id: e("ref", { required: true }) },
        check(c) {
            if (c.before)
                return;
            const g = normalizeGtin(asciiDigits(String(c.after.code)));
            if (!g)
                throw bad("This is not a pack barcode: 8, 12, 13 or 14 digits, with the right check digit");
            c.after.code = g;
        },
    },
    item_renal_rules: {
        label: "Kidney dose rules", group: "catalogue", mode: "edit", add: true, delete: true, sort: [["item_id", "asc"]],
        name: "(SELECT COALESCE(NULLIF(i.selection_name, ''), i.name) FROM items i WHERE i.id = r.item_id)",
        cols: { item_id: e("ref", { required: true }), crcl_below: e("number", { min: 1, max: 200, label: "Creatinine clearance below", required: true }),
            action: e("enum", { required: true, options: opt(["avoid", "Avoid"], ["limit", "Limit the dose"], ["review", "Review"]) }),
            max_single_dose: e("number", { ...DOSE, label: "Highest single dose" }), max_daily_dose: e("number", { ...DOSE, label: "Highest daily dose" }), max_daily_per_kg: e("number", { ...DOSE, label: "Highest daily dose per kg" }), note: e("long") },
        check(c) { if (c.after.action === "limit" && c.after.max_single_dose == null && c.after.max_daily_dose == null && c.after.max_daily_per_kg == null)
            throw bad("Enter the highest dose this rule allows"); },
    },
    interaction_rules: { label: "Interaction rules", group: "catalogue", mode: "read", name: "r.a_value || ' + ' || r.b_value", sort: [["id", "asc"]], note: "Changed in Safety, where each rule is approved.", fixAt: { path: "/safety", label: "Safety" },
        cols: { a_kind: { label: "First: kind" }, a_value: { label: "First" }, b_kind: { label: "Second: kind" }, b_value: { label: "Second" }, pack_key: { hide: true }, pack_hash: { hide: true }, message_ar: { label: "Message (Arabic)" }, advice_ar: { label: "Advice (Arabic)" } } },
    formulary_versions: { label: "Formulary versions", group: "catalogue", mode: "read", name: "r.version", sort: [["id", "desc"]], note: HISTORY, cols: { listing: { hide: true } } },
    formulary_items: { label: "Formulary items", group: "catalogue", mode: "read", name: "(SELECT i.name FROM items i WHERE i.id = r.item_id)", note: "Changed by the committee's approval, in Items." },
    formulary_changes: { label: "Formulary changes", group: "catalogue", mode: "read", name: "(SELECT i.name FROM items i WHERE i.id = r.item_id)", sort: [["id", "desc"]], note: HISTORY },
    ddd_items: { label: "Daily doses (DDD)", group: "catalogue", mode: "read", name: "(SELECT i.name FROM items i WHERE i.id = r.item_id)", note: "Set on the antibiotic use report.", cols: { ddd_row: { hide: true } } },
    safety_list_approvals: { label: "High-alert and look-alike list approvals", group: "catalogue", mode: "read", name: "r.approved_on", sort: [["id", "desc"]], note: HISTORY, cols: { item_ids: { hide: true } } },
    shortage_notices: { label: "Shortage notices", group: "catalogue", mode: "read", name: "r.at", sort: [["id", "desc"]], note: HISTORY },
    shortage_notice_lines: { label: "Shortage notice lines", group: "catalogue", mode: "read", name: "(SELECT i.name FROM items i WHERE i.id = r.item_id)", sort: [["id", "desc"]], note: HISTORY },
    /* ---------------- hospital setup ---------------- */
    locations: {
        label: "Pharmacies", group: "setup", mode: "checked", name: "r.name", sort: [["name", "asc"]], delete: true, note: "A pharmacy is added in Admin → Pharmacies & departments.", fixAt: { path: "/admin/locations", label: "Pharmacies & departments" },
        cols: { name: e(undefined, { required: true, maxLen: 80 }), active: why("Closing a pharmacy signs its staff out: do it in Admin → Pharmacies & departments") },
    },
    departments: {
        label: "Departments", group: "setup", mode: "edit", add: true, delete: true, merge: true, name: "r.name", sort: [["name", "asc"]],
        cols: { name: e(undefined, { required: true, maxLen: 120 }), location_id: e("ref", { label: "Served by" }), active: e("bool") },
        check(c) {
            sameName(c, "departments", "Another department has nearly the same name");
            if (c.changed.has("location_id") && c.after.location_id != null && !one(c.d, "SELECT 1 FROM locations WHERE id = ? AND active = 1", [c.after.location_id]))
                throw bad("The pharmacy is inactive: choose another");
            const n = c.before ? c.d.get("SELECT COUNT(*) n FROM patients WHERE department_id = ? AND active = 1", [c.before.id]).n : 0;
            if (n && c.changed.has("location_id"))
                c.warn(`Patients who moved to the other pharmacy's screens: ${n}`);
            if (n && c.changed.has("active") && !Number(c.after.active))
                c.warn(`Patients still in this department: ${n}`);
        },
    },
    routes: { label: "Routes", group: "setup", mode: "edit", add: true, delete: true, name: "r.name", sort: [["name", "asc"]], cols: { name: e(undefined, { required: true, maxLen: 60 }), active: e("bool") } },
    frequencies: { label: "Frequencies", group: "setup", mode: "edit", add: true, delete: true, name: "COALESCE(r.description, r.hours)", sort: [["hours", "asc"]],
        cols: { hours: e("number", { min: 1 / 12, max: 1440, label: "Hours between doses", required: true }), description: e(undefined, { maxLen: 120 }) } },
    dose_times: { label: "Dose times", group: "setup", mode: "edit", add: true, delete: true, name: "r.time", sort: [["time", "asc"]], cols: { time: e("time", { required: true }) } },
    patient_statuses: {
        label: "Patient statuses", group: "setup", mode: "edit", add: true, delete: true, name: "r.name", sort: [["name", "asc"]], cols: { name: e(undefined, { required: true, maxLen: 60 }) },
        // kept as text on the patients: a rename is carried over (as Admin → Lookups does)
        after(c) { if (c.before && c.changed.has("name"))
            c.d.run("UPDATE patients SET status = ? WHERE status = ?", [c.after.name, c.before.name]); },
    },
    order_types: { label: "Order types", group: "setup", mode: "read", name: "r.name", sort: [["sort", "asc"]], note: "Part of the system: the daily run depends on them." },
    dispense_types: { label: "Dispense types", group: "setup", mode: "read", name: "r.name", note: "Part of the system: the reports depend on them.", cols: { legacy_name: { hide: true } } },
    operations: { label: "Operations", group: "setup", mode: "edit", add: true, delete: true, name: "r.name", sort: [["name", "asc"]], cols: { op_no: e(undefined, { label: "Operation no." }), name: e(undefined, { required: true, maxLen: 200 }), location_id: e("ref"), active: e("bool") } },
    carts: { label: "Emergency carts", group: "setup", mode: "edit", add: true, delete: true, name: "r.name", sort: [["name", "asc"]],
        cols: { location_id: e("ref", { required: true }), department_id: e("ref"), name: e(undefined, { required: true, maxLen: 80 }), kind: e("enum", { options: opt(["emergency", "Emergency cart"], ["ward_stock", "Ward stock"]) }),
            check_every_days: e("int", { min: 1, max: 366, label: "Checked every (days)" }), active: e("bool") } },
    cart_items: { label: "Cart contents", group: "setup", mode: "edit", add: true, delete: true, name: "(SELECT COALESCE(NULLIF(i.selection_name, ''), i.name) FROM items i WHERE i.id = r.item_id)",
        cols: { cart_id: { add: true, required: true, label: "Cart", why: "Delete this line and add it to the right cart" }, item_id: { add: true, required: true, why: "Delete this line and add the right item" }, par_qty: e("number", { min: 0, label: "Should hold", required: true }) } },
    fridges: { label: "Fridges", group: "setup", mode: "edit", add: true, delete: true, name: "r.name", sort: [["name", "asc"]],
        cols: { location_id: e("ref", { required: true }), name: e(undefined, { required: true, maxLen: 80 }), min_c: e("number", { min: -90, max: 30, label: "Lowest °C" }), max_c: e("number", { min: -90, max: 40, label: "Highest °C" }),
            readings_per_day: e("int", { min: 1, max: 24, label: "Readings a day" }), active: e("bool") },
        check(c) { if (c.after.min_c != null && c.after.max_c != null && Number(c.after.min_c) >= Number(c.after.max_c))
            throw bad("The lowest temperature must be below the highest"); } },
    inspection_areas: { label: "Places to inspect", group: "setup", mode: "edit", add: true, delete: true, name: "r.name", sort: [["name", "asc"]],
        cols: { location_id: e("ref", { required: true }), name: e(undefined, { required: true, maxLen: 120 }), kind: e("enum", { required: true, options: opt(["pharmacy", "Pharmacy"], ["store", "Store"], ["ward", "Ward"]) }), department_id: e("ref"),
            every_days: e("int", { min: 1, max: 366, label: "Every (days)" }), active: e("bool") } },
    inspection_items: { label: "Inspection checklist", group: "setup", mode: "edit", add: true, delete: true, name: "r.text", sort: [["sort", "asc"]],
        cols: { text: e("long", { required: true, label: "Check" }), text_ar: e("long", { label: "Check (Arabic)" }), for_pharmacy: e("bool", { label: "Pharmacies" }), for_store: e("bool", { label: "Stores" }), for_ward: e("bool", { label: "Wards" }), sort: e("int", { label: "Place in the list" }), active: e("bool") } },
    chat_rooms: { label: "Message rooms", group: "setup", mode: "edit", name: "r.name", cols: { name: e(undefined, { required: true, maxLen: 60 }), active: e("bool") } },
    his_maps: { label: "Hospital system codes", group: "setup", mode: "read", name: "r.code", note: "Changed in Admin → Hospital system.", fixAt: { path: "/admin/his", label: "Hospital system" } },
    settings: { label: "Settings", group: "setup", mode: "read", name: "r.key", note: "Changed in Admin → Settings, where each value is checked.", fixAt: { path: "/admin/settings", label: "Settings" }, cols: { key: { label: "Setting" } } },
    // (1.78) the limits, rules and cards decide what a pharmacist is told: changed on their own screens
    lab_tests: { label: "Lab tests and limits", group: "setup", mode: "read", name: "r.name", sort: [["sort", "asc"]], note: "Changed in Clinical → Lab results → Tests and limits.", fixAt: { path: "/clinical", label: "Clinical" },
        cols: { code: { hide: true }, name_ar: { label: "Name (Arabic)" }, low: { label: "Low below" }, high: { label: "High above" }, crit_low: { label: "Critical at or below" }, crit_high: { label: "Critical at or above" }, source: { label: "Source" }, limits_by: { label: "Limits typed by" }, limits_at: { label: "Limits typed" } } },
    lab_monitor_rules: { label: "Monitoring rules", group: "setup", mode: "read", name: "r.value", sort: [["id", "asc"]], note: "Changed in Clinical → Lab results → Monitoring rules.", fixAt: { path: "/clinical", label: "Clinical" },
        cols: { value: { label: "Medicine" }, test_id: { label: "Test" }, timing: { label: "Counted in" }, n: { label: "Days or dose" }, source: { label: "Source" } } },
    iv_cards: { label: "IV preparation cards", group: "setup", mode: "read", name: "(SELECT COALESCE(NULLIF(i.selection_name, ''), i.name) FROM items i WHERE i.id = r.item_id)", sort: [["id", "desc"]], note: "Changed in Clinical → IV preparation → Preparation cards.", fixAt: { path: "/clinical", label: "Clinical" },
        cols: { version: { label: "Version" }, vial_amount: { label: "Drug in a vial" }, vial_unit: { label: "Vial unit" }, solvent: { label: "Solvent" }, solvent_ml: { label: "Solvent added (ml)" }, vial_ml: { label: "Volume in the vial (ml)" }, diluents: { hide: true },
            final_ml: { label: "Final volume (ml)" }, conc_min: { label: "Lowest concentration" }, conc_max: { label: "Highest concentration" }, rate: { label: "Rate" }, room_hours: { label: "Hours at room temperature" }, fridge_hours: { label: "Hours in the fridge" },
            protect_light: { type: "bool", label: "Protect from light" }, source: { label: "Source" }, written_at: { label: "Written" }, approved_at: { label: "Approved" }, ended_by: { label: "Ended by" }, ended_at: { label: "Ended" }, end_reason: { label: "Why ended" } } },
    /* ---------------- templates and kits ---------------- */
    order_templates: { label: "Order templates", group: "templates", mode: "edit", add: true, delete: true, name: "r.name", sort: [["name", "asc"]], cols: { name: e(undefined, { required: true, maxLen: 120 }), location_id: e("ref", { required: true }), active: e("bool") } },
    order_template_lines: {
        label: "Order template lines", group: "templates", mode: "edit", add: true, delete: true, name: "(SELECT COALESCE(NULLIF(i.selection_name, ''), i.name) FROM items i WHERE i.id = r.item_id)", sort: [["template_id", "asc"], ["display_offset", "asc"]],
        note: "The safety checks run when a template is loaded onto a patient.",
        cols: { template_id: e("ref", { required: true, label: "Template" }), item_id: e("ref", { required: true }), sec_item_id: e("ref", { label: "Additional item" }), dose: e(), qty_per_dose: e("number", { min: 0.001, label: "Quantity per dose" }),
            frequency_hours: e("number", { min: 1 / 12, max: 1440, label: "Every (hours)" }), drip_rate: e("number", { min: 0, label: "Drip rate" }), route: e(), duration_days: e("number", { min: 0, label: "Days" }), order_type: e("ref", { ref: "order_types", label: "Type" }), notes: e("long"),
            first_dose_time: e("time", { label: "First dose" }), display_offset: e("int", { label: "Place in the list" }), drug_amount: e(undefined, { label: "Drug in the bag" }), bag_volume_ml: e("number", { min: 0, label: "Bag volume (ml)" }) },
    },
    rx_templates: { label: "Walk-in templates", group: "templates", mode: "edit", add: true, delete: true, name: "r.name", sort: [["name", "asc"]], cols: { name: e(undefined, { required: true, maxLen: 120 }), location_id: e("ref", { required: true }), active: e("bool") } },
    rx_template_lines: { label: "Walk-in template lines", group: "templates", mode: "edit", add: true, delete: true, name: "(SELECT COALESCE(NULLIF(i.selection_name, ''), i.name) FROM items i WHERE i.id = r.item_id)", sort: [["template_id", "asc"], ["line_no", "asc"]],
        cols: { template_id: e("ref", { required: true, label: "Template" }), line_no: e("int", { min: 0, label: "Line" }), ...LINE_COLS, item_id: e("ref", { required: true }) } },
    operation_kits: { label: "Operation kits", group: "templates", mode: "edit", add: true, delete: true, name: "(SELECT o.name FROM operations o WHERE o.id = r.operation_id)", sort: [["operation_id", "asc"]],
        cols: { operation_id: e("ref", { required: true, label: "Operation" }), location_id: e("ref", { required: true }), active: e("bool"), notes: e("long") } },
    operation_kit_lines: { label: "Kit contents", group: "templates", mode: "edit", add: true, delete: true, name: "(SELECT COALESCE(NULLIF(i.selection_name, ''), i.name) FROM items i WHERE i.id = r.item_id)", sort: [["kit_id", "asc"]],
        cols: { kit_id: e("ref", { required: true, label: "Kit" }), item_id: e("ref", { required: true }), default_qty: e("number", { min: 0, label: "Quantity" }), active: e("bool") } },
    operation_kit_exclusions: { label: "Kit exclusions", group: "templates", mode: "edit", add: true, delete: true, name: "(SELECT COALESCE(NULLIF(i.selection_name, ''), i.name) FROM items i WHERE i.id = r.item_id)",
        cols: { location_id: e("ref", { required: true }), item_id: e("ref", { required: true }), active: e("bool"), reason: e("long") } },
    /* ---------------- records ---------------- */
    interventions: {
        label: "Interventions", group: "records", mode: "checked", patients: true, name: "r.problem", sort: [["id", "desc"]], note: "Added on the Records screen.", fixAt: { path: "/records", label: "Records" },
        cols: { kind: e("enum", { required: true, options: INTERVENTION_KINDS.map((k) => ({ value: k, label: KIND_LABELS()[k] ?? k })) }), problem: e("long", { required: true }), recommendation: e("long"), prescriber: e(),
            outcome: e("enum", { required: true, options: opt(["pending", "Waiting"], ["accepted", "Accepted"], ["modified", "Accepted with a change"], ["rejected", "Not accepted"]) }), significance: e("enum", { options: opt(["minor", "Minor"], ["moderate", "Moderate"], ["major", "Major"]) }) },
    },
    cd_checks: { label: "Controlled medicine counts", group: "records", mode: "read", name: "'#' || r.id", sort: [["id", "desc"]], note: HISTORY, fixAt: { path: "/records", label: "Records" } },
    cd_waste: { label: "Controlled medicine waste", group: "records", mode: "read", patients: true, name: "'#' || r.id", sort: [["id", "desc"]], note: HISTORY, fixAt: { path: "/records", label: "Records" }, cols: { run_id: { hide: true } } },
    fridge_readings: { label: "Fridge temperatures", group: "records", mode: "read", name: "r.at", sort: [["id", "desc"]], note: HISTORY, cols: { temp_c: { label: "Temperature °C" }, min_c: { label: "Lowest °C" }, max_c: { label: "Highest °C" }, out_of_range: { type: "bool", label: "Out of range" } } },
    cart_checks: { label: "Cart checks", group: "records", mode: "read", name: "r.at", sort: [["id", "desc"]], note: HISTORY, cols: { cart_id: { label: "Cart" } } },
    cart_check_lines: { label: "Cart check lines", group: "records", mode: "read", name: "(SELECT i.name FROM items i WHERE i.id = r.item_id)", sort: [["check_id", "desc"]], note: HISTORY, cols: { check_id: { label: "Cart check" } } },
    destruction_records: { label: "Destruction records", group: "records", mode: "read", name: "COALESCE(r.reference, '#' || r.id)", sort: [["id", "desc"]], note: HISTORY },
    destruction_lines: { label: "Destroyed batches", group: "records", mode: "read", name: "'#' || r.id", sort: [["id", "desc"]], note: HISTORY, cols: { record_id: { label: "Destruction record" }, movement_id: { type: "int", label: "Stock movement no." } } },
    adr_reports: { label: "Side-effect reports", group: "records", mode: "read", patients: true, name: "'#' || r.id", sort: [["id", "desc"]], note: "Changed on the report itself, in Records.", fixAt: { path: "/records", label: "Records" }, cols: { naranjo: { hide: true } } },
    adr_medicines: { label: "Side-effect report medicines", group: "records", mode: "read", patients: true, name: "r.name", sort: [["id", "desc"]], note: "Changed on the report itself, in Records.", cols: { report_id: { label: "Report" } } },
    med_errors: { label: "Medication errors", group: "records", mode: "read", patients: true, name: "r.ref", sort: [["id", "desc"]], note: "Changed on the report itself, in Records.", fixAt: { path: "/records", label: "Records" } },
    med_error_items: { label: "Medication error medicines", group: "records", mode: "read", patients: true, name: "r.name", sort: [["id", "desc"]], note: "Changed on the report itself, in Records.", cols: { error_id: { label: "Report" } } },
    inspections: { label: "Inspections", group: "records", mode: "read", name: "r.at", sort: [["id", "desc"]], note: HISTORY, cols: { area_id: { label: "Place" } } },
    inspection_results: { label: "Inspection answers", group: "records", mode: "read", name: "r.text", sort: [["id", "desc"]], note: HISTORY, cols: { inspection_id: { label: "Inspection" }, item_id: { label: "Checklist line" } } },
    // (1.78) the pharmacy desk
    shift_handovers: { label: "Shift handovers", group: "records", mode: "read", name: "r.at", sort: [["id", "desc"]], note: HISTORY, fixAt: { path: "/desk", label: "Pharmacy desk" }, cols: { from_user_id: { label: "Handed over by" }, figures: { hide: true } } },
    shift_notes: { label: "Shift notes", group: "records", mode: "read", patients: true, name: "r.text", sort: [["id", "desc"]], note: "Changed on the Pharmacy desk, by whoever wrote it.", fixAt: { path: "/desk", label: "Pharmacy desk" }, cols: { text: { label: "Note" }, urgent: { type: "bool", label: "Urgent" }, handover_id: { label: "Handover" }, done_note: { label: "What was done" } } },
    tasks: { label: "Tasks", group: "records", mode: "read", patients: true, name: "r.title", sort: [["id", "desc"]], note: "Changed on the Pharmacy desk.", fixAt: { path: "/desk?tab=tasks", label: "Pharmacy desk" }, cols: { title: { label: "Task" }, user_id: { label: "For" }, repeat: { label: "Repeats" }, due_at: { label: "Due" }, anchor: { hide: true }, ended_at: { label: "Ended" }, ended_by: { label: "Ended by" } } },
    task_done: { label: "Tasks done", group: "records", mode: "read", patients: true, name: "r.done_at", sort: [["id", "desc"]], note: HISTORY, cols: { task_id: { label: "Task" }, due_at: { label: "Due" }, missed: { label: "Times missed" } } },
    drug_questions: { label: "Medicine questions", group: "records", mode: "read", patients: true, name: "r.question", sort: [["id", "desc"]], note: "Changed on the Pharmacy desk.", fixAt: { path: "/desk?tab=questions", label: "Pharmacy desk" },
        cols: { asked_at: { label: "Asked" }, asker_kind: { label: "Asked by" }, asker_name: { label: "Name" }, contact: { label: "Phone or extension" }, refs: { label: "References" }, minutes: { label: "Minutes taken" }, answered_by: { label: "Answered by" }, answered_at: { label: "Answered" }, checked_at: { label: "Checked" }, check_note: { label: "Checking note" } } },
    drug_question_items: { label: "Medicine question medicines", group: "records", mode: "read", patients: true, name: "r.name", sort: [["id", "desc"]], note: "Changed on the question itself.", cols: { question_id: { label: "Question" } } },
    policies: { label: "Policies", group: "setup", mode: "read", name: "r.title", sort: [["title", "asc"]], note: "Changed on the Pharmacy desk.", fixAt: { path: "/desk?tab=policies", label: "Pharmacy desk" }, cols: { archived_at: { label: "Taken out of use" }, archived_by: { label: "Taken out by" } } },
    policy_versions: { label: "Policy versions", group: "setup", mode: "read", name: "'v' || r.version", sort: [["id", "desc"]], note: "A published version is never changed.", cols: { policy_id: { label: "Policy" }, effective_on: { label: "In force from" }, review_on: { label: "Next review" }, body: { label: "Text" }, change_note: { label: "What changed" }, published_by: { label: "Published by" }, published_at: { label: "Published" }, reviewed_on: { label: "Reviewed" } } },
    policy_reads: { label: "Policies read", group: "records", mode: "read", name: "r.at", sort: [["id", "desc"]], note: HISTORY, cols: { version_id: { label: "Policy version" } } },
    training_records: { label: "Training", group: "records", mode: "read", name: "r.topic", sort: [["id", "desc"]], note: "Changed on the Pharmacy desk.", fixAt: { path: "/desk?tab=training", label: "Pharmacy desk" }, cols: { user_id: { label: "Person" }, person: { label: "Person without an account" }, held_on: { label: "Date" } } },
    safety_alerts: { label: "Safety warnings shown", group: "records", mode: "read", patients: true, name: "r.message", sort: [["id", "desc"]], note: HISTORY, cols: { alert_key: { hide: true }, ref: { label: "Reference" } } },
    /* ---------------- history and accounts ---------------- */
    audit_log: { label: "Audit log", group: "history", mode: "read", patients: true, name: "r.action", sort: [["id", "desc"]], note: "Who did what: never changed. Admin → Audit log says it in words.", fixAt: { path: "/admin/audit", label: "Audit log" } },
    chat_messages: { label: "Messages", group: "history", mode: "read", patients: true, name: "r.at", sort: [["id", "desc"]], note: HISTORY, cols: { from_location_id: { label: "From" }, to_location_id: { label: "To" }, from_user_id: { label: "Written by" }, body: { label: "Message" } } },
    problem_reports: { label: "Problem reports", group: "history", mode: "read", patients: true, name: "r.at", sort: [["id", "desc"]], note: HISTORY, cols: { context: { hide: true }, pc: { label: "PC" } } },
    users: { label: "User accounts", group: "history", mode: "read", name: "r.display_name", sort: [["display_name", "asc"]], note: "Changed in Admin → Users.", fixAt: { path: "/admin/users", label: "Users" },
        cols: { totp_enabled: { type: "bool", label: "Two-step sign-in" }, totp_last_step: { hide: true }, pin_failures: { hide: true }, totp_failures: { hide: true }, totp_locked_until: { hide: true }, seen_version: { hide: true }, must_change_password: { hide: true }, role: { label: "Level" }, role_id: { label: "Role" } } },
    roles: { label: "Roles", group: "history", mode: "read", name: "r.name", sort: [["sort", "asc"]], note: "Changed in Admin → Roles.", fixAt: { path: "/admin/roles", label: "Roles" }, cols: { permissions: { hide: true } } },
};
function KIND_LABELS() {
    return { dose: "Dose", interaction: "Interaction", allergy: "Allergy", duplicate: "Duplicate", renal: "Kidney", route: "Route", iv_compatibility: "IV compatibility", indication: "Indication", monitoring: "Monitoring", other: "Other" };
}
/** What a column is called when its table does not say: the names used across tables. */
export const LABELS = {
    id: "ID", at: "When", name: "Name", active: "Active", notes: "Notes", note: "Note", reason: "Reason", status: "Status", kind: "Kind", type: "Type", qty: "Quantity", unit: "Unit", route: "Route", dose: "Dose", form: "Form", class: "Class",
    item_id: "Item", location_id: "Pharmacy", department_id: "Department", patient_id: "Patient", patient_name: "Patient name", user_id: "By", witness_id: "Witness", order_id: "Order", batch_id: "Batch", operation_id: "Operation", supplier_id: "Supplier",
    created_at: "Created", updated_at: "Changed", created_by: "Created by", updated_by: "Changed by", decided_by: "Decided by", decided_at: "Decided", reviewed_by: "Reviewed by", reviewed_at: "Reviewed", released_by: "Released by", released_at: "Released", release_note: "Release note",
    verified_by: "Verified by", verified_at: "Verified", written_by: "Written by", checked_by: "Second pharmacist", approved_by: "Approved by", approved_on: "Approved on", closed_by: "Closed by", closed_at: "Closed", closed_note: "Closing note", resolved_by: "Settled by", resolved_at: "Settled",
    requested_by: "Requested by", requested_at: "Requested", issued_by: "Issued by", issued_at: "Issued", received_by: "Received by", received_at: "Received", from_location_id: "From pharmacy", to_location_id: "To pharmacy", from_batch_id: "From batch", to_batch_id: "To batch",
    batch_no: "Batch no.", expiry_date: "Expiry", unit_cost: "Unit cost", unit_price: "Unit price", reference: "Reference", ref: "Reference", conc: "Strength", line_no: "Line", sent_at: "Sent", done_by: "Done by", done_at: "Done", display_name: "Name", username: "Username", last_login_at: "Last sign-in",
    // columns whose own name does not read as words
    reconciled_at: "Reconciled", discharge_at: "Reviewed at discharge", discharge_by: "Reviewed at discharge by", frequency_hours: "Hours between doses", frequency_text: "Frequency in words",
    qty_requested: "Quantity requested", qty_issued: "Quantity issued", item_count: "Items in it", entity: "Kind of record", entity_id: "Record", ui_lang: "Language", by_name: "Sent by", is_regular: "Regular",
    weight_kg: "Weight (kg)", serious_other: "Other serious reason", reporter_kind: "Reporter's job", reporter_other: "Reporter's other job", reporter_name: "Reporter's name", reporter_specialty: "Reporter's specialty",
    reporter_address: "Reporter's address", reporter_email: "Reporter's email", reporter_phone: "Reporter's phone", reported_at: "Reported", prescriber_told_at: "Prescriber told", sent_on: "Sent on", sent_how: "Sent how",
    sent_reference: "Reference when sent", analysed_at: "Analysed", occurred_on: "Happened on", text_ar: "Text (Arabic)", due_on: "Correct by", read_at: "Read", reply_at: "Replied", reply_by: "Replied by", reply_seen_at: "Reply seen",
    no: "Number", seal_no: "Seal number", held_on: "Date held", pack_version: "Starter pack version", edited: "Edited here", level: "Level", sort: "Place in the list", dispense_id: "Dispensing line", discharge: "At discharge", out_since: "Out of stock since",
};
