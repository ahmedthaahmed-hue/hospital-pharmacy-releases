import { SETTINGS } from "../../core/settings.js";
/** The kinds the filter offers, each by the action keys it covers (the first kind that matches a key wins). */
export const AUDIT_KINDS = [
    ["dispensing", ["dispense.", "runs.", "walkin.", "rx_template.", "ivprep."]],
    ["orders", ["order.", "order_template.", "operation.", "his.order.", "stewardship."]],
    ["patients", ["patient.", "his.", "medrec.", "records.intervention", "labs."]],
    ["stock", ["stock.", "transfer.", "po.", "supplier.", "barcode.", "items.", "item.", "records.cd_check", "records.cd_waste", "records.controlled_flag", "destruction."]],
    ["users", ["auth.", "admin.user.", "admin.role.", "admin.session.", "phone."]],
    ["settings", ["admin.settings.", "admin.location.", "admin.department.", "admin.lookup.", "admin.layout.", "labels.", "safety.", "print.", "ai.key.", "tables."]],
];
export function auditKind(action) {
    for (const [k, prefixes] of AUDIT_KINDS)
        if (prefixes.some((p) => action.startsWith(p)))
            return k;
    return "other";
}
/** SQL condition (and its parameters) for the rows of one kind, on audit_log aliased `a`. */
export function auditKindSql(kind) {
    const any = (prefixes) => ({ sql: prefixes.map(() => "substr(a.action, 1, length(?)) = ?").join(" OR "), params: prefixes.flatMap((p) => [p, p]) });
    const i = AUDIT_KINDS.findIndex(([k]) => k === kind);
    const earlier = (i < 0 ? AUDIT_KINDS : AUDIT_KINDS.slice(0, i)).flatMap(([, p]) => p);
    const not = earlier.length ? any(earlier) : null;
    if (i < 0)
        return { sql: `NOT (${not.sql})`, params: not.params };
    const own = any(AUDIT_KINDS[i][1]);
    return not ? { sql: `(${own.sql}) AND NOT (${not.sql})`, params: [...own.params, ...not.params] } : { sql: `(${own.sql})`, params: own.params };
}
const NAME_SQL = {
    patient: "SELECT id, name AS n FROM patients WHERE id IN",
    item: "SELECT id, name AS n FROM items WHERE id IN",
    user: "SELECT id, display_name AS n FROM users WHERE id IN",
    location: "SELECT id, name AS n FROM locations WHERE id IN",
    department: "SELECT id, name AS n FROM departments WHERE id IN",
    operation: "SELECT id, name AS n FROM operations WHERE id IN",
    order_template: "SELECT id, name AS n FROM order_templates WHERE id IN",
    rx_template: "SELECT id, name AS n FROM rx_templates WHERE id IN",
    supplier: "SELECT id, name AS n FROM suppliers WHERE id IN",
    role: "SELECT id, name AS n FROM roles WHERE id IN",
    fridge: "SELECT id, name AS n FROM fridges WHERE id IN",
    cart: "SELECT id, name AS n FROM carts WHERE id IN",
    batch: "SELECT id, batch_no AS n, item_id AS item FROM batches WHERE id IN",
    walkin_ticket: "SELECT id, patient_name AS n FROM walkin_tickets WHERE id IN",
    order_type: "SELECT code AS id, name AS n FROM order_types WHERE code IN",
    // records that lead to others (looked up first): an order to its patient and item…
    order: "SELECT id, patient_id AS patient, item_id AS item FROM medication_orders WHERE id IN",
    purchase_order: "SELECT id, supplier_id AS supplier FROM purchase_orders WHERE id IN",
    intervention: "SELECT id, patient_id AS patient FROM interventions WHERE id IN",
    order_template_line: "SELECT id, template_id AS order_template, item_id AS item FROM order_template_lines WHERE id IN",
    rx_template_line: "SELECT id, template_id AS rx_template, item_id AS item FROM rx_template_lines WHERE id IN",
    walkin_line: "SELECT id, ticket_id AS walkin_ticket, item_id AS item FROM walkin_lines WHERE id IN",
    operation_kit: "SELECT id, operation_id AS operation, location_id AS location FROM operation_kits WHERE id IN",
    operation_kit_line: "SELECT id, kit_id AS operation_kit, item_id AS item FROM operation_kit_lines WHERE id IN",
    transfer: "SELECT id, from_location_id AS location, to_location_id AS location2 FROM transfers WHERE id IN",
};
/** Looked up in this order: a line leads to its kit, the kit to its operation, an order to its patient and item. */
const FIRST = ["operation_kit_line", "order_template_line", "rx_template_line", "walkin_line", "order", "purchase_order", "intervention", "transfer", "operation_kit"];
class Names {
    want = new Map();
    rows = new Map();
    ask(t, id) {
        if (id == null || id === "")
            return;
        if (!this.want.has(t))
            this.want.set(t, new Set());
        this.want.get(t).add(String(id));
    }
    load(d) {
        const fetch = (t) => {
            const ids = [...(this.want.get(t) ?? [])].filter((id) => !this.rows.get(t)?.has(id));
            if (!ids.length)
                return;
            const got = this.rows.get(t) ?? new Map();
            for (let i = 0; i < ids.length; i += 500) {
                const part = ids.slice(i, i + 500);
                try {
                    for (const r of d.all(`${NAME_SQL[t]} (${part.map(() => "?").join(",")})`, part))
                        got.set(String(r.id), r);
                }
                catch { /* a table this database does not have (yet): its names stay as ids */ }
            }
            this.rows.set(t, got);
        };
        for (const t of FIRST) {
            fetch(t);
            for (const r of this.rows.get(t)?.values() ?? [])
                for (const [k, v] of Object.entries(r)) {
                    if (k === "id")
                        continue;
                    this.ask((k === "location2" ? "location" : k), v);
                }
        }
        for (const t of Object.keys(NAME_SQL))
            if (!FIRST.includes(t))
                fetch(t);
    }
    row(t, id) { return id == null ? undefined : this.rows.get(t)?.get(String(id)); }
    /** The record's name, or its id when it has none (deleted since, or never named). */
    name(t, id) {
        const n = this.row(t, id)?.n;
        return n != null && String(n).trim() !== "" ? String(n) : id == null || id === "" ? "?" : `#${id}`;
    }
}
/* ---------------- values ---------------- */
const fmtDate = (v) => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(v); return m ? `${m[3]}/${m[2]}/${m[1]}` : v; };
const fmtNum = (n) => String(Math.round(n * 1000) / 1000);
function show(v) {
    if (v == null || v === "")
        return null;
    if (typeof v === "boolean")
        return v ? "Yes" : "No";
    if (typeof v === "number")
        return fmtNum(v);
    if (Array.isArray(v))
        return v.map((x) => show(x) ?? "—").join(", ");
    if (typeof v === "object")
        return JSON.stringify(v);
    const s = String(v);
    return /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?/.test(s) ? fmtDate(s) + (s.length > 10 ? ` ${s.slice(11, 16)}` : "") : s;
}
const STATUS = { active: "Active", hold: "On hold", stopped: "Stopped" };
/** Field names shown for the keys the forms send: pairs, so tools/i18n/extract.mjs finds each one for the Arabic UI. */
const FIELD = new Map([
    ["itemId", "Item"], ["secItemId", "Additional item"], ["dose", "Dose"], ["frequencyHours", "Frequency"],
    ["dripRate", "Drip rate"], ["qtyPerDose", "Qty per dose"], ["route", "Route"], ["orderType", "Order type"],
    ["startDate", "Start date"], ["firstDoseTime", "First dose"], ["durationDays", "Duration (days)"],
    ["status", "Status"], ["notes", "Notes"], ["name", "Name"], ["departmentId", "Department"], ["coverage", "Coverage"],
    ["diagnosis", "Diagnosis"], ["dob", "Date of birth"], ["operationId", "Operation"], ["sex", "Sex"],
    ["weightKg", "Weight (kg)"], ["heightCm", "Height (cm)"], ["allergyStatus", "Allergies"],
    ["selectionName", "Selection name"], ["activeIngredient", "Active ingredient"], ["strength", "Strength"],
    ["strengthUnit", "Strength unit"], ["form", "Form"], ["class", "Class"], ["type", "Type"], ["unit", "Unit"],
    ["special", "Special"], ["defaultDose", "Default dose"], ["defaultFrequency", "Default frequency"],
    ["defaultRoute", "Default route"], ["defaultNotes", "Default notes"], ["useWindow", "Use window"],
    ["custodyPage", "Custody book page"], ["displayName", "Display name"], ["username", "Username"], ["role", "Role"],
    ["roleId", "Role"], ["locationId", "Pharmacy"], ["active", "Active"], ["qty", "Quantity"],
    ["defaultQty", "Default quantity"], ["highAlert", "High alert"], ["maxDailyDose", "Maximum daily dose"],
    ["reason", "Reason"], ["outcome", "Outcome"], ["minC", "Lowest °C"], ["maxC", "Highest °C"],
    ["readingsPerDay", "Readings a day"], ["permissions", "Permissions"], ["description", "Description"],
    ["phone", "Phone"], ["conc", "Strength"], ["text", "Medicine"], ["source", "Source"], ["frequencyText", "Frequency"],
    ["abx", "Antimicrobial"], ["restricted", "Restricted"], ["group", "Group"],
]);
const humanize = (k) => { const s = k.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_.]/g, " ").toLowerCase(); return s.charAt(0).toUpperCase() + s.slice(1); };
const SETTING_LABEL = new Map(SETTINGS.map((s) => [s.key, s.label]));
const summary = (text, ...values) => ({ text, values, changes: [] });
const withChanges = (x, changes) => ({ ...x, changes });
/** A value of a field, with ids turned into names. */
function valueOf(c, key, v) {
    if (v == null || v === "")
        return { v: null };
    switch (key) {
        case "itemId":
        case "secItemId": return { v: c.n.name("item", v) };
        case "departmentId": return { v: c.n.name("department", v) };
        case "operationId": return { v: c.n.name("operation", v) };
        case "locationId": return { v: c.n.name("location", v) };
        case "roleId": return { v: c.n.name("role", v) };
        case "orderType": return { v: c.n.name("order_type", v) };
        case "status": return STATUS[String(v)] ? { v: STATUS[String(v)], ui: true } : { v: show(v) };
        case "frequencyHours": return { v: `${fmtNum(Number(v))} h` };
        case "sex": return { v: v === "M" ? "Male" : v === "F" ? "Female" : String(v), ui: true };
        case "allergyStatus": return { v: v === "nka" ? "No known allergies" : v === "has" ? "Has allergies" : "Unknown", ui: true };
        case "active":
        case "highAlert": return { v: v ? "Yes" : "No", ui: true };
        default: return { v: show(v) };
    }
}
const ID_KEYS = [["itemId", "item"], ["secItemId", "item"], ["departmentId", "department"], ["operationId", "operation"], ["locationId", "location"],
    ["roleId", "role"], ["orderType", "order_type"], ["patientId", "patient"], ["fromDepartmentId", "department"], ["fromLocationId", "location"],
    ["toLocationId", "location"], ["templateId", "order_template"], ["supplierId", "supplier"], ["kitId", "operation_kit"], ["ticketId", "walkin_ticket"], ["witness", "user"]];
