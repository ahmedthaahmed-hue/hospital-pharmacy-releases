// Monitoring due (1.78, feature "labs"): the patients on a medicine the hospital wants watched, without the result it asks
// for. The rules are the hospital's (Clinical → Lab results → Monitoring rules); none ships.
//   days  a result of the test from the last n days, from the day the order starts
//   dose  a result taken between dose n − 1 and dose n of the order (a level before the 4th dose), or later
// What cannot be worked out (an as-needed order has no dose n) is listed to look at by hand, never left out.
import { db } from "../../db/index.js";
import { addDays, now as clockNow, slotKey, toLocalDate } from "../../lib/time.js";
import { anchorOf, endOf, isOnDemandDrip, isPrn, isSingleDose, medicalDay, wallFromStart } from "../../core/schedule.js";
import { itemMatcher } from "../../core/safety.js";
import { schedOf, scheduleSettings } from "../orders/view.js";
import { knowledge } from "../../core/knowledge.js";
import { featureOn } from "../../core/feature-gate.js";
export function rulesOf(d, all = false) {
    const rows = d.all(`SELECT r.id, r.kind, r.value, r.test_id AS "testId", t.name AS test, t.name_ar AS "testAr", r.timing, r.n, r.source, r.active, u.display_name AS "updatedBy", r.updated_at AS "updatedAt",
      (SELECT COALESCE(NULLIF(TRIM(i.selection_name), ''), i.name) FROM items i WHERE r.kind = 'item' AND i.id = r.value) AS item
    FROM lab_monitor_rules r JOIN lab_tests t ON t.id = r.test_id LEFT JOIN users u ON u.id = r.updated_by ${all ? "" : "WHERE r.active = 1"} ORDER BY r.active DESC, r.id`);
    const groups = rows.some((r) => r.kind === "group") && featureOn("knowledge_pack") ? knowledge(d)?.vocab.groups : undefined;
    return rows.map(({ item, ...r }) => ({ ...r, active: !!r.active, label: item ?? groups?.get(r.value)?.name ?? r.value, labelAr: groups?.get(r.value)?.ar ?? null }));
}
/** When dose n of an order is given, by its times now; null when it has no such times. */
export function doseAt(o, n) {
    if (isPrn(o) || isOnDemandDrip(o) || isSingleDose(o))
        return null;
    return wallFromStart(o, (n - 1) * o.frequency_hours);
}
/** What is due at a pharmacy (or for one patient). */
export function monitoringDue(d, loc, now = clockNow(), patientId) {
    const rules = rulesOf(d);
    if (!rules.length)
        return [];
    const s = scheduleSettings(d), today = toLocalDate(now);
    const orders = d.all(`SELECT o.*, COALESCE(NULLIF(TRIM(i.selection_name), ''), i.name) AS item_name, p.name AS patient_name, p.unidentified, p.bed, p.department_id AS dept, d.name AS department
     FROM medication_orders o JOIN items i ON i.id = o.item_id JOIN patients p ON p.id = o.patient_id JOIN departments d ON d.id = p.department_id
     WHERE o.status = 'active' AND p.active = 1 AND d.location_id = ? ${patientId ? "AND o.patient_id = ?" : ""} ORDER BY d.name, p.name, o.display_order, o.id`, [loc, ...(patientId ? [patientId] : [])])
        .filter((o) => {
        const x = schedOf(o), end = endOf(x);
        if (anchorOf(x) > now)
            return false; // not started yet
        if (isSingleDose(x) && !isOnDemandDrip(x) && !isPrn(x))
            return medicalDay(anchorOf(x), s.dayStart).end > now; // the day of its one dose
        return !end || end > now;
    });
    if (!orders.length)
        return [];
    const match = itemMatcher(d, [...new Set(orders.flatMap((o) => [o.item_id, o.sec_item_id]).filter((x) => !!x))]);
    const patients = [...new Set(orders.map((o) => o.patient_id))];
    const results = new Map();
    for (const r of d.all(`SELECT patient_id, test_id, value, qualifier, unit, taken_at, time_known FROM lab_results WHERE void_at IS NULL
      AND patient_id IN (SELECT value FROM json_each(?)) ORDER BY taken_at DESC, id DESC`, [JSON.stringify(patients)])) {
        const k = `${r.patient_id}|${r.test_id}`;
        (results.get(k) ?? results.set(k, []).get(k)).push(r);
    }
    const skipped = new Map();
    for (const r of d.all("SELECT rule_id, patient_id, order_id FROM lab_monitor_skips WHERE until >= ?", [today])) {
        const k = `${r.rule_id}|${r.patient_id}`;
        (skipped.get(k) ?? skipped.set(k, []).get(k)).push(r.order_id);
    }
    const out = [];
    for (const rule of rules) {
        const hit = match(rule.kind, rule.value);
        if (!hit.size)
            continue;
        const told = new Set(); // "a potassium every 2 days" is asked once for a patient on two such medicines
        for (const o of orders) {
            if (!hit.has(o.item_id) && !(o.sec_item_id && hit.has(o.sec_item_id)))
                continue;
            const skips = skipped.get(`${rule.id}|${o.patient_id}`);
            if (skips && (rule.timing === "days" || skips.includes(o.id)))
                continue;
            const mine = results.get(`${o.patient_id}|${rule.testId}`) ?? [];
            let state = null, at = null;
            if (rule.timing === "days") {
                if (told.has(o.patient_id))
                    continue;
                // the last n days with today: "within 2 days" is today or the 2 days before
                const since = toLocalDate(addDays(now, -rule.n));
                if (!mine.some((r) => r.taken_at.slice(0, 10) >= since))
                    state = "missing";
            }
            else {
                const x = schedOf(o);
                if (isSingleDose(x) && !isPrn(x) && !isOnDemandDrip(x))
                    continue; // one dose: there is no dose n
                at = doseAt(x, rule.n);
                const before = doseAt(x, rule.n - 1), end = endOf(x);
                if (!at || !before)
                    state = mine.some((r) => r.taken_at >= slotKey(anchorOf(x))) ? null : "check";
                else if (end && at >= end)
                    continue; // the course ends before that dose
                else if (before <= now && !mine.some((r) => (r.time_known ? r.taken_at >= slotKey(before) : r.taken_at.slice(0, 10) >= toLocalDate(before))))
                    state = at > now ? "soon" : "missing";
            }
            if (!state)
                continue;
            told.add(o.patient_id);
            const l = mine[0];
            out.push({ ruleId: rule.id, patientId: o.patient_id, patientName: o.patient_name, unidentified: o.unidentified != null, departmentId: o.dept, department: o.department, bed: o.bed ?? null,
                orderId: o.id, itemName: o.item_name, testId: rule.testId, test: rule.test, testAr: rule.testAr, timing: rule.timing, n: rule.n, source: rule.source, state,
                last: l ? { value: l.value, qualifier: l.qualifier, unit: l.unit, takenAt: l.taken_at, timeKnown: !!l.time_known } : null, doseAt: at ? slotKey(at) : null });
        }
    }
    const rank = { missing: 0, soon: 1, check: 2 };
    return out.sort((a, b) => rank[a.state] - rank[b.state] || (a.department ?? "").localeCompare(b.department ?? "") || a.patientName.localeCompare(b.patientName) || a.test.localeCompare(b.test));
}
/** Today's worklist (null: the feature is off). */
export const monitoringToday = (loc, now = clockNow()) => (featureOn("labs") ? monitoringDue(db(), loc, now) : null);
