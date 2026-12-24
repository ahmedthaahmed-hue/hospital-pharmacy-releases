import { featureOn } from "../../core/feature-gate.js";
import { settingStr } from "../../core/settings.js";
import { parseLocal } from "../../lib/time.js";
export function stewardshipMigration(db) {
    const have = db.all("PRAGMA table_info(items)").map((c) => c.name);
    // abx: an antimicrobial (counted in days of therapy, reviewed on day 3 and day 7); abx_restricted: its orders wait for
    // approval; abx_group: why it is restricted and who approves ("Carbapenem — infectious-disease approval")
    if (!have.includes("abx"))
        db.raw.exec("ALTER TABLE items ADD COLUMN abx INTEGER NOT NULL DEFAULT 0");
    if (!have.includes("abx_restricted"))
        db.raw.exec("ALTER TABLE items ADD COLUMN abx_restricted INTEGER NOT NULL DEFAULT 0");
    if (!have.includes("abx_group"))
        db.raw.exec("ALTER TABLE items ADD COLUMN abx_group TEXT");
    db.raw.exec(`
  -- Each decision on an order for a restricted antimicrobial, for the item the order had then: the latest one for the
  -- order's current item counts (a refusal can be approved later; an order changed to another restricted item waits again).
  CREATE TABLE IF NOT EXISTS abx_approvals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id INTEGER NOT NULL REFERENCES medication_orders(id) ON DELETE CASCADE,
    item_id TEXT NOT NULL,
    decision TEXT NOT NULL CHECK (decision IN ('approved', 'refused')),
    reason TEXT,
    indication TEXT,
    decided_by INTEGER REFERENCES users(id),
    decided_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS ix_abx_approvals_order ON abx_approvals(order_id, id);
  -- The day-3 (culture review) and day-7 (stop or continue) reviews of an antimicrobial order.
  CREATE TABLE IF NOT EXISTS abx_reviews (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id INTEGER NOT NULL REFERENCES medication_orders(id) ON DELETE CASCADE,
    day INTEGER NOT NULL CHECK (day IN (3, 7)),
    decision TEXT NOT NULL CHECK (decision IN ('continue', 'change', 'stop')),
    note TEXT,
    reviewed_by INTEGER REFERENCES users(id),
    reviewed_at TEXT NOT NULL,
    UNIQUE (order_id, day)
  );`);
    // the approvers: the senior pharmacist and the manager (the owner has every permission)
    const at = new Date().toISOString();
    for (const key of ["manager", "senior"]) {
        const r = db.get("SELECT id, permissions FROM roles WHERE key = ?", [key]);
        if (!r)
            continue;
        const perms = JSON.parse(r.permissions || "[]");
        if (!perms.includes("abx.approve"))
            db.run("UPDATE roles SET permissions = ?, updated_at = ? WHERE id = ?", [JSON.stringify([...perms, "abx.approve"]), at, r.id]);
    }
}
export const stewardshipOn = () => featureOn("stewardship");
/** What a restricted antimicrobial's order may do while it waits: "first_dose" (one dose, then wait) or "wait" (no dose). */
export function firstDoseMode() {
    return settingStr("stewardship.before_approval") === "wait" ? "wait" : "first_dose";
}
/**
 * The approval state of orders (id → its item): only orders of restricted items appear in the map. An order is
 * pending until someone with abx.approve decides on it for the item it has now.
 */
export function approvalStates(d, orders) {
    const out = new Map();
    if (!orders.length)
        return out;
    const itemIds = [...new Set(orders.map((o) => o.item_id))];
    const restricted = new Set(d.all(`SELECT id FROM items WHERE abx_restricted = 1 AND id IN (${itemIds.map(() => "?").join(",")})`, itemIds).map((r) => r.id));
    const mine = orders.filter((o) => restricted.has(o.item_id));
    if (!mine.length)
        return out;
    const ids = mine.map((o) => o.id);
    const latest = new Map();
    // in id order: the last decision for an (order, item) wins
    for (const r of d.all(`SELECT a.order_id, a.item_id, a.decision, a.reason, a.indication, a.decided_by, u.display_name AS who, a.decided_at
     FROM abx_approvals a LEFT JOIN users u ON u.id = a.decided_by WHERE a.order_id IN (${ids.map(() => "?").join(",")}) ORDER BY a.id`, ids))
        latest.set(`${r.order_id}|${r.item_id}`, { state: r.decision, reason: r.reason, indication: r.indication, decidedBy: r.decided_by, decidedByName: r.who, decidedAt: r.decided_at });
    for (const o of mine)
        out.set(o.id, latest.get(`${o.id}|${o.item_id}`) ?? { state: "pending", reason: null, indication: null, decidedBy: null, decidedByName: null, decidedAt: null });
    return out;
}
/**
 * Whether the order's first dose has gone: any of it dispensed. A return is not linked to an order, so a first dose
 * returned unused still counts as given; the approver decides on the rest.
 */
