import { z } from "zod";
import { db } from "../../db/index.js";
import { audit, bad, can, HttpError, notFound, parse, requirePerm, zDate, zId } from "../../lib/http.js";
import { addDays, nowIso, now as clockNow, parseLocal, toLocalDate } from "../../lib/time.js";
import { requireFeature } from "../../core/feature-gate.js";
import { ORDER_SELECT } from "../../core/labels.js";
import { approvalStates, doseGiven, firstDoseMode, stewardshipOf } from "./schema.js";
import { daysOfTherapy } from "./dot.js";
/** A reason that says something: 3 letters at least (as the safety override's, release 1.74). */
const zReason = z.string().trim().max(500, "Keep the reason under 500 letters")
    .refine((v) => (v.match(/\p{L}/gu) ?? []).length >= 3, "Write the reason (3 letters at least)");
const orderSql = `${ORDER_SELECT} WHERE o.id = ?`;
function orderHere(req, id) {
    const row = db().get(orderSql, [id]);
    if (!row || row.patient_location_id !== req.ctx.locationId)
        throw notFound("Order");
    return row;
}
/** The rows of an antimicrobial order the screens show. */
function orderLine(r) {
    return {
        orderId: r.id, patientId: r.patient_id, patientName: r.patient_name, department: r.department ?? null, itemId: r.item_id,
        itemName: r.item_tall_man || r.item_name, unit: r.unit ?? null, dose: r.dose ?? null, qtyPerDose: r.qty_per_dose, frequencyHours: r.frequency_hours ?? null,
        route: r.route ?? null, orderType: r.order_type, status: r.status, startDate: r.start_date, durationDays: r.duration_days ?? null,
        createdAt: r.created_at, updatedAt: r.updated_at,
    };
}
export default async function routes(app) {
    // the switch is checked here, once signed in (a 401 stays a 401); work replayed from a pharmacy PC is kept
    app.addHook("preHandler", async (req) => { if (req.ctx?.token !== "replay")
        requireFeature("stewardship"); });
    // ======== the catalogue's antimicrobials
    app.get("/items", async () => db().all(`SELECT id, COALESCE(selection_name, name) AS name, active_ingredient AS "activeIngredient", class, unit, abx = 1 AS abx,
       abx_restricted = 1 AS restricted, abx_group AS "group", active
     FROM items WHERE abx = 1 OR abx_restricted = 1 ORDER BY abx_restricted DESC, name`).map((r) => ({ ...r, abx: !!r.abx, restricted: !!r.restricted, active: !!r.active })));
    /**
     * Mark an item. A restricted item is an antimicrobial too. Orders already running for an item when it becomes
     * restricted are recorded as approved ("running before it was restricted"): marking it must not stop a course midway.
     */
    app.put("/items/:id", async (req) => {
        requirePerm(req, "safety.rules");
        const id = String(req.params.id);
        const b = parse(z.object({ abx: z.boolean(), restricted: z.boolean(), group: z.string().trim().max(120).nullish().transform((v) => v || null) }), req.body);
        const d = db();
        const cur = d.get("SELECT abx, abx_restricted, abx_group FROM items WHERE id = ?", [id]);
        if (!cur)
            throw notFound("Item");
        const restricted = b.restricted, abx = b.abx || restricted;
        let grandfathered = 0;
        d.tx(() => {
            d.run("UPDATE items SET abx = ?, abx_restricted = ?, abx_group = ? WHERE id = ?", [abx ? 1 : 0, restricted ? 1 : 0, b.group, id]);
            if (restricted && !cur.abx_restricted) {
                const running = d.all("SELECT id FROM medication_orders WHERE item_id = ? AND status <> 'stopped'", [id]);
                const states = approvalStates(d, running.map((o) => ({ id: o.id, item_id: id })));
                for (const o of running) {
                    if (states.get(o.id)?.state !== "pending")
                        continue;
                    d.run("INSERT INTO abx_approvals(order_id, item_id, decision, reason, decided_by, decided_at) VALUES (?,?,?,?,?,?)", [o.id, id, "approved", "Running before the item was restricted", req.ctx.userId, nowIso()]);
                    grandfathered++;
                }
            }
        });
        audit(req, "stewardship.item", "item", id, { abx, restricted, group: b.group, before: { abx: !!cur.abx, restricted: !!cur.abx_restricted, group: cur.abx_group },
            ...(grandfathered ? { grandfathered } : {}) });
        return { ok: true, grandfathered };
    });
    // ======== approval
    /** Orders for restricted antimicrobials at this pharmacy that wait for approval, or were refused and still run. */
    app.get("/queue", async (req) => ({ mode: firstDoseMode(), canApprove: can(req.ctx, "abx.approve"), rows: approvalQueue(req.ctx.locationId) }));
    /** Approve or refuse an order for a restricted antimicrobial, for the item it has now. */
    app.post("/orders/:id/decision", async (req) => {
        requirePerm(req, "abx.approve");
        const id = parse(zId, req.params.id);
        const b = parse(z.object({ decision: z.enum(["approved", "refused"], { message: "Approve or refuse" }), reason: zReason,
            indication: z.string().trim().max(300).nullish().transform((v) => v || null) }), req.body);
        const d = db();
        const row = orderHere(req, id);
        if (!d.get("SELECT 1 FROM items WHERE id = ? AND abx_restricted = 1", [row.item_id]))
            throw bad("This medicine is not a restricted antimicrobial");
        d.run("INSERT INTO abx_approvals(order_id, item_id, decision, reason, indication, decided_by, decided_at) VALUES (?,?,?,?,?,?,?)", [id, row.item_id, b.decision, b.reason, b.indication, req.ctx.userId, nowIso()]);
        audit(req, `stewardship.${b.decision === "approved" ? "approve" : "refuse"}`, "order", id, { itemId: row.item_id, reason: b.reason, indication: b.indication, patientId: row.patient_id });
        return { ok: true, state: b.decision };
    });
    // ======== day-3 and day-7 reviews
    /** Antimicrobial orders at this pharmacy due for a review today. */
    app.get("/reviews", async (req) => reviewsDue(req.ctx.locationId));
    /** Record a review: continue, change (the prescriber is asked to change it) or stop (the order is stopped now). */
    app.post("/orders/:id/review", async (req) => {
        requirePerm(req, "orders");
        const id = parse(zId, req.params.id);
        const b = parse(z.object({ day: z.union([z.literal(3), z.literal(7)], { message: "Day 3 or day 7" }),
            decision: z.enum(["continue", "change", "stop"], { message: "Choose continue, change or stop" }),
            note: z.string().trim().max(500).nullish().transform((v) => v || null) }), req.body);
        if (b.decision !== "continue" && !(b.note && (b.note.match(/\p{L}/gu) ?? []).length >= 3))
            throw bad("Write why (3 letters at least)");
        const d = db();
        const row = orderHere(req, id);
        if (!d.get("SELECT 1 FROM items WHERE id = ? AND (abx = 1 OR abx_restricted = 1)", [row.item_id]))
            throw bad("This medicine is not marked as an antimicrobial");
        if (d.get("SELECT 1 FROM abx_reviews WHERE order_id = ? AND day = ?", [id, b.day]))
            throw new HttpError(409, `The day-${b.day} review of this order is already recorded`, { code: "already_reviewed" });
        const at = nowIso();
        d.tx(() => {
            d.run("INSERT INTO abx_reviews(order_id, day, decision, note, reviewed_by, reviewed_at) VALUES (?,?,?,?,?,?)", [id, b.day, b.decision, b.note, req.ctx.userId, at]);
            if (b.decision === "stop" && row.status !== "stopped")
                d.run("UPDATE medication_orders SET status = 'stopped', updated_at = ? WHERE id = ?", [at, id]);
        });
        audit(req, "stewardship.review", "order", id, { day: b.day, decision: b.decision, note: b.note });
        if (b.decision === "stop" && row.status !== "stopped")
            audit(req, "order.status", "order", id, { from: row.status, to: "stopped", by: `day-${b.day} antimicrobial review` });
        return { ok: true };
    });
    // ======== use
    app.get("/use", async (req) => {
        requirePerm(req, "analytics");
        const q = parse(z.object({ from: zDate.optional(), to: zDate.optional(), all: z.coerce.number().optional() }), req.query);
        const today = toLocalDate(clockNow());
        const to = q.to ?? today;
        const from = q.from ?? toLocalDate(addDays(parseLocal(to), -29));
        if (from > to)
            throw bad("The start of the period is after its end");
        if ((parseLocal(to).getTime() - parseLocal(from).getTime()) / 86_400_000 > 366)
            throw bad("Choose a period of a year at most");
        const all = !!q.all && can(req.ctx, "pharmacies.all");
        return { all, ...daysOfTherapy(db(), all ? null : req.ctx.locationId, from, to, today) };
    });
}
/** Orders for restricted antimicrobials at a pharmacy that wait for approval, or were refused and still run (also on Today). */
export function approvalQueue(locationId) {
    const d = db();
    const rows = d.all(`${ORDER_SELECT} WHERE i.abx_restricted = 1 AND o.status <> 'stopped' AND p.active = 1 AND d.location_id = ? ORDER BY o.created_at, o.id`, [locationId]);
    const states = approvalStates(d, rows);
    const names = new Map(d.all("SELECT id, display_name FROM users").map((u) => [u.id, u.display_name]));
    const groups = new Map(d.all("SELECT id, abx_group AS g FROM items WHERE abx_restricted = 1").map((r) => [r.id, r.g]));
    const now = clockNow();
    return rows.filter((r) => states.get(r.id)?.state !== "approved").map((r) => {
        const a = states.get(r.id);
        return {
            ...orderLine(r), group: groups.get(r.item_id) ?? null, state: a.state, reason: a.reason, decidedBy: a.decidedByName, decidedAt: a.decidedAt,
            firstDoseGiven: doseGiven(d, r.id), writtenBy: r.written_by ? names.get(r.written_by) ?? null : null,
            waitedMinutes: Math.max(0, Math.round((now.getTime() - parseLocal(String(r.created_at).slice(0, 19)).getTime()) / 60_000)),
        };
    });
}
/** Antimicrobial orders of a pharmacy due for their day-3 or day-7 review today (also on Today). */
export function reviewsDue(locationId) {
    const d = db();
    const today = toLocalDate(clockNow());
    const rows = d.all(`${ORDER_SELECT} WHERE (i.abx = 1 OR i.abx_restricted = 1) AND o.status = 'active' AND o.order_type <> 'once' AND p.active = 1
    AND d.location_id = ? AND o.start_date <= ? ORDER BY o.start_date, o.id`, [locationId, toLocalDate(addDays(clockNow(), -2))]);
    const sw = stewardshipOf(d, rows, today);
    return rows.filter((r) => sw.get(r.id)?.review).map((r) => {
        const s = sw.get(r.id);
        return { ...orderLine(r), day: s.review.day, dueDate: s.review.dueDate, dayOfTherapy: s.review.dayOfTherapy, restricted: s.restricted, approval: s.approval?.state ?? null };
    });
}