/** Ask for the names of the ids in these details (and in a `before` map). */
function askIds(c, d = c.d) {
    if (!d || typeof d !== "object")
        return;
    for (const [k, tab] of ID_KEYS)
        if (d[k] != null)
            c.n.ask(tab, d[k]);
    if (d.before && typeof d.before === "object")
        askIds(c, d.before);
}
function change(c, key, from, to, label) {
    const f = valueOf(c, key, from), tv = valueOf(c, key, to);
    return { field: label ?? FIELD.get(key) ?? humanize(key), from: f.v, to: tv.v, ...(f.ui || tv.ui ? { ui: true } : {}) };
}
/** Changes from a `before` map next to the new values (order and patient edits since 1.67). */
function fromBefore(c) {
    const b = c.d.before;
    if (!b || typeof b !== "object")
        return [];
    return Object.keys(b).map((k) => change(c, k, b[k], c.d[k]));
}
/** Changes kept as { field: [before, after] } (items, safety) or { key: { from, to } } (settings). */
function pairs(c, skip = []) {
    return Object.entries(c.d).filter(([k, v]) => !skip.includes(k) && Array.isArray(v) && v.length === 2).map(([k, [f, to]]) => change(c, k, f, to));
}
/** The values a form sent (older rows, without a `before`): shown as the new values. */
function sent(c, skip) {
    return Object.entries(c.d).filter(([k, v]) => !skip.includes(k) && v !== undefined && typeof v !== "object").map(([k, v]) => change(c, k, undefined, v));
}
const QUIET = ["phone", "ownerRemote", "remoteBy", "remoteRole", "safety", "before", "editedAfterDispense", "warnings"];
/** (1.77) Tables: the record and table as they were called then, and each corrected field before and after. */
const nm = (c) => String(c.d.name ?? c.id ?? "");
const tb = (c) => String(c.d.table ?? "");
const corrected = (c) => (Array.isArray(c.d.changes) ? c.d.changes : []).map((x) => ({ field: String(x.field), from: show(x.from), to: show(x.to) }));
const qty = (v) => (typeof v === "number" ? fmtNum(v) : String(v ?? "?"));
const linesOf = (d) => (Array.isArray(d.lines) ? d.lines : []);
const patientOf = (c) => c.n.name("patient", c.d.patientId ?? (c.a.entity === "patient" ? c.id : null));
const orderItem = (c) => c.n.name("item", c.n.row("order", c.id)?.item ?? c.d.itemId);
const orderPatient = (c) => c.n.name("patient", c.n.row("order", c.id)?.patient ?? c.d.patientId);
const askOrder = (c) => { c.n.ask("order", c.id); askIds(c); };
const askPatient = (c) => { c.n.ask("patient", c.d.patientId ?? (c.a.entity === "patient" ? c.id : null)); askIds(c); };
const askItem = (c) => { c.n.ask("item", c.a.entity === "item" ? c.id : c.d.itemId); askIds(c); };
const askSupplier = (c) => c.n.ask("supplier", c.d.supplierId);
const supplierOf = (c) => c.n.name("supplier", c.d.supplierId);
const egp = (v) => Number(v ?? 0).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
const itemOf = (c) => c.n.name("item", c.a.entity === "item" && c.id ? c.id : c.d.itemId);
const askLines = (c) => { for (const l of linesOf(c.d)) {
    c.n.ask("item", l.itemId);
    c.n.ask("batch", l.batchId);
} };
/** "3 items: A, B, C" for a list of lines with item ids. */
function itemList(c) {
    const names = [...new Set(linesOf(c.d).map((l) => c.n.name("item", l.itemId ?? c.n.row("batch", l.batchId)?.item)))];
    return names.length > 3 ? `${names.slice(0, 3).join("، ")} …` : names.join("، ");
}
const ORDER_FIELD_TEXT = new Map([
    ["dose", "changed the dose of {0} for {1}"],
    ["frequencyHours", "changed how often {0} is given to {1}"],
    ["qtyPerDose", "changed the quantity per dose of {0} for {1}"],
    ["route", "changed the route of {0} for {1}"],
    ["startDate", "changed the start date of {0} for {1}"],
    ["firstDoseTime", "changed the first dose time of {0} for {1}"],
    ["durationDays", "changed the duration of {0} for {1}"],
    ["notes", "changed the notes on {0} for {1}"],
    ["itemId", "changed the item of an order for {1} (now {0})"],
    ["orderType", "changed the order type of {0} for {1}"],
    ["status", "changed the status of {0} for {1}"],
    ["dripRate", "changed the drip rate of {0} for {1}"],
]);
const HOME_DECISION_TEXT = new Map([
    ["continue", "continued the home medicine {0} of {1}"],
    ["stop", "stopped the home medicine {0} of {1}"],
    ["change", "changed the home medicine {0} of {1}"],
    ["hold", "put the home medicine {0} of {1} on hold"],
]);
const REVIEW_TEXT = new Map([
    ["continue", "reviewed {0} for {1} on day {2}: continue"],
    ["change", "reviewed {0} for {1} on day {2}: to be changed"],
    ["stop", "reviewed {0} for {1} on day {2}: stopped"],
]);
/** (1.78) A lab test's limits, as they were and as they are. */
const limitsOf = (c) => [["unit", "Unit"], ["low", "Low limit"], ["high", "High limit"], ["critLow", "Critical low limit"], ["critHigh", "Critical high limit"], ["source", "Source"]]
    .map(([k, field]) => ({ field, from: show(c.d.before?.[k]), to: show(c.d[k]) })).filter((x) => x.from !== x.to);