export function doseGiven(d, orderId) {
    return !!d.get("SELECT 1 FROM dispenses WHERE order_id = ? AND type <> 'return' AND qty > 0 LIMIT 1", [orderId]);
}
export function dispenseGates(d, orders) {
    const out = new Map();
    if (!stewardshipOn())
        return out;
    const mode = firstDoseMode();
    for (const [id, a] of approvalStates(d, orders)) {
        if (a.state === "approved")
            continue;
        if (a.state === "refused")
            out.set(id, { kind: "refused" });
        else
            out.set(id, mode === "first_dose" && !doseGiven(d, id) ? { kind: "first_dose" } : { kind: "pending" });
    }
    return out;
}
/** The text of a dispense refused by the stewardship rule (run skip reasons: core/schedule.ts SKIP_TEXT). */
export const GATE_TEXT = {
    pending: "Restricted antimicrobial: waiting for approval (Clinical → Stewardship)",
    pendingFirstDone: "Restricted antimicrobial: the first dose was given, the next wait for approval (Clinical → Stewardship)",
    refused: "Restricted antimicrobial: refused by the approver — see the order",
};
/** Day of therapy of an order on a date: its start date is day 1. */
export function therapyDay(startDate, today) {
    return Math.round((parseLocal(today).getTime() - parseLocal(startDate.slice(0, 10)).getTime()) / 86_400_000) + 1;
}
/**
 * The review an antimicrobial order is due for today: day 7 (stop or continue) once it is on its 7th day, else day 3
 * (culture review) from its 3rd day; none when that review was made (a day-7 review also answers day 3), or the course
 * ends before that day.
 */
export function reviewDue(o, done, today) {
    const day = therapyDay(o.start_date, today);
    const dueDate = (n) => {
        const t = parseLocal(o.start_date.slice(0, 10));
        t.setDate(t.getDate() + n - 1);
        return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, "0")}-${String(t.getDate()).padStart(2, "0")}`;
    };
    const lasts = (n) => !(o.duration_days && o.duration_days > 0) || o.duration_days >= n;
    if (o.duration_days && o.duration_days > 0 && day > o.duration_days)
        return null; // the course is over
    if (day >= 7 && !done.has(7) && lasts(7))
        return { day: 7, dueDate: dueDate(7), dayOfTherapy: day };
    if (day >= 3 && !done.has(3) && !done.has(7) && lasts(3) && day < 7)
        return { day: 3, dueDate: dueDate(3), dayOfTherapy: day };
    return null;
}
/**
 * The stewardship facts of each order shown (the order list, Today): for antimicrobial orders only, and only with the
 * feature on. A review is asked only of an active order that is not a single dose.
 */
export function stewardshipOf(d, rows, today) {
    const out = new Map();
    if (!stewardshipOn() || !rows.length)
        return out;
    const itemIds = [...new Set(rows.map((r) => r.item_id))];
    const items = new Map(d.all(`SELECT id, abx, abx_restricted, abx_group FROM items WHERE (abx = 1 OR abx_restricted = 1) AND id IN (${itemIds.map(() => "?").join(",")})`, itemIds).map((r) => [r.id, r]));
    const mine = rows.filter((r) => items.has(r.item_id));
    if (!mine.length)
        return out;
    const approvals = approvalStates(d, mine);
    const gates = dispenseGates(d, mine);
    const ids = mine.map((r) => r.id);
    const reviews = new Map();
    for (const r of d.all(`SELECT order_id, day FROM abx_reviews WHERE order_id IN (${ids.map(() => "?").join(",")})`, ids)) {
        if (!reviews.has(r.order_id))
            reviews.set(r.order_id, new Set());
        reviews.get(r.order_id).add(r.day);
    }
    for (const r of mine) {
        const it = items.get(r.item_id);
        const active = r.status === "active" && r.order_type !== "once";
        out.set(r.id, {
            restricted: !!it.abx_restricted, group: it.abx_group ?? null, approval: approvals.get(r.id) ?? null,
            firstDoseOnly: gates.get(r.id)?.kind === "first_dose",
            dayOfTherapy: r.start_date <= today ? therapyDay(r.start_date, today) : null,
            review: active ? reviewDue(r, reviews.get(r.id) ?? new Set(), today) : null,
        });
    }
    return out;
}
