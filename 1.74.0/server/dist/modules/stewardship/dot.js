import { daysPresent, locationPatients, staysOf } from "../clinical/stays.js";
import { approvalStates } from "./schema.js";
const per1000 = (dot, pd) => (pd > 0 ? Math.round((dot / pd) * 1000 * 10) / 10 : null);
export function daysOfTherapy(d, locationId, from, to, today) {
    const patients = locationPatients(d, locationId);
    const pinfo = new Map(patients.map((p) => [p.id, p]));
    const stays = staysOf(d, patients);
    // ---- patient-days, in all and by department
    let patientDays = 0;
    const deptDays = new Map();
    for (const p of patients) {
        const n = daysPresent(stays.get(p.id) ?? [], from, to, today).size;
        if (!n)
            continue;
        patientDays += n;
        const dk = p.department ?? "—";
        deptDays.set(dk, (deptDays.get(dk) ?? 0) + n);
    }
    // ---- doses: (patient, agent, day) with the order and the item they came from
    const ids = [...pinfo.keys()];
    const doses = [];
    const items = new Map(d.all(`SELECT id, COALESCE(NULLIF(TRIM(active_ingredient), ''), selection_name, name) AS agent, abx_restricted AS restricted FROM items WHERE abx = 1 OR abx_restricted = 1`)
        .map((r) => [r.id, r]));
    if (items.size && ids.length) {
        const inItems = [...items.keys()];
        const iq = inItems.map(() => "?").join(",");
        for (let i = 0; i < ids.length; i += 500) {
            const chunk = ids.slice(i, i + 500);
            const pq = chunk.map(() => "?").join(",");
            doses.push(...d.all(`SELECT DISTINCT o.patient_id, o.item_id, substr(ds.slot_at, 1, 10) AS day, o.id AS order_id
         FROM dispensed_slots ds JOIN medication_orders o ON o.id = ds.order_id
         WHERE o.item_id IN (${iq}) AND o.patient_id IN (${pq}) AND substr(ds.slot_at, 1, 10) BETWEEN ? AND ?`, [...inItems, ...chunk, from, to]));
            doses.push(...d.all(`SELECT x.patient_id, x.item_id, substr(x.at, 1, 10) AS day, MAX(x.order_id) AS order_id
         FROM dispenses x
         WHERE x.item_id IN (${iq}) AND x.patient_id IN (${pq}) AND substr(x.at, 1, 10) BETWEEN ? AND ?
           AND NOT EXISTS (SELECT 1 FROM dispensed_slots ds WHERE ds.run_id = x.run_id)
         GROUP BY x.patient_id, x.item_id, substr(x.at, 1, 10)
         HAVING SUM(CASE WHEN x.type = 'return' THEN -x.qty ELSE x.qty END) > 0.0005`, [...inItems, ...chunk, from, to]));
        }
    }
    // one day of therapy per patient, agent and day
    const days = new Map();
    for (const x of doses) {
        const it = items.get(x.item_id);
        const k = `${x.patient_id}|${it.agent}|${x.day}`;
        if (!days.has(k))
            days.set(k, { patient: x.patient_id, agent: it.agent, restricted: false, day: x.day, orders: new Set() });
        const e = days.get(k);
        if (it.restricted) {
            e.restricted = true;
            e.orders.add(x.order_id);
        }
    }
    const agg = (keyOf) => {
        const m = new Map();
        for (const e of days.values()) {
            const k = keyOf(e);
            if (!m.has(k))
                m.set(k, { dot: 0, patients: new Set(), restricted: false });
            const a = m.get(k);
            a.dot++;
            a.patients.add(e.patient);
            a.restricted ||= e.restricted;
        }
        return m;
    };
    const byAgent = [...agg((e) => e.agent)].map(([k, a]) => ({ key: k, name: k, dot: a.dot, per1000: per1000(a.dot, patientDays), patients: a.patients.size, restricted: a.restricted }))
        .sort((a, b) => b.dot - a.dot || a.name.localeCompare(b.name));
    const byDepartment = [...agg((e) => pinfo.get(e.patient)?.department ?? "—")].map(([k, a]) => {
        const pd = deptDays.get(k) ?? 0;
        return { key: k, name: k, dot: a.dot, patients: a.patients.size, patientDays: pd, per1000: per1000(a.dot, pd) };
    }).sort((a, b) => (b.per1000 ?? 0) - (a.per1000 ?? 0) || a.name.localeCompare(b.name));
    // ---- the restricted antimicrobials' days: on an approved order (after its approval, or before it: a first dose),
    // on a refused or still pending one, or with no order
    const orderIds = [...new Set([...days.values()].flatMap((e) => [...e.orders]).filter((x) => x != null))];
    const orderItems = orderIds.length ? d.all(`SELECT id, item_id FROM medication_orders WHERE id IN (${orderIds.map(() => "?").join(",")})`, orderIds) : [];
    const approvals = approvalStates(d, orderItems);
    const r = { dot: 0, approved: 0, beforeApproval: 0, refused: 0, pending: 0, noOrder: 0 };
    for (const e of days.values()) {
        if (!e.restricted)
            continue;
        r.dot++;
        // the best state of the day's orders: approved counts once one of them was
        const states = [...e.orders].map((o) => (o == null ? null : approvals.get(o) ?? null));
        const ok = states.find((s) => s?.state === "approved");
        if (ok) {
            if ((ok.decidedAt ?? "").slice(0, 10) > e.day)
                r.beforeApproval++;
            else
                r.approved++;
        }
        else if (states.some((s) => s?.state === "pending"))
            r.pending++;
        else if (states.some((s) => s?.state === "refused"))
            r.refused++;
        else
            r.noOrder++;
    }
    const restrictedOrders = [...approvals.values()];
    return {
        from, to, patientDays, dot: days.size, per1000: per1000(days.size, patientDays), byAgent, byDepartment,
        restricted: { ...r, approvedShare: r.dot ? Math.round(((r.approved + r.beforeApproval) / r.dot) * 1000) / 10 : null,
            orders: restrictedOrders.length, ordersApproved: restrictedOrders.filter((a) => a.state === "approved").length },
    };
}