const whyOf = (c) => (c.d.reason ? [{ field: "Reason", from: null, to: String(c.d.reason) }] : []);
/** One side of an interaction rule: a text, or { kind, value } (it showed as "[object Object]" until 1.75). */
const side = (v) => (v && typeof v === "object" ? (v.kind === "group" ? humanize(String(v.value ?? "")) : String(v.value ?? "")) : String(v ?? ""));
const megabytes = (v) => fmtNum(Math.max(0, Math.round((Number(v) || 0) / 1024 ** 2)));
const RULES = {
    /* ---- dispensing ---- */
    "dispense.manual": { ask: askItem, say: (c) => summary("dispensed {0} × {1} to {2} by hand", qty(c.d.dispensed), itemOf(c), patientOf(c)) },
    "dispense.return": { ask: askItem, say: (c) => withChanges(summary("took back {0} × {1} from {2}", qty(c.d.qty), itemOf(c), patientOf(c)), c.d.batchNo ? [{ field: "Batch", from: null, to: `${c.d.batchNo}${c.d.expiry ? ` · ${fmtDate(String(c.d.expiry))}` : ""}` }] : []) },
    "runs.dispense": { say: (c) => summary("dispensed the daily run for {0}: {1} doses, {2} labels", fmtDate(String(c.d.date ?? "")), qty(c.d.counts?.dispensed), qty(c.d.counts?.labels)) },
    "runs.print": { say: (c) => summary("printed the daily run for {0}: {1} labels", fmtDate(String(c.d.date ?? "")), qty(c.d.counts?.labels)) },
    "runs.reprint": { say: (c) => summary("printed a run's labels again ({0} labels)", qty(c.d.labels)) },
    "walkin.create": { ask: (c) => c.n.ask("walkin_ticket", c.id), say: (c) => summary("started walk-in ticket {0}", `#${c.id}`) },
    "walkin.update": { ask: (c) => c.n.ask("walkin_ticket", c.id), say: (c) => withChanges(summary("edited walk-in ticket {0}", `#${c.id}`), sent(c, QUIET)) },
    "walkin.delete": { say: (c) => summary("deleted walk-in ticket {0}", `#${c.id}`) },
    "walkin.line_add": { ask: askItem, say: (c) => summary("added {0} to walk-in ticket {1}", itemOf(c), `#${c.d.ticketId ?? "?"}`) },
    "walkin.line_update": { ask: (c) => c.n.ask("walkin_line", c.id), say: (c) => withChanges(summary("changed {0} on walk-in ticket {1}", c.n.name("item", c.n.row("walkin_line", c.id)?.item), `#${c.n.row("walkin_line", c.id)?.walkin_ticket ?? "?"}`), sent(c, QUIET)) },
    "walkin.line_delete": { say: (c) => summary("removed a line from walk-in ticket {0}", `#${c.d.ticketId ?? "?"}`) },
    "walkin.clear": { say: (c) => summary("cleared walk-in ticket {0} ({1} lines)", `#${c.id}`, qty(c.d.removed)) },
    "walkin.apply_template": { ask: (c) => c.n.ask("rx_template", c.d.templateId), say: (c) => summary("filled walk-in ticket {0} from the Rx template {1}", `#${c.id}`, c.n.name("rx_template", c.d.templateId)) },
    "walkin.dispense": { ask: (c) => { c.n.ask("walkin_ticket", c.id); askLines(c); }, say: (c) => summary("dispensed walk-in ticket {0} for {1}: {2}", `#${c.id}`, c.n.name("walkin_ticket", c.id), itemList(c)) },
    "walkin.print": { say: (c) => summary("printed walk-in ticket {0} ({1} labels)", `#${c.id}`, qty(c.d.labels)) },
    "walkin.save_as_template": { ask: (c) => c.n.ask("rx_template", c.id), say: (c) => summary("saved walk-in ticket {0} as the Rx template {1}", `#${c.d.ticketId ?? "?"}`, c.n.name("rx_template", c.id)) },
    /* ---- orders ---- */
    "order.create": { ask: askOrder, say: (c) => summary("ordered {0} for {1}", c.n.name("item", c.d.itemId), c.n.name("patient", c.d.patientId)) },
    "order.update": {
        ask: askOrder,
        say: (c) => {
            const changes = fromBefore(c);
            const keys = Object.keys(c.d.before ?? {});
            const one = keys.length === 1 ? ORDER_FIELD_TEXT.get(keys[0]) : undefined;
            const said = one ? summary(one, orderItem(c), orderPatient(c))
                : keys.length ? summary("changed the order of {0} for {1}", orderItem(c), orderPatient(c))
                    : summary("saved the order of {0} for {1}", orderItem(c), orderPatient(c));
            return withChanges(said, changes.length ? changes : sent(c, [...QUIET, "itemId"]).slice(0, 4));
        },
    },
    "order.delete": { ask: askOrder, say: (c) => summary("deleted the order of {0} for {1}", c.n.name("item", c.d.itemId), c.n.name("patient", c.d.patientId)) },
    "order.status": { ask: askOrder, say: (c) => withChanges(summary("changed the status of {0} for {1}", orderItem(c), orderPatient(c)), [change(c, "status", c.d.from, c.d.to)]) },
    "order.verify": { ask: askOrder, say: (c) => summary("verified the order of {0} for {1}", orderItem(c), orderPatient(c)) },
    "order.move": { ask: askOrder, say: (c) => summary("moved the order of {0} for {1} {2} the list", orderItem(c), orderPatient(c), c.d.direction === "up" ? "↑" : "↓") },
    "order.drip_calc": { ask: askOrder, say: (c) => withChanges(summary("worked out the next bag of {0} for {1}", orderItem(c), orderPatient(c)), [{ field: "Next dispense", from: null, to: show(c.d.nextDispenseAt) }]) },
    "order.renumber_alpha": { ask: askPatient, say: (c) => summary("put the orders of {0} in alphabetical order", patientOf(c)) },
    "order_template.apply": { ask: (c) => { askPatient(c); c.n.ask("order_template", c.d.templateId); },
        say: (c) => summary("applied the order template {0} to {1} ({2} orders)", c.n.name("order_template", c.d.templateId), patientOf(c), qty(c.d.inserted)) },
    "operation.apply_kit": { ask: (c) => { askPatient(c); c.n.ask("operation", c.d.operationId); },
        say: (c) => summary("applied the {0} kit to {1} ({2} orders)", c.n.name("operation", c.d.operationId), patientOf(c), qty(c.d.inserted)) },
    "order_template.line_move": { ask: (c) => c.n.ask("order_template", c.d.templateId), say: (c) => summary("changed the order of the lines in {0}", c.n.name("order_template", c.d.templateId)) },
    "operation.standard_kits": { ask: (c) => c.n.ask("location", c.id), say: (c) => summary("loaded the standard operation kits in {0}", c.n.name("location", c.id)) },
    "stewardship.approve": { ask: askOrder, say: (c) => withChanges(summary("approved the restricted antimicrobial {0} for {1}", orderItem(c), orderPatient(c)), whyOf(c)) },
    "stewardship.refuse": { ask: askOrder, say: (c) => withChanges(summary("refused the restricted antimicrobial {0} for {1}", orderItem(c), orderPatient(c)), whyOf(c)) },
    "stewardship.review": { ask: askOrder, say: (c) => withChanges(summary(REVIEW_TEXT.get(String(c.d.decision)) ?? "reviewed {0} for {1} on day {2}", orderItem(c), orderPatient(c), qty(c.d.day)), c.d.note ? [{ field: "Notes", from: null, to: String(c.d.note) }] : []) },
    "stewardship.item": { ask: askItem, say: (c) => withChanges(summary("changed the antimicrobial details of {0}", itemOf(c)), fromBefore(c).filter((x) => x.from !== x.to)) },
    /* ---- patients ---- */
    "patient.create": { ask: askPatient, say: (c) => summary("admitted {0} to {1}", patientOf(c), c.n.name("department", c.d.departmentId)) },
    "patient.update": { ask: askPatient, say: (c) => {
            const changes = fromBefore(c);
            if (changes.length === 1 && c.d.before?.weightKg !== undefined)
                return withChanges(summary("changed the weight of {0}", patientOf(c)), changes);
            return withChanges(summary(changes.length ? "changed the details of {0}" : "saved the details of {0}", patientOf(c)), changes);
        } },
    "patient.deactivate": { ask: askPatient, say: (c) => summary("discharged {0}", patientOf(c)) },
    "patient.discharge": { ask: askPatient, say: (c) => summary("discharged {0}", patientOf(c)) },
    "patient.reactivate": { ask: askPatient, say: (c) => summary("readmitted {0} to {1}", patientOf(c), c.n.name("department", c.d.departmentId)) },
    "patient.transfer": { ask: askPatient, say: (c) => withChanges(summary("moved {0} to another department", patientOf(c)), [change(c, "departmentId", c.d.fromDepartmentId, c.d.departmentId)]) },
    "patient.allergy.add": { ask: askPatient, say: (c) => summary("recorded an allergy for {0}: {1}", patientOf(c), String(c.d.value ?? c.d.name ?? "")) },
    "patient.allergy.remove": { ask: askPatient, say: (c) => summary("removed the allergy {1} from {0}", patientOf(c), String(c.d.value ?? "")) },
    "his.admit": { ask: askPatient, say: (c) => summary("admitted {0} from the hospital system", patientOf(c)) },
    "his.discharge": { ask: askPatient, say: (c) => summary("discharged {0} from the hospital system", patientOf(c)) },
    "his.update": { ask: askPatient, say: (c) => summary("updated {0} from the hospital system", patientOf(c)) },
    "his.transfer": { ask: askPatient, say: (c) => summary("moved {0} to {1} from the hospital system", patientOf(c), c.n.name("department", c.d.departmentId)) },
    "his.map": { ask: (c) => c.n.ask(c.d.kind === "department" ? "department" : "item", c.d.target),
        say: (c) => summary("matched the hospital system's code {0} to {1}", String(c.d.code ?? ""), c.n.name(c.d.kind === "department" ? "department" : "item", c.d.target)) },
    "his.unmap": { say: (c) => summary("removed the match of the hospital system's code {0}", String(c.d.code ?? "")) },
    "his.upload": { say: (c) => summary("uploaded a hospital-system file: {0}", String(c.d.name ?? "")) },
    "his.order.reject": { ask: askPatient, say: (c) => summary("turned down a hospital-system order for {0}", patientOf(c)) },
    "patient.identify": { ask: (c) => { askPatient(c); c.n.ask("patient", c.d.to); }, say: (c) => (c.d.to
            ? summary("identified the unknown patient {0} as {1}", patientOf(c), c.d.name ? String(c.d.name) : c.n.name("patient", c.d.to))
            : summary("identified {1} as the unknown patient {0}", String(c.d.fromName ?? `#${c.d.from ?? "?"}`), patientOf(c))) },
    "patient.merge": { ask: askPatient, say: (c) => summary("joined the file of the unknown patient {0} to {1}", String(c.d.fromName ?? `#${c.d.from ?? "?"}`), patientOf(c)) },
    "medrec.line_add": { ask: askPatient, say: (c) => summary("added {0} to the home medicines of {1}", String(c.d.text ?? ""), patientOf(c)) },
    "medrec.line_edit": { ask: askPatient, say: (c) => withChanges(summary("changed {0} in the home medicines of {1}", String(c.d.text ?? ""), patientOf(c)), fromBefore(c).filter((x) => x.from !== x.to)) },
    "medrec.line_delete": { ask: askPatient, say: (c) => summary("removed {0} from the home medicines of {1}", String(c.d.text ?? ""), patientOf(c)) },
    "medrec.decision": { ask: askPatient, say: (c) => withChanges(summary(HOME_DECISION_TEXT.get(String(c.d.decision)) ?? "decided about the home medicine {0} of {1}", String(c.d.text ?? ""), patientOf(c)), whyOf(c)) },
    "medrec.no_home_meds": { ask: askPatient, say: (c) => (c.d.on === false ? summary("took back that {0} takes no medicines at home", patientOf(c)) : summary("recorded that {0} takes no medicines at home", patientOf(c))) },
    "medrec.reconciled": { say: () => summary("finished checking a patient's home medicines") },
    "medrec.discharge": { ask: askPatient, say: (c) => summary("prepared the medicines {0} goes home with", patientOf(c)) },
    // lab results, monitoring and IV preparation (1.78)
    "labs.results": { ask: askPatient, say: (c) => withChanges(summary("typed {1} lab results of {0}", patientOf(c), qty(c.d.n)), [{ field: "Results", from: null, to: show(c.d.results) }, { field: "Sample taken", from: null, to: show(c.d.takenAt) }]) },
    "labs.result_void": { ask: askPatient, say: (c) => withChanges(summary("removed a lab result of {0}: {1} {2}", patientOf(c), String(c.d.test ?? "?"), `${qty(c.d.value)} ${c.d.unit ?? ""}`.trim()), whyOf(c)) },
    "labs.test_create": { say: (c) => withChanges(summary("added the lab test {0}", String(c.d.name ?? "?")), limitsOf(c)) },
    "labs.test_update": { say: (c) => withChanges(summary("changed the lab test {0}", String(c.d.name ?? "?")), limitsOf(c)) },
    "labs.rule_create": { say: (c) => withChanges(summary(c.d.timing === "dose" ? "asked for {0} before dose {2} of {1}" : "asked for {0} within {2} days for patients on {1}", String(c.d.test ?? "?"), String(c.d.medicine ?? "?"), qty(c.d.n)), [{ field: "Source", from: null, to: show(c.d.source) }]) },
    "labs.rule_update": { say: (c) => withChanges(summary(c.d.active === false ? "switched off the monitoring rule of {0} for {1}" : c.d.timing === "dose" ? "changed a monitoring rule: {0} before dose {2} of {1}" : "changed a monitoring rule: {0} within {2} days for patients on {1}", String(c.d.test ?? "?"), String(c.d.medicine ?? "?"), ...(c.d.active === false ? [] : [qty(c.d.n)])), [{ field: "Source", from: null, to: show(c.d.source) }]) },
    "labs.monitor_skip": { ask: askPatient, say: (c) => withChanges(summary("marked {1} as not needed for {0} until {2}", patientOf(c), String(c.d.test ?? "?"), fmtDate(String(c.d.until ?? "?"))), whyOf(c)) },
    "ivprep.card_write": { ask: askItem, say: (c) => withChanges(summary("wrote the preparation card of {0}, version {1}", itemOf(c), qty(c.d.version)), [{ field: "Source", from: null, to: show(c.d.source) }]) },
    "ivprep.card_approve": { ask: askItem, say: (c) => summary("approved the preparation card of {0}, version {1}", itemOf(c), qty(c.d.version)) },
    "ivprep.card_withdraw": { ask: askItem, say: (c) => withChanges(summary("withdrew the preparation card of {0}, version {1}", itemOf(c), qty(c.d.version)), whyOf(c)) },
    "ivprep.prepare": { ask: (c) => { askItem(c); askPatient(c); }, say: (c) => withChanges(c.d.patientId ? summary("prepared {1} × {0} for {2}", itemOf(c), qty(c.d.bags), patientOf(c)) : summary("prepared {1} × {0} as a batch", itemOf(c), qty(c.d.bags)), [...(c.d.card ? [] : [{ field: "Preparation card", from: null, to: "No approved card: nothing was checked", ui: true }]), ...(c.d.outside ? [{ field: "Outside the card", from: null, to: qty(c.d.outside) }] : []), ...whyOf(c)]) },
    "ivprep.check": { ask: (c) => { askItem(c); askPatient(c); c.n.ask("user", c.d.checkedBy); }, say: (c) => withChanges(summary("checked the preparation of {0}", itemOf(c)), [{ field: "Checked by", from: null, to: c.n.name("user", c.d.checkedBy) }]) },
    "ivprep.cancel": { ask: askItem, say: (c) => withChanges(summary("cancelled a preparation of {0}: nothing was made", itemOf(c)), whyOf(c)) },
    "ivprep.wasted": { ask: askItem, say: (c) => withChanges(summary("recorded {1} × {0} as wasted after preparation", itemOf(c), qty(c.d.bags)), whyOf(c)) },
    "ivprep.returned": { ask: askItem, say: (c) => withChanges(summary("recorded {1} × {0} as returned after preparation", itemOf(c), qty(c.d.bags)), whyOf(c)) },
    "records.intervention": { ask: askPatient, say: (c) => summary("recorded an intervention ({1}) for {0}", patientOf(c), String(c.d.kind ?? "")) },
    "records.intervention_outcome": { ask: (c) => c.n.ask("intervention", c.id), say: (c) => withChanges(summary("recorded the outcome of an intervention for {0}", c.n.name("patient", c.n.row("intervention", c.id)?.patient)), sent(c, QUIET)) },
    /* ---- stock ---- */
    "stock.receive": { ask: askLines, say: (c) => summary("received {0} lines of stock: {1}", String(linesOf(c.d).length), itemList(c)) },
    "stock.adjust": { ask: askItem, say: (c) => withChanges(summary("adjusted the stock of {0}, batch {1}", itemOf(c), String(c.d.batchNo ?? "?")), [{ field: "On hand", from: show(c.d.before ?? c.d.from), to: show(c.d.after ?? c.d.to) }, ...(c.d.reason ? [{ field: "Reason", from: null, to: String(c.d.reason) }] : [])].filter((x) => x.from != null || x.to != null)) },
    "stock.count": { ask: (c) => { c.n.ask("location", c.id); askLines(c); }, say: (c) => summary("counted stock in {0}: {1} batches changed, net {2}", c.n.name("location", c.id), qty(c.d.adjusted), qty(c.d.netDelta)) },
    "stock.quarantine": { ask: askItem, say: (c) => summary("quarantined {0}, batch {1}", itemOf(c), String(c.d.batchNo ?? "?")) },
    "stock.recall": { ask: askItem, say: (c) => summary("recalled {0}, batch {1}", itemOf(c), String(c.d.batchNo ?? "?")) },
    "stock.hold_release": { say: () => summary("released a batch from hold") },
    "stock.level": { ask: askItem, say: (c) => withChanges(summary("set the stock levels of {0}", itemOf(c)), [{ field: "Minimum", from: null, to: show(c.d.min) }, { field: "Maximum", from: null, to: show(c.d.max) }]) },
    "stock.supplier_return": { ask: (c) => c.n.ask("supplier", c.d.supplierId), say: (c) => summary("returned {0} to the supplier {1}", qty(c.d.qty), c.n.name("supplier", c.d.supplierId)) },
    "stock.placeholders_create": { say: () => summary("made temporary (TEMP) batches") },
    "stock.placeholders_delete": { say: () => summary("removed temporary (TEMP) batches") },
    "transfer.request": { ask: (c) => { askIds(c); c.n.ask("location", c.d.from); c.n.ask("location", c.d.to); askLines(c); }, say: (c) => summary("asked {0} for stock: {1}", c.n.name("location", c.d.from), itemList(c)) },
    "transfer.send": { ask: (c) => { c.n.ask("location", c.d.to); askLines(c); }, say: (c) => summary("sent stock to {0}: {1}", c.n.name("location", c.d.to), itemList(c)) },
    "transfer.issue": { ask: (c) => c.n.ask("transfer", c.id), say: (c) => summary("issued transfer {0} to {1}", `#${c.id}`, c.n.name("location", c.n.row("transfer", c.id)?.location2)) },
    "transfer.receive": { ask: (c) => c.n.ask("transfer", c.id), say: (c) => summary("received transfer {0} from {1}", `#${c.id}`, c.n.name("location", c.n.row("transfer", c.id)?.location)) },
    "transfer.cancel": { say: (c) => summary("cancelled transfer request {0}", `#${c.id}`) },
    "transfer.reject": { say: (c) => summary("turned down transfer request {0}", `#${c.id}`) },
    "transfer.refuse": { say: (c) => summary("refused transfer {0}", `#${c.id}`) },
    "po.create": { ask: (c) => c.n.ask("supplier", c.d.supplierId), say: (c) => summary("made purchase order {0} for {1}", `#${c.id}`, c.n.name("supplier", c.d.supplierId)) },
    "po.update": { say: (c) => summary("edited purchase order {0}", `#${c.id}`) },
    "po.send": { ask: (c) => c.n.ask("purchase_order", c.id), say: (c) => summary("sent purchase order {0} to {1}", `#${c.id}`, c.n.name("supplier", c.n.row("purchase_order", c.id)?.supplier)) },
    "po.cancel": { say: (c) => summary("cancelled purchase order {0}", `#${c.id}`) },
    "po.close": { say: (c) => summary("closed purchase order {0}", `#${c.id}`) },
    "supplier.create": { say: (c) => summary("added the supplier {0}", String(c.d.name ?? "")) },
    "supplier.update": { ask: (c) => c.n.ask("supplier", c.id), say: (c) => withChanges(summary("edited the supplier {0}", c.n.name("supplier", c.id)), sent(c, QUIET)) },
    "barcode.link": { ask: askItem, say: (c) => summary("linked the barcode {0} to {1}", String(c.d.code ?? ""), itemOf(c)) },
    "barcode.unlink": { ask: askItem, say: (c) => summary("unlinked the barcode {0} from {1}", String(c.d.code ?? ""), itemOf(c)) },
    "items.create": { say: (c) => summary("added the item {0}", String(c.d.name ?? c.id ?? "")) },
    "items.update": { ask: askItem, say: (c) => withChanges(summary("edited the item {0}", itemOf(c)), pairs(c)) },
    "items.delete": { say: (c) => summary("deleted the item {0}", String(c.d.name ?? c.id ?? "")) },
    "items.activate": { ask: askItem, say: (c) => summary("made the item {0} active again", itemOf(c)) },
    "items.deactivate": { ask: askItem, say: (c) => summary("made the item {0} inactive", itemOf(c)) },
    "items.fill_from_similar": { say: (c) => summary("filled in {0} items from similar ones", qty(c.d.changed)) },
    "items.standard_list": { say: (c) => summary("added {0} items from the standard list", qty(c.d.added)) },
    "item.ven": { say: (c) => summary("set {0} items as {1} (VEN)", qty(c.d.items), String(c.d.ven ?? "")) },
    "records.cd_check": { ask: askItem, say: (c) => withChanges(summary("counted the controlled medicine {0}", itemOf(c)), [{ field: "Count", from: show(c.d.expected), to: show(c.d.counted) }]) },
    "records.cd_waste": { ask: askItem, say: (c) => summary("recorded {0} × {1} as wasted, with a witness", qty(c.d.qty), itemOf(c)) },
    "stock.owed_receipt": { say: () => summary("settled stock owed by the receipt it came from") },
    "records.controlled_flag": { ask: askItem, say: (c) => summary("changed whether {0} is a controlled medicine", itemOf(c)) },
    /* ---- users ---- */
    "auth.login": { say: () => summary("signed in") },
    "auth.change_password": { say: () => summary("changed their password") },
    "auth.switch_location": { ask: (c) => c.n.ask("location", c.id), say: (c) => summary("switched to {0}", c.n.name("location", c.id)) },
    "auth.pin_set": { say: () => summary("set their PIN") },
    "auth.pin_removed": { say: () => summary("removed their PIN") },
    "auth.pin_disabled": { ask: (c) => c.n.ask("user", c.id), say: (c) => summary("PIN of {0} turned off after too many wrong tries", c.n.name("user", c.id)) },
    "auth.totp_enabled": { say: () => summary("turned on two-step sign-in") },
    "auth.totp_disabled": { say: () => summary("turned off two-step sign-in") },
    "auth.totp_locked": { ask: (c) => c.n.ask("user", c.id), say: (c) => summary("two-step sign-in of {0} locked after too many wrong codes", c.n.name("user", c.id)) },
    "auth.totp_recovery_used": { ask: (c) => c.n.ask("user", c.id), say: (c) => summary("{0} signed in with a recovery code", c.n.name("user", c.id)) },
    "admin.user.create": { say: (c) => summary("added the user {0}", String(c.d.username ?? "")) },
    "admin.user.update": { ask: (c) => { c.n.ask("user", c.id); askIds(c); }, say: (c) => withChanges(summary("edited the user {0}", c.n.name("user", c.id)), sent(c, [...QUIET, "password"])) },
    "admin.user.reset_password": { ask: (c) => c.n.ask("user", c.id), say: (c) => summary("reset the password of {0}", c.n.name("user", c.id)) },
    "admin.user.reset_two_step": { ask: (c) => c.n.ask("user", c.id), say: (c) => summary("reset the two-step sign-in of {0}", c.n.name("user", c.id)) },
    "admin.user.badge": { ask: (c) => c.n.ask("user", c.id), say: (c) => summary("gave {0} a badge", c.n.name("user", c.id)) },
    "admin.user.badge_removed": { ask: (c) => c.n.ask("user", c.id), say: (c) => summary("removed the badge of {0}", c.n.name("user", c.id)) },
    "admin.session.revoke": { ask: (c) => c.n.ask("user", c.id), say: (c) => summary("signed {0} out", c.n.name("user", c.id)) },
    "admin.role.create": { say: (c) => summary("added the role {0}", String(c.d.name ?? "")) },
    "admin.role.update": { ask: (c) => c.n.ask("role", c.id), say: (c) => summary("edited the role {0}", c.n.name("role", c.id)) },
    "admin.role.delete": { say: (c) => summary("deleted the role {0}", String(c.d.name ?? "")) },
    "phone.link.start": { say: () => summary("started linking a phone") },
    "phone.link.request": { say: (c) => summary("asked to link the phone {0}", String(c.d.name ?? "")) },
    "phone.link.confirm": { say: () => summary("linked a phone") },
    "phone.remove": { say: () => summary("removed a linked phone") },
    /* ---- settings ---- */
    "admin.settings.update": { say: (c) => withChanges(summary("changed settings"), Object.entries(c.d).filter(([k]) => !QUIET.includes(k)).map(([k, v]) => ({ field: SETTING_LABEL.get(k) ?? k, from: show(v?.from), to: show(v?.to) }))) },
    "admin.settings.reset": { say: (c) => withChanges(summary("put settings back to their defaults"), Object.entries(c.d).filter(([k]) => !QUIET.includes(k)).map(([k, v]) => ({ field: SETTING_LABEL.get(k) ?? k, from: show(v?.from), to: null }))) },
    "admin.location.create": { say: (c) => summary("added the pharmacy {0}", String(c.d.name ?? "")) },
    "admin.location.update": { ask: (c) => c.n.ask("location", c.id), say: (c) => withChanges(summary("edited the pharmacy {0}", c.n.name("location", c.id)), sent(c, QUIET)) },
    "admin.location.delete": { say: (c) => summary("deleted the pharmacy {0}", String(c.d.name ?? "")) },
    "admin.department.create": { say: (c) => summary("added the department {0}", String(c.d.name ?? "")) },
    "admin.department.update": { ask: (c) => c.n.ask("department", c.id), say: (c) => withChanges(summary("edited the department {0}", c.n.name("department", c.id)), c.d.previousName ? [{ field: "Name", from: String(c.d.previousName), to: String(c.d.name ?? "") }] : []) },
    "admin.department.move": { ask: (c) => { c.n.ask("department", c.id); c.n.ask("location", c.d.from); c.n.ask("location", c.d.to); },
        say: (c) => withChanges(summary("moved the department {0} to another pharmacy", c.n.name("department", c.id)), [{ field: "Pharmacy", from: c.n.name("location", c.d.from), to: c.n.name("location", c.d.to) }]) },
    "admin.department.delete": { say: (c) => summary("deleted the department {0}", String(c.d.name ?? "")) },
    "admin.lookup.create": { say: (c) => summary("added {0} to a list of choices", String(c.d.name ?? c.d.time ?? c.d.description ?? "")) },
    "admin.lookup.update": { say: (c) => withChanges(summary("edited a list of choices"), Object.keys(c.d.after ?? {}).filter((k) => (c.d.before ?? {})[k] !== c.d.after[k]).map((k) => change(c, k, c.d.before?.[k], c.d.after[k]))) },
    "admin.lookup.delete": { say: (c) => summary("removed {0} from a list of choices", String(c.d.name ?? c.d.time ?? c.d.description ?? "")) },
    /* ---- Tables (1.77) ---- */
    "tables.update": { say: (c) => withChanges(summary("corrected {0} in the table {1}", nm(c), tb(c)), corrected(c)) },
    "tables.insert": { say: (c) => withChanges(summary("added {0} to the table {1}", nm(c), tb(c)), corrected(c)) },
    "tables.delete": { say: (c) => withChanges(summary("deleted {0} from the table {1}", nm(c), tb(c)), corrected(c)) },
    "tables.merge": { say: (c) => withChanges(summary("merged {0} into another record of the table {1}", nm(c), tb(c)), corrected(c)) },
    "tables.renumber": { say: (c) => withChanges(summary("changed the number of the patient {0}", nm(c)), corrected(c)) },
    "tables.undo": { say: (c) => (c.d.count ? summary("undid {0} changes in the table {1}", qty(c.d.count), tb(c)) : withChanges(summary("undid a change of {0} in the table {1}", nm(c), tb(c)), corrected(c))) },
    "tables.change_many": { say: (c) => withChanges(summary("changed {0} records of the table {1} at once", qty(c.d.count), tb(c)), [{ field: String(c.d.field ?? ""), from: c.d.find == null ? null : show(c.d.find), to: show(c.d.with ?? c.d.to) }]) },
    "tables.delete_many": { say: (c) => summary("deleted {0} records from the table {1}", qty(c.d.count), tb(c)) },
    "tables.fix": { say: (c) => summary("corrected {0} records found by Find mistakes in the table {1}", qty(c.d.count), tb(c)) },
    "tables.export": { say: (c) => summary("saved {0} records of the table {1} as a file", qty(c.d.count), tb(c)) },
    "tables.remote_view": { say: (c) => summary("opened the table {0}, which names patients, from far away", tb(c)) },
    "tables.remote_patients": { say: (c) => (c.d.until ? summary("opened patients' tables to the owner's remote access until {0}", String(c.d.until).replace("T", " ").slice(0, 16)) : summary("closed patients' tables to the owner's remote access")) },
    "admin.layout.save": { say: () => summary("saved a screen layout") },
    "admin.layout.reset": { say: () => summary("put a screen layout back to the original") },
    "admin.layout.reset_personal": { say: () => summary("cleared personal screen layouts") },
    "labels.font.upload": { say: () => summary("uploaded the label font") },
    "labels.font.remove": { say: () => summary("removed the label font") },
    "safety.rule.create": { say: (c) => summary("added an interaction rule: {0} + {1}", side(c.d.a ?? c.d.aValue), side(c.d.b ?? c.d.bValue)) },
    "safety.rule.update": { say: () => summary("edited an interaction rule") },
    "safety.renal.update": { ask: askItem, say: (c) => summary("changed the kidney dose rules of {0}", itemOf(c)) },
    "safety.groups.confirm": { ask: askItem, say: (c) => (c.a.entity === "item" && c.id ? summary("confirmed the ingredient and drug group of {0}", itemOf(c)) : summary("confirmed the ingredient and drug group of {0} items", qty(c.d.n))) },
    "safety.knowledge.approve": { say: (c) => summary("approved entries of the starter safety pack {0}", String(c.id ?? "")) },
    "safety.knowledge.decline": { say: (c) => summary("declined entries of the starter safety pack {0}", String(c.id ?? "")) },
    "safety.knowledge.rule": { say: (c) => (c.d.active === true ? summary("switched on a rule of the starter safety pack") : c.d.active === false ? summary("switched off a rule of the starter safety pack") : summary("edited a rule of the starter safety pack")) },
    "safety.rule.delete": { say: (c) => summary("deleted the interaction rule {0} + {1}", String(c.d.a ?? ""), String(c.d.b ?? "")) },
    // (1.75) the actions 1.74 added had no sentence: the log said "did medrec.reconciled"
    "safety.knowledge.reconsider": { say: (c) => summary("put {0} declined entries of the starter safety pack back for review", qty(c.d.again)) },
    // (1.75) side effects, medication errors and storage inspections (modules/quality). A report without a name says nothing more
    "adr.create": { ask: askPatient, say: (c) => (c.d.patientId ? summary("wrote side-effect report {0} for {1}", String(c.id ?? ""), patientOf(c)) : summary("wrote side-effect report {0}", String(c.id ?? ""))) },
    "adr.update": { say: (c) => summary("changed side-effect report {0}", String(c.id ?? "")) },
    "adr.delete": { ask: askPatient, say: (c) => (c.d.patientId ? summary("deleted the draft side-effect report {0} for {1}", String(c.id ?? ""), patientOf(c)) : summary("deleted the draft side-effect report {0}", String(c.id ?? ""))) },
    "adr.sent": { say: (c) => summary("recorded that side-effect report {0} was sent to the EDA", String(c.id ?? "")) },
    "adr.prescriber_told": { say: (c) => summary("recorded that the prescriber was told about side-effect report {0}", String(c.id ?? "")) },
    "adr.close": { say: (c) => summary("closed side-effect report {0}", String(c.id ?? "")) },
    "adr.reopen": { say: (c) => summary("took side-effect report {0} back to a draft", String(c.id ?? "")) },
    "med_error.report": { say: (c) => summary("reported medication error or near miss {0}", String(c.id ?? "")) },
    "med_error.report_anonymous": { say: () => summary("a medication error or near miss was reported without a name") },
    "med_error.analysis": { say: (c) => summary("wrote the analysis of medication error {0}", String(c.id ?? "")) },
    "med_error.close": { say: (c) => summary("closed medication error {0}", String(c.id ?? "")) },
    "med_error.reopen": { say: (c) => summary("opened medication error {0} again", String(c.id ?? "")) },
    "inspection.area_create": { say: (c) => summary("added {0} to the places to inspect", String(c.d.name ?? "")) },
    "inspection.area_update": { say: (c) => summary("changed the inspected place {0}", String(c.d.name ?? "")) },
    "inspection.checklist": { say: (c) => summary("changed the inspection checklist ({0} checks)", qty(c.d.checks)) },
    "inspection.done": { say: (c) => summary("inspected {0}: {1} checks, {2} not met", String(c.d.area ?? ""), qty(c.d.checks), qty(c.d.no)) },
    "inspection.action_closed": { say: () => summary("marked a correction from an inspection as done") },
    // (1.78) the pharmacy desk (modules/desk)
    "handover.note": { say: (c) => (c.d.urgent === true ? summary("wrote an urgent note for the next shift") : summary("wrote a note for the next shift")) },
    "handover.note_change": { say: () => summary("changed a note for the next shift") },
    "handover.note_delete": { say: () => summary("deleted a note for the next shift") },
    "handover.note_done": { say: () => summary("marked a note of the shift handover as done") },
    "handover.note_reopen": { say: () => summary("opened a note of the shift handover again") },
    "handover.give": { say: (c) => summary("handed over the shift, with {0} notes open", qty(c.d.notes)) },
    "handover.receive": { say: () => summary("received the shift handover") },
    "task.create": { say: (c) => summary("added the task {0}", String(c.d.title ?? "")) },
    "task.update": { say: (c) => summary("changed the task {0}", String(c.d.title ?? "")) },
    "task.stop": { say: (c) => summary("stopped the task {0}", String(c.d.title ?? "")) },
    "task.done": { say: (c) => summary("did the task {0}", String(c.d.title ?? "")) },
    "task.undo": { say: (c) => summary("took back that the task {0} was done", String(c.d.title ?? "")) },
    "drug_info.create": { say: (c) => (c.d.answered === true ? summary("recorded medicine question {0} with its answer", String(c.id ?? "")) : summary("recorded medicine question {0}", String(c.id ?? ""))) },
    "drug_info.answer": { say: (c) => summary("answered medicine question {0}", String(c.id ?? "")) },
    "drug_info.update": { say: (c) => summary("changed medicine question {0}", String(c.id ?? "")) },
    "drug_info.check": { say: (c) => summary("checked the answer to medicine question {0}", String(c.id ?? "")) },
    "drug_info.delete": { say: (c) => summary("deleted medicine question {0}, which had no answer", String(c.id ?? "")) },
    "policy.create": { say: (c) => summary("started the policy {0}", String(c.d.title ?? "")) },
    "policy.update": { say: (c) => summary("changed the title, category or standard of the policy {0}", String(c.d.title ?? "")) },
    "policy.draft": { say: (c) => summary("started version {1} of the policy {0}", String(c.d.title ?? ""), qty(c.d.version)) },
    "policy.draft_change": { say: (c) => summary("changed the draft of version {1} of the policy {0}", String(c.d.title ?? ""), qty(c.d.version)) },
    "policy.draft_delete": { say: (c) => summary("deleted the draft of version {1} of the policy {0}", String(c.d.title ?? ""), qty(c.d.version)) },
    "policy.publish": { say: (c) => summary("published version {1} of the policy {0}", String(c.d.title ?? ""), qty(c.d.version)) },
    "policy.reviewed": { say: (c) => summary("reviewed the policy {0} without a change", String(c.d.title ?? "")) },
    "policy.archive": { say: (c) => summary("took the policy {0} out of use", String(c.d.title ?? "")) },
    "policy.restore": { say: (c) => summary("put the policy {0} back into use", String(c.d.title ?? "")) },
    "policy.file": { say: (c) => summary("attached a PDF to version {1} of the policy {0}", String(c.d.title ?? ""), qty(c.d.version)) },
    "policy.file_delete": { say: (c) => summary("removed the PDF of version {1} of the policy {0}", String(c.d.title ?? ""), qty(c.d.version)) },
    "policy.read": { say: (c) => summary("confirmed having read version {1} of the policy {0}", String(c.d.title ?? ""), qty(c.d.version)) },
    "training.create": { say: (c) => summary("recorded the training {0} for {1} people", String(c.d.topic ?? ""), qty(c.d.people)) },
    "training.update": { say: (c) => summary("changed a record of the training {0}", String(c.d.topic ?? "")) },
    "training.delete": { say: (c) => summary("deleted a record of the training {0}", String(c.d.topic ?? "")) },
    // (1.75) the lists and records for GAHAR (modules/gahar)
    "formulary.add": { ask: askItem, say: (c) => c.id ? summary("asked to add {0} to the formulary: {1}", itemOf(c), String(c.d.reason ?? "")) : summary("asked to add {0} items to the formulary: {1}", qty(c.d.n), String(c.d.reason ?? "")) },
    "formulary.remove": { ask: askItem, say: (c) => c.id ? summary("asked to take {0} off the formulary: {1}", itemOf(c), String(c.d.reason ?? "")) : summary("asked to take {0} items off the formulary: {1}", qty(c.d.n), String(c.d.reason ?? "")) },
    "formulary.change_removed": { ask: askItem, say: (c) => summary("took back the formulary change waiting for {0}", itemOf(c)) },
    "formulary.approve": { say: (c) => summary("recorded version {0} of the formulary, approved by {1}", String(c.d.version ?? ""), String(c.d.approvedBy ?? "")) },
    "formulary.shortage_notice": { say: (c) => summary("wrote a shortage notice for {0} items", qty(c.d.items)) },
    // (1.78) the buying and money side (modules/buying)
    "supplier.invoice_add": { ask: askSupplier, say: (c) => summary("entered invoice {0} of the supplier {1}: {2} EGP", String(c.d.number ?? ""), supplierOf(c), egp(c.d.total)) },
    "supplier.invoice_edit": { ask: askSupplier, say: (c) => withChanges(summary("changed invoice {0} of the supplier {1}", String(c.d.number ?? ""), supplierOf(c)), c.d.from === c.d.to ? [] : [{ field: "Total (EGP)", from: egp(c.d.from), to: egp(c.d.to) }]) },
    "supplier.invoice_void": { ask: askSupplier, say: (c) => summary("took out invoice {0} of the supplier {1} ({2} EGP): {3}", String(c.d.number ?? ""), supplierOf(c), egp(c.d.total), String(c.d.reason ?? "")) },
    "supplier.payment_add": { ask: askSupplier, say: (c) => summary("recorded {0} EGP paid to the supplier {1}", egp(c.d.amount), supplierOf(c)) },
    "supplier.credit_add": { ask: askSupplier, say: (c) => summary("recorded a credit note of {0} EGP from the supplier {1}", egp(c.d.amount), supplierOf(c)) },
    "supplier.payment_void": { ask: askSupplier, say: (c) => summary("took out {0} EGP recorded for the supplier {1}: {2}", egp(c.d.amount), supplierOf(c), String(c.d.reason ?? "")) },
    "stock.cost_from_invoice": { ask: (c) => c.n.ask("item", c.d.itemId), say: (c) => withChanges(summary("took the cost of batch {0} of {1} from invoice {2}", String(c.d.batchNo ?? ""), c.n.name("item", c.d.itemId), String(c.d.invoice ?? "")), [{ field: "Cost of a unit (EGP)", from: c.d.from == null ? null : String(c.d.from), to: String(c.d.to ?? "") }]) },
    "item.need_make": { say: (c) => summary("made version {0} of the yearly need for {1}: {2} items", qty(c.d.version), String(c.d.year ?? ""), qty(c.d.items)) },
    "item.need_choices": { say: (c) => withChanges(summary("changed the choices of version {0} of the yearly need for {1}", qty(c.d.version), String(c.d.year ?? "")), [["Growth %", c.d.growth], ["Months of safety stock", c.d.safety]].filter(([, v]) => Array.isArray(v) && v[0] !== v[1]).map(([field, v]) => ({ field, from: show(v[0]), to: show(v[1]) }))) },
    "item.need_use": { say: (c) => c.d.corrected ? summary("chose the use corrected for days without stock for {0} items of the yearly need for {1}", qty(c.d.n), String(c.d.year ?? "")) : summary("went back to the recorded use for {0} items of the yearly need for {1}", qty(c.d.n), String(c.d.year ?? "")) },
    "item.need_line": { ask: askItem, say: (c) => withChanges(summary("corrected {0} in the yearly need for {1}: {2}", itemOf(c), String(c.d.year ?? ""), String(c.d.reason ?? "")), [["Quantity", c.d.qty], ["Price", c.d.price]].filter(([, v]) => v != null).map(([field, v]) => ({ field, from: null, to: show(v) }))) },
    "item.need_line_undo": { ask: askItem, say: (c) => summary("took back the correction of {0} in the yearly need for {1}", itemOf(c), String(c.d.year ?? "")) },
    "item.need_approve": { say: (c) => summary("recorded version {0} of the yearly need for {1}, approved by {2}", qty(c.d.version), String(c.d.year ?? ""), String(c.d.approvedBy ?? "")) },
    "item.need_delete": { say: (c) => summary("deleted the draft version {0} of the yearly need for {1}", qty(c.d.version), String(c.d.year ?? "")) },
    "item.request_add": { say: (c) => c.d.kind === "add" ? summary("entered a request of {0} to add {1} to the formulary", String(c.d.doctor ?? ""), String(c.d.medicine ?? "")) : c.d.kind === "remove" ? summary("entered a request of {0} to take {1} off the formulary", String(c.d.doctor ?? ""), String(c.d.medicine ?? "")) : summary("entered a request of {0} for {1}, outside the formulary", String(c.d.doctor ?? ""), String(c.d.medicine ?? "")) },
    "item.request_edit": { say: (c) => summary("changed the request for {0}", String(c.d.medicine ?? "")) },
    "item.request_delete": { say: (c) => summary("deleted the request of {0} for {1}", String(c.d.doctor ?? ""), String(c.d.medicine ?? "")) },
    "item.request_approved": { say: (c) => summary("recorded that the request for {0} was approved by {1}", String(c.d.medicine ?? ""), String(c.d.decidedBy ?? "")) },
    "item.request_refused": { say: (c) => summary("recorded that the request for {0} was refused by {1}: {2}", String(c.d.medicine ?? ""), String(c.d.decidedBy ?? ""), String(c.d.note ?? "")) },
    "item.request_item": { ask: (c) => c.n.ask("item", c.d.itemId), say: (c) => summary("linked the request for {0} to the item {1}", String(c.d.medicine ?? ""), c.n.name("item", c.d.itemId)) },
    "item.request_bought": { say: (c) => summary("recorded that {0} was bought, as requested", String(c.d.medicine ?? "")) },
    "item.request_not_bought": { say: (c) => summary("recorded that {0} was not bought after all", String(c.d.medicine ?? "")) },
    "safety.concentrated": { ask: askItem, say: (c) => c.d.concentrated ? summary("marked {0} as a concentrated electrolyte", itemOf(c)) : summary("said that {0} is not a concentrated electrolyte", itemOf(c)) },
    "safety.list_approve": { say: (c) => c.d.list === "lasa" ? summary("recorded the approval of the look-alike list by {0}", String(c.d.approvedBy ?? "")) : summary("recorded the approval of the high-alert list by {0}", String(c.d.approvedBy ?? "")) },
    "destruction.create": { say: (c) => summary("started a destruction record with {0} batches", qty(c.d.lines)) },
    "destruction.update": { say: (c) => summary("changed a destruction record ({0} batches)", qty(c.d.lines)) },
    "destruction.delete": { say: () => summary("deleted a draft destruction record") },
    "destruction.complete": { say: (c) => summary("completed destruction record {0}: {1} batches", `${c.d.no ?? "?"}/${c.d.year ?? "?"}`, qty(c.d.lines)) },
    "ddd.item": { ask: askItem, say: (c) => summary("changed how {0} counts in defined daily doses", itemOf(c)) },
    "safety.item.update": { ask: askItem, say: (c) => withChanges(summary("changed the safety details of {0}", itemOf(c)), pairs(c)) },
    "print.setup": { say: () => summary("changed the printer setup") },
    "ai.key.set": { say: () => summary("saved the assistant's key") },
    "ai.key.remove": { say: () => summary("removed the assistant's key") },
    /* ---- other ---- */
    "admin.backup.create": { say: () => summary("made a backup") },
    "admin.backup.download": { say: () => summary("downloaded a backup") },
    "admin.backup.restore_test": { say: () => summary("test-restored a backup") },
    "admin.backup.offsite_set": { say: () => summary("set up the online backup") },
    "admin.backup.offsite_clear": { say: () => summary("turned the online backup off") },
    "admin.backup.offsite_upload": { say: (c) => (c.d.ok === false ? summary("sent a backup online: it failed") : summary("sent a backup online")) },
    "admin.backup.offsite_download": { say: () => summary("downloaded an online backup") },
    "admin.backup.offsite_test": { say: (c) => (c.d.ok === false ? summary("test-restored an online backup: it failed") : summary("test-restored an online backup")) },
    "backup.offsite": { say: (c) => (c.d.ok === false ? summary("the automatic online backup failed") : summary("the automatic online backup was sent")) },
    "backup.offsite_test": { say: (c) => (c.d.ok === false ? summary("the automatic test of the online backup failed") : summary("the online backup was tested by itself")) },
    "admin.audit.archive": { say: (c) => summary("moved audit log entries before {0} to the archive (entries: {1})", fmtDate(String(c.d.before ?? "")), qty(c.d.rows)) },
    "admin.database.vacuum": { say: (c) => summary("the database was compacted at night: {0} MB freed", megabytes(c.d.freed)) },
    "admin.owner_notice.set": { say: () => summary("wrote a notice for every screen") },
    "admin.owner_notice.clear": { say: () => summary("removed the notice from every screen") },
    "support.report": { say: () => summary("reported a problem") },
    "support.reply": { say: () => summary("answered a problem report") },
    "fleet.relay": { say: (c) => (c.d.on ? summary("turned the phone relay on") : summary("turned the phone relay off")) },
    "fleet.receive": { say: (c) => (c.d.on ? summary("let this server receive the hospitals' reports") : summary("stopped this server receiving the hospitals' reports")) },
    "fleet.forget": { say: (c) => summary("removed the installation {0} from the hospitals list", String(c.d.machine ?? "")) },
    "fleet.approve": { say: (c) => summary("approved the installation {0} in the hospitals list", String(c.d.machine ?? "")) },
    // (1.74) Admin → Import & export
    "data.import": { say: (c) => summary({ items: "imported the catalogue from Excel: {0} new, {1} changed", departments: "imported departments from Excel: {0} new, {1} changed",
            users: "imported user accounts from Excel: {0} new, {1} changed", stock: "imported opening stock from Excel: {0} new, {1} changed" }[String(c.d.kind)]
            ?? "imported from Excel: {0} new, {1} changed", qty(c.d.new), qty(c.d.update)) },
    "data.export": { say: (c) => summary("exported all the data ({0} tables)", qty(c.d.tables)) },
    "backup.auto": { say: (c) => summary(c.d.ok === false ? "the automatic backup failed" : "the automatic backup was made") },
    "admin.health.check_database": { say: () => summary("checked the database") },
    "chat.send": { ask: (c) => c.n.ask("location", c.d.toLocationId), say: (c) => summary(c.d.toLocationId ? "sent a chat message to {0}" : "sent a chat message", c.n.name("location", c.d.toLocationId)) },
    "ai.ask": { say: () => summary("asked the assistant a question") },
    "ai.read_prescription": { say: () => summary("had the assistant read a prescription photo") },
    "records.fridge_create": { say: (c) => summary("added the fridge {0}", String(c.d.name ?? "")) },
    "records.fridge_update": { ask: (c) => c.n.ask("fridge", c.id), say: (c) => withChanges(summary("edited the fridge {0}", c.n.name("fridge", c.id)), sent(c, QUIET)) },
    "records.fridge_reading": { ask: (c) => c.n.ask("fridge", c.id), say: (c) => summary(c.d.outOfRange ? "recorded {1} °C for the fridge {0} (out of range)" : "recorded {1} °C for the fridge {0}", c.n.name("fridge", c.id), qty(c.d.tempC)) },
    "records.cart_create": { say: (c) => summary("added the cart {0}", String(c.d.name ?? "")) },
    "records.cart_update": { ask: (c) => c.n.ask("cart", c.id), say: (c) => summary("edited the cart {0}", c.n.name("cart", c.id)) },
    "records.cart_check": { ask: (c) => c.n.ask("cart", c.id), say: (c) => summary("checked the cart {0}", c.n.name("cart", c.id)) },
    "system.update.apply": { say: (c) => withChanges(summary(c.d.auto ? "the system updated itself" : "installed an update"), [{ field: "Version", from: show(c.d.from), to: show(c.d.to) }]) },
    "system.locked": { say: () => summary("the system was turned off") },
    "system.unlocked": { say: () => summary("the system was turned on again") },
    "system.licence.install": { say: () => summary("a licence was installed") },
    "setup.first_data": { say: () => summary("set up the first data") },
    "setup.real_use": { say: () => summary("started real use: the demo hospital was put away") },
    "demo.reset": { say: () => summary("the demo started over") },
    "owner.remote.connect": { say: (c) => typeof c.d.remoteBy === "string" ? summary("{0}, a support engineer, connected from far away", c.d.remoteBy) : summary("the owner connected from far away") },
    "network.register": { ask: (c) => c.n.ask("location", c.d.locationId), say: (c) => summary("connected the pharmacy PC {0}", String(c.d.name ?? "")) },
    "network.clock_back": { say: (c) => summary("worked on {0} after its clock went back from {1} to {2}", String(c.d.name ?? ""), String(c.d.from ?? "").replace("T", " ").slice(0, 16), String(c.d.to ?? "").replace("T", " ").slice(0, 16)) },
    "network.node.enable": { say: () => summary("turned a pharmacy PC on") },
    "network.node.disable": { say: () => summary("turned a pharmacy PC off") },
    "network.node.location": { ask: (c) => c.n.ask("location", c.d.locationId), say: (c) => summary("moved the pharmacy PC {0} to {1}", String(c.d.name ?? ""), c.n.name("location", c.d.locationId)) },
    "network.node.remove": { say: () => summary("removed a pharmacy PC") },
    "network.issue.resolve": { say: () => summary("marked offline work as resolved") },
    "network.recovery_key.view": { say: () => summary("looked at the recovery key") },
    "network.restore": { say: () => summary("restored the database") },
    "network.generation": { say: () => summary("the main server's data was replaced: the pharmacy PCs send their unsent work again") },
    "network.standby.choose": { say: (c) => summary("chose {0} as the standby server", String(c.d.name ?? "")) },
    "network.standby.none": { say: () => summary("chose no PC as the standby server") },
    "network.standby.takeover": { say: (c) => summary("made the standby PC the main server, from its copy of {0}", String(c.d.copyAt ?? "").replace("T", " ").slice(0, 16)) },
    "network.standby.replaced": { say: () => summary("another PC took over as the main server") },
    "network.standby.take_back": { say: () => summary("made this PC the main server again") },
    "network.move.start": { say: () => summary("started preparing the move to another main server") },
    "network.move.prepare": { say: () => summary("prepared the file that moves the main server") },
    "network.move.prepare_again": { say: () => summary("prepared the file that moves the main server again") },
    "network.move.download": { say: () => summary("downloaded the file that moves the main server") },
    "network.move.cancel": { say: () => summary("cancelled moving the main server") },
    "system.moved": { say: () => summary("the main server was moved to this PC") },
    "system.legacy_walkins_dispensed": { say: (c) => summary("marked imported walk-in tickets as dispensed (tickets: {0})", qty(c.d.tickets)) },
};
/** Rules for the templates, operations and kits (many small actions alike): "added …", "edited …", "deleted …". */
function generic(c) {
    const [group, ...rest] = c.a.action.split(".");
    const what = rest.join(".");
    // the table that names the thing (the hospitals list and the hospital system link have none)
    const table = { order_template: "order_template", rx_template: "rx_template", operation: "operation" };
    const tab = table[group] ?? null;
    const name = c.d.name ? String(c.d.name) : tab && c.id ? c.n.name(tab, c.id) : "";
    if (/^(line_add|kit_line_add|exclusion_add)$/.test(what))
        return summary("added {0} to a list", c.n.name("item", c.d.itemId ?? c.n.row("operation_kit_line", c.id)?.item));
    if (/^(line_update|kit_line_update|exclusion_update)$/.test(what)) {
        const it = c.n.row("order_template_line", c.id)?.item ?? c.n.row("rx_template_line", c.id)?.item ?? c.n.row("operation_kit_line", c.id)?.item;
        return withChanges(it ? summary("changed {0} on a list", c.n.name("item", it)) : summary("changed a line on a list"), sent(c, QUIET));
    }
    if (/delete$/.test(what))
        return name ? summary("deleted {0}", name) : summary("deleted a record");
    if (/create$|duplicate$|from_patient$|from_ticket$/.test(what))
        return name ? summary("added {0}", name) : summary("added a record");
    if (/update$/.test(what))
        return withChanges(name ? summary("edited {0}", name) : summary("edited a record"), sent(c, QUIET));
    return summary("did {0}", c.a.action);
}
function askGeneric(c) {
    const [group] = c.a.action.split(".");
    if (group === "order_template" || group === "rx_template" || group === "operation") {
        if (c.a.entity === "order_template" || c.a.entity === "rx_template" || c.a.entity === "operation")
            c.n.ask(c.a.entity, c.id);
        if (c.a.entity && /_line$|operation_kit$/.test(c.a.entity))
            c.n.ask(c.a.entity, c.id);
    }
    askIds(c);
}
const ruleOf = (action) => RULES[action]
    ?? (action.startsWith("dispense.") ? RULES["dispense.order"] : /^his\..+\.done$/.test(action) ? RULES["his.done"] : undefined);
