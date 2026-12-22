import { now as clockNow, toLocalDate } from "../../lib/time.js";
import { TABLES } from "./catalog.js";
import { keyOf, rowOf, shape } from "./engine.js";
const ACTIVE_PATIENT = "EXISTS (SELECT 1 FROM patients p WHERE p.id = t.patient_id AND p.active = 1)";
const SPACES = (c) => `(t.${c} <> TRIM(t.${c}) OR t.${c} LIKE '%  %')`;
const tidy = (c) => ({ label: "Remove the extra spaces", text: "The name stays the same, without spaces before, after or doubled in it.", set: (r) => ({ [c]: String(r[c]).replace(/\s+/g, " ").trim() }) });
export const CHECKS = [
    { key: "orders_discharged", table: "medication_orders", severity: "high", title: "Active orders of patients who left", text: "The patient is no longer in hospital, but the order still runs if they are restored.",
        where: "t.status = 'active' AND NOT " + ACTIVE_PATIENT, fix: { label: "Stop these orders", text: "The orders are stopped. They can be made active again in Ward dispensing.", set: () => ({ status: "stopped" }) } },
    { key: "orders_inactive_item", table: "medication_orders", severity: "high", title: "Active orders for an inactive item", text: "The item was made inactive, but patients still have active orders for it.",
        where: `t.status = 'active' AND ${ACTIVE_PATIENT} AND EXISTS (SELECT 1 FROM items i WHERE i.id IN (t.item_id, t.sec_item_id) AND i.active = 0)` },
    { key: "orders_no_quantity", table: "medication_orders", severity: "high", title: "Active orders with no quantity", text: "The quantity per dose is zero, so nothing is dispensed for this order.",
        where: `t.status = 'active' AND t.qty_per_dose <= 0 AND ${ACTIVE_PATIENT}` },
    { key: "patients_no_pharmacy", table: "patients", severity: "high", title: "Patients no pharmacy can see", text: "The patient has no department, or a department that no pharmacy serves.",
        where: "t.active = 1 AND NOT EXISTS (SELECT 1 FROM departments d JOIN locations l ON l.id = d.location_id AND l.active = 1 WHERE d.id = t.department_id)" },
    { key: "patients_same_name", table: "patients", severity: "medium", title: "Patients with the same name", text: "Two patients in hospital have the same name: one may be registered twice, or the names need telling apart.",
        where: `t.active = 1 AND hps_fold(t.name) IN (SELECT hps_fold(name) FROM patients WHERE active = 1 GROUP BY 1 HAVING COUNT(*) > 1)` },
    { key: "patients_birth", table: "patients", severity: "medium", title: "Impossible dates of birth", text: "The date of birth is in the future or more than 115 years ago.",
        where: "t.dob IS NOT NULL AND (t.dob > @today OR t.dob < date(@today, '-115 years') OR date(t.dob) IS NULL)" },
    { key: "patients_weight", table: "patients", severity: "high", title: "Weights that do not fit the age", text: "Doses per kilogram use this weight: a decimal point may be missing.",
        where: `t.weight_kg IS NOT NULL AND (t.weight_kg > 300 OR t.weight_kg < 0.4 OR (t.dob > date(@today, '-1 years') AND t.weight_kg > 16)
      OR (t.dob > date(@today, '-5 years') AND t.weight_kg > 40) OR (t.dob < date(@today, '-12 years') AND t.weight_kg < 15))` },
    { key: "stock_ledger", table: "batches", severity: "high", title: "Stock that does not match its record", text: "The quantity on hand is not the sum of what was received, dispensed and counted. Count this batch and correct its quantity.",
        where: "t.is_placeholder = 0 AND ABS(t.qty - (SELECT COALESCE(SUM(m.qty_delta), 0) FROM stock_movements m WHERE m.batch_id = t.id)) > 0.0005" },
    { key: "batches_no_expiry", table: "batches", severity: "high", title: "Stock without an expiry date", text: "It is dispensed last and never warned about.", where: "t.is_placeholder = 0 AND t.qty > 0 AND t.expiry_date IS NULL" },
    { key: "batches_far_expiry", table: "batches", severity: "medium", title: "Expiry dates that look mistyped", text: "The expiry is more than 8 years ahead, or before the batch was received.",
        where: "t.is_placeholder = 0 AND t.qty > 0 AND (t.expiry_date > date(@today, '+8 years') OR t.expiry_date < date(substr(t.created_at, 1, 10), '-1 years'))" },
    { key: "batches_twice", table: "batches", severity: "medium", title: "The same batch with two expiry dates", text: "One pharmacy holds this batch number twice with different expiry dates: one was probably mistyped. Correct it, or merge the two.",
        where: `t.is_placeholder = 0 AND t.qty > 0 AND EXISTS (SELECT 1 FROM batches b WHERE b.item_id = t.item_id AND b.location_id = t.location_id AND b.batch_no = t.batch_no COLLATE NOCASE AND b.id <> t.id AND b.qty > 0 AND b.is_placeholder = 0)` },
    { key: "items_twice", table: "items", severity: "medium", title: "Items entered twice", text: "Another active item has the same name, strength and form: stock and orders are split between them.",
        where: `t.active = 1 AND hps_fold(t.name) || '|' || IFNULL(t.strength, '') || '|' || IFNULL(t.form, '') IN
      (SELECT hps_fold(name) || '|' || IFNULL(strength, '') || '|' || IFNULL(form, '') FROM items WHERE active = 1 GROUP BY 1 HAVING COUNT(*) > 1)` },
    { key: "items_dose_limits", table: "items", severity: "high", title: "Dose limits that contradict each other", text: "The highest single dose is more than the highest daily dose, or a limit is zero.",
        where: `t.max_single_dose > t.max_daily_dose OR t.max_single_per_kg > t.max_daily_per_kg OR 0 IN (IFNULL(t.max_single_dose, 1), IFNULL(t.max_daily_dose, 1), IFNULL(t.max_single_per_kg, 1), IFNULL(t.max_daily_per_kg, 1))` },
    { key: "items_no_unit", table: "items", severity: "low", title: "Items without a unit", text: "Labels and counts show the quantity without saying of what.", where: "t.active = 1 AND TRIM(IFNULL(t.unit, '')) = ''" },
    { key: "levels_crossed", table: "stock_levels", severity: "medium", title: "Minimum above maximum", text: "The minimum level is more than the maximum.", where: "t.min_qty > t.max_qty" },
    { key: "order_templates_inactive", table: "order_template_lines", severity: "medium", title: "Order templates with inactive items", text: "The template still lists an item that was made inactive.",
        where: "EXISTS (SELECT 1 FROM items i WHERE i.id IN (t.item_id, t.sec_item_id) AND i.active = 0) AND EXISTS (SELECT 1 FROM order_templates o WHERE o.id = t.template_id AND o.active = 1)" },
    { key: "rx_templates_inactive", table: "rx_template_lines", severity: "medium", title: "Walk-in templates with inactive items", text: "The template still lists an item that was made inactive.",
        where: "EXISTS (SELECT 1 FROM items i WHERE i.id = t.item_id AND i.active = 0) AND EXISTS (SELECT 1 FROM rx_templates o WHERE o.id = t.template_id AND o.active = 1)" },
    { key: "kits_inactive", table: "operation_kit_lines", severity: "medium", title: "Kits with inactive items", text: "The kit still lists an item that was made inactive.",
        where: "t.active = 1 AND EXISTS (SELECT 1 FROM items i WHERE i.id = t.item_id AND i.active = 0)" },
    { key: "patients_spaces", table: "patients", severity: "low", title: "Patient names with extra spaces", text: "Spaces before, after or doubled in the name.", where: SPACES("name"), fix: tidy("name") },
    { key: "items_spaces", table: "items", severity: "low", title: "Item names with extra spaces", text: "Spaces before, after or doubled in the name.", where: SPACES("name"), fix: tidy("name") },
    { key: "departments_spaces", table: "departments", severity: "low", title: "Department names with extra spaces", text: "Spaces before, after or doubled in the name.", where: SPACES("name"), fix: tidy("name") },
];
export const checkBy = (key) => CHECKS.find((c) => c.key === key);
const bind = (c) => (c.where.includes("@today") ? { today: toLocalDate(clockNow()) } : {});
export const checkCount = (d, c) => d.get(`SELECT COUNT(*) n FROM "${c.table}" t WHERE ${c.where}`, bind(c)).n;
export function checkRows(d, c, page, size) {
    const s = shape(d, c.table), total = checkCount(d, c), order = (TABLES[c.table].sort ?? [[s.pk[0], "asc"]])[0];
    const rows = d.all(`SELECT ${s.pk.map((k) => `t."${k}"`).join(", ")} FROM "${c.table}" t WHERE ${c.where} ORDER BY ${/^(name|title)$/.test(order[0]) ? "hps_fold(t.name)" : `t."${order[0]}"`} ${order[1]}, ${s.pk.map((k) => `t."${k}"`).join(", ")} LIMIT @lim OFFSET @off`, { ...bind(c), lim: size, off: (page - 1) * size });
    return { total, rows: rows.map((r) => ({ ...rowOf(d, s, keyOf(s, r)), note: c.text })) };
}
/** Whether this row still has what the check looks for (a fix acts on nothing else). */
export function stillWrong(d, c, row, s) {
    return !!d.get(`SELECT 1 FROM "${c.table}" t WHERE (${c.where}) AND ${s.pk.map((k, i) => `t."${k}" = @k${i}`).join(" AND ")}`, { ...bind(c), ...Object.fromEntries(s.pk.map((k, i) => [`k${i}`, row[k]])) });
}