/** (1.75) Whether an action has a sentence, not "did admin.audit.archive": a test asks for every action in the code. */
export function hasSentence(action) {
    if (ruleOf(action))
        return true;
    const [group, ...rest] = action.split(".");
    return ["order_template", "rx_template", "operation"].includes(group)
        && /^((kit_)?line_(add|update|delete)|exclusion_(add|update|delete)|(kit_)?(create|update|delete)|duplicate|from_patient|from_ticket)$/.test(rest.join("."));
}
function parseDetails(s) {
    if (!s)
        return {};
    try {
        const v = JSON.parse(s);
        return v && typeof v === "object" && !Array.isArray(v) ? v : { value: v };
    }
    catch {
        return { value: s };
    }
}
/** Plain sentences for a page of audit rows, in the same order. Names are looked up once for the whole page. */
export function describeAudit(d, rows) {
    const n = new Names();
    const ctxs = rows.map((a) => ({ a, d: parseDetails(a.details), n, id: a.entityId }));
    for (const c of ctxs) {
        const rule = ruleOf(c.a.action);
        if (rule?.ask)
            rule.ask(c);
        else if (rule)
            askIds(c);
        else
            askGeneric(c);
    }
    n.load(d);
    return ctxs.map((c) => {
        const rule = ruleOf(c.a.action);
        try {
            return rule ? rule.say(c) : generic(c);
        }
        catch {
            return summary("did {0}", c.a.action);
        }
    });
}
// a change or cancellation the hospital system sent, dealt with by hand (his.<kind>.done)
RULES["his.done"] = { ask: askPatient, say: (c) => summary("dealt with a hospital-system message for {0}", patientOf(c)) };
// every kind of dispense of one order (midday, drip, selected times…): "dispensed 2 × X for Y"
RULES["dispense.order"] = { ask: askOrder, say: (c) => summary("dispensed {0} × {1} for {2}", qty(c.d.dispensed), orderItem(c), orderPatient(c)) };
