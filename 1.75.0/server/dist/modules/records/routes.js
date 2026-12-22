// /api/records (release 1.7): the records a hospital pharmacy keeps and inspectors ask for —
//   controlled     the controlled medicines register (every movement with the running balance) and witnessed counts
//   fridges        fridge temperature readings, out-of-range flagged with what was done
//   carts          emergency carts and ward stock: contents with par levels, checks (seal, quantities, expiries), restock
//   interventions  pharmacists' clinical interventions and whether the prescriber accepted them
//   accreditation  one report of all of it (and the safety alerts, recalls, expiry) for a period
// Permissions: "Keep the pharmacy records" (readings, checks, interventions), "Set up the records" (fridges, carts,
// controlled flags, with the catalogue's permission); the register needs either "Keep the records" or "See reports",
// the accreditation pack "See reports".
import { featureOn } from "../../core/feature-gate.js";
import { admissions } from "../medrec/routes.js";
import { daysOfTherapy } from "../stewardship/dot.js";
import { qualityPack } from "../quality/pack.js";
import { z } from "zod";
import { db } from "../../db/index.js";
import { audit, bad, can, HttpError, notFound, parse, requirePerm, zDate, zId, zNumber } from "../../lib/http.js";
import { addDays, nowIso, now as clockNow, parseLocal, toLocalDate } from "../../lib/time.js";
import { round3 } from "../../core/schedule.js";
import { witness, zWitness } from "./witness.js";
import { available, dispenseFEFO, lastDispensedBatch } from "../../core/fefo.js";
import { move } from "../stock/service.js";
import { requireFeature } from "../../core/feature-gate.js";
import { patientInLocation } from "../patients/scope.js";
export const INTERVENTION_KINDS = ["dose", "interaction", "allergy", "duplicate", "renal", "route", "iv_compatibility", "indication", "monitoring", "other"];
const zText = (max = 500) => z.string().trim().max(max).nullish().transform((v) => v || null);
const zRange = z.object({ from: zDate.optional(), to: zDate.optional() });
const range = (q) => {
    const to = q.to ?? toLocalDate(clockNow());
    return { from: q.from ?? toLocalDate(addDays(parseLocal(to), -29)), to };
};
/** All real stock of an item at a pharmacy (expired and held too: the register counts what is in the cupboard). */
const onHand = (itemId, loc) => round3(db().get("SELECT COALESCE(SUM(qty),0) q FROM batches WHERE item_id = ? AND location_id = ? AND is_placeholder = 0", [itemId, loc]).q);
export default async function routes(app) {
    // ======== controlled medicines
    app.get("/controlled/items", async (req) => {
        const loc = req.ctx.locationId;
        return db().all(`SELECT i.id AS "itemId", i.name AS "itemName", i.selection_name AS "selectionName", i.unit, i.controlled, i.custody_page AS "custodyPage",
         (SELECT COALESCE(SUM(qty),0) FROM batches b WHERE b.item_id = i.id AND b.location_id = ? AND b.is_placeholder = 0) AS "onHand",
         (SELECT MAX(at) FROM cd_checks c WHERE c.item_id = i.id AND c.location_id = ?) AS "lastCheck",
         (SELECT ROUND(counted - expected, 3) FROM cd_checks c WHERE c.item_id = i.id AND c.location_id = ? ORDER BY at DESC, id DESC LIMIT 1) AS "lastDifference"
       FROM items i WHERE i.controlled IS NOT NULL
         -- (an item taken off the catalogue that is still in the cupboard is still counted and registered, 1.38)
         AND (i.active = 1 OR EXISTS (SELECT 1 FROM batches b WHERE b.item_id = i.id AND b.location_id = ? AND b.qty > 0.0005))
       ORDER BY "onHand" <= 0, i.controlled, i.name COLLATE NOCASE`, [loc, loc, loc, loc])
            .map((r) => ({ ...r, onHand: round3(r.onHand) }));
    });
    /** Mark an item controlled (narcotic / psychotropic) or not. */
    app.patch("/controlled/items/:itemId", async (req) => {
        // the flag is the catalogue's (every pharmacy's register and the accreditation pack follow it)
        requirePerm(req, "records.setup");
        requirePerm(req, "items");
        const itemId = String(req.params.itemId);
        const b = parse(z.object({ controlled: z.enum(["narcotic", "psychotropic"]).nullable() }), req.body);
        if (!db().get("SELECT 1 FROM items WHERE id = ?", [itemId]))
            throw notFound("Item");
        db().run("UPDATE items SET controlled = ? WHERE id = ?", [b.controlled, itemId]);
        audit(req, "records.controlled_flag", "item", itemId, b);
        return { ok: true };
    });
    /**
     * The register of one controlled medicine at this pharmacy for a period: the balance brought forward, every movement
     * (received, dispensed to a patient, returned, transferred, adjusted) with the balance after it, and the counts.
     */
    app.get("/controlled/register", async (req) => {
        if (!can(req.ctx, "reports") && !can(req.ctx, "records"))
            requirePerm(req, "reports");
        const q = parse(zRange.extend({ itemId: z.string().trim().min(1) }), req.query);
        const { from, to } = range(q);
        const loc = req.ctx.locationId;
        const item = db().get(`SELECT id, name, selection_name AS "selectionName", unit, controlled, custody_page AS "custodyPage" FROM items WHERE id = ?`, [q.itemId]);
        if (!item)
            throw notFound("Item");
        const opening = round3(db().get(`SELECT COALESCE(SUM(m.qty_delta),0) q FROM stock_movements m JOIN batches b ON b.id = m.batch_id
       WHERE b.item_id = ? AND b.location_id = ? AND b.is_placeholder = 0 AND m.at < ?`, [q.itemId, loc, from]).q);
        const rows = db().all(`SELECT m.id, m.at, m.kind, m.qty_delta AS "qtyDelta", m.note, m.ref, b.batch_no AS "batchNo", b.expiry_date AS expiry, u.display_name AS "user",
         x.patient_id AS "patientId", COALESCE(p.name, x.patient_name, wp.name) AS "patientName", dep.name AS department, x.type AS "dispenseType",
         -- (1.74) a waste (the rest of an ampoule) with its witness and reason; a dispense signed by a witness
         CASE WHEN cw.id IS NOT NULL THEN 1 ELSE 0 END AS waste, cw.reason AS "wasteReason", COALESCE(ww.display_name, xw.display_name) AS witness
       FROM stock_movements m JOIN batches b ON b.id = m.batch_id LEFT JOIN users u ON u.id = m.user_id
       LEFT JOIN dispenses x ON x.id = m.dispense_id LEFT JOIN patients p ON p.id = x.patient_id LEFT JOIN departments dep ON dep.id = p.department_id
       LEFT JOIN users xw ON xw.id = x.witness_id
       LEFT JOIN cd_waste cw ON m.ref = 'cd_waste:' || cw.id LEFT JOIN users ww ON ww.id = cw.witness_id LEFT JOIN patients wp ON wp.id = cw.patient_id
       WHERE b.item_id = ? AND b.location_id = ? AND b.is_placeholder = 0 AND m.at >= ? AND m.at < date(?, '+1 day')
       ORDER BY m.at, m.id`, [q.itemId, loc, from, to]);
        let bal = opening;
        const lines = rows.map((r) => { bal = round3(bal + r.qtyDelta); return { ...r, waste: !!r.waste, balance: bal }; });
        const checks = db().all(`SELECT c.at, c.expected, c.counted, c.note, u.display_name AS "user", w.display_name AS witness FROM cd_checks c
       LEFT JOIN users u ON u.id = c.user_id LEFT JOIN users w ON w.id = c.witness_id
       WHERE c.item_id = ? AND c.location_id = ? AND c.at >= ? AND c.at < date(?, '+1 day') ORDER BY c.at`, [q.itemId, loc, from, to]);
        return { item, from, to, opening, closing: bal, onHand: onHand(q.itemId, loc), lines, checks };
    });
    /** A witnessed count of a controlled medicine: the cupboard against the register. */
    app.post("/controlled/checks", async (req) => {
        requirePerm(req, "records");
        const b = parse(z.object({ itemId: z.string().trim().min(1), counted: zNumber(z.coerce.number({ error: "Enter the counted quantity" }).finite().min(0).max(1_000_000)).transform(round3), note: zText(), witness: zWitness,
            /** The register's figure shown when counting (a pharmacy PC's own, kept when its count is replayed here). */
            expected: zNumber(z.coerce.number().finite().min(0).max(100_000_000)).nullish() }), req.body);
        const it = db().get("SELECT controlled FROM items WHERE id = ?", [b.itemId]);
        if (!it)
            throw notFound("Item");
        if (!it.controlled)
            throw bad("This item is not marked as controlled");
        // replayed from a pharmacy PC: the figures that were signed there (this server's stock may differ until it catches up)
        const replay = req.ctx.token === "replay";
        const expected = replay && b.expected != null ? round3(b.expected) : onHand(b.itemId, req.ctx.locationId);
        // The figure the pharmacist counted against changed meanwhile (a dose given since the list was loaded): count against
        // the new one. (On a pharmacy PC the figure sent is the one queued, so it must be the one signed here, 1.38.)
        if (!replay && b.expected != null && Math.abs(round3(b.expected) - expected) > 0.0005)
            throw new HttpError(409, `The register changed to ${expected} since the list was loaded — check the count against it`, { code: "register_changed", expected });
        if (!replay && Math.abs(expected - b.counted) > 0.0005 && !b.note)
            throw new HttpError(400, `The count differs from the register (${expected}) — say why in the note`);
        const w = witness(req, b.witness); // last (1.75): a count sent back for another reason is not signed twice
        const id = db().run("INSERT INTO cd_checks(item_id, location_id, at, expected, counted, note, user_id, witness_id) VALUES (?,?,?,?,?,?,?,?)", [b.itemId, req.ctx.locationId, nowIso(), expected, b.counted, b.note, req.ctx.userId, w]).lastId;
        audit(req, "records.cd_check", "item", b.itemId, { checkId: id, expected, counted: b.counted, witness: w });
        return { id, expected, counted: b.counted, difference: round3(b.counted - expected) };
    });
    /**
     * (1.74) The wasted part of a controlled dose (half an ampoule drawn up, the rest thrown away), witnessed: it leaves
     * the batch the dose came from as an adjustment, so the register balances with the cupboard (it showed 9.5 ampoules
     * for good). The batch is the dispense's (runId), the one named, or the last one given to the patient.
     */
    app.post("/controlled/waste", async (req) => {
        if (!can(req.ctx, "records"))
            requirePerm(req, "dispense");
        if (req.ctx.token !== "replay")
            requireFeature("cd_waste");
        const b = parse(z.object({
            itemId: z.string().trim().min(1, "Choose the item"),
            qty: zNumber(z.coerce.number({ error: "Enter the quantity wasted" }).finite().gt(0, "The quantity wasted must be greater than zero").max(1000, "The quantity wasted is too large")).transform(round3)
                .refine((v) => v > 0, "The quantity wasted must be at least 0.001"),
            runId: zText(80), batchNo: zText(60), patientId: zText(30),
            reason: z.string().trim().min(2, "Say what was wasted and why (for example: the rest of the ampoule after a 5 mg dose)").max(300),
            witness: zWitness,
        }), req.body);
        const d = db(), loc = req.ctx.locationId;
        const it = d.get("SELECT controlled FROM items WHERE id = ?", [b.itemId]);
        if (!it)
            throw notFound("Item");
        if (!it.controlled)
            throw bad("This item is not marked as controlled");
        const p = b.patientId ? patientInLocation(d, b.patientId, loc) : null;
        const batchToWaste = () => {
            const real = (id) => (id ? d.get("SELECT id, batch_no, qty FROM batches WHERE id = ? AND item_id = ? AND location_id = ? AND is_placeholder = 0", [id, b.itemId, loc]) : undefined);
            const from = b.runId ? d.get("SELECT batch_id FROM dispenses WHERE run_id = ? AND item_id = ? AND location_id = ? AND type <> 'return' ORDER BY id DESC LIMIT 1", [b.runId, b.itemId, loc]) : undefined;
            if (b.runId && !from)
                throw bad("That dispense is not of this item in this pharmacy");
            // a dispense taken from TEMP (no batch yet) wastes from the pharmacy's real stock below, like a waste without a dispense
            let bt = real(from?.batch_id);
            if (!bt && b.batchNo)
                bt = d.get("SELECT id, batch_no, qty FROM batches WHERE item_id = ? AND location_id = ? AND batch_no = ? COLLATE NOCASE AND is_placeholder = 0 ORDER BY qty DESC LIMIT 1", [b.itemId, loc, b.batchNo]);
            if (!bt && b.batchNo)
                throw bad(`Batch ${b.batchNo} of this item is not in this pharmacy`);
            if (!bt && p)
                bt = real(lastDispensedBatch(d, p.id, b.itemId, loc)?.batch_id);
            if (!bt)
                bt = d.get(`SELECT id, batch_no, qty FROM batches WHERE item_id = ? AND location_id = ? AND is_placeholder = 0 AND qty > 0
        ORDER BY IFNULL(expiry_date, '9999-12-31'), id LIMIT 1`, [b.itemId, loc]);
            if (!bt)
                throw bad("There is no stock of this item in this pharmacy to waste from");
            if (bt.qty + 1e-9 < b.qty)
                throw bad(`Batch ${bt.batch_no} holds only ${round3(bt.qty)}: the waste cannot be more than that`);
            return bt;
        };
        const bt = batchToWaste();
        const w = witness(req, b.witness, "waste"); // (1.75) signed last, once the batch is known to hold it
        const batch = d.tx(() => {
            const id = d.run(`INSERT INTO cd_waste(location_id, item_id, batch_id, qty, at, patient_id, run_id, reason, user_id, witness_id) VALUES (?,?,?,?,?,?,?,?,?,?)`, [loc, b.itemId, bt.id, b.qty, nowIso(), p?.id ?? null, b.runId, b.reason, req.ctx.userId, w]).lastId;
            move(d, bt.id, "adjust", -b.qty, req.ctx.userId, `Waste: ${b.reason}`, nowIso(), `cd_waste:${id}`);
            return { id, batchNo: bt.batch_no };
        });
        audit(req, "records.cd_waste", "item", b.itemId, { wasteId: batch.id, qty: b.qty, batchNo: batch.batchNo, patientId: p?.id ?? null, runId: b.runId, witness: w });
        return { id: batch.id, qty: b.qty, batchNo: batch.batchNo, onHand: onHand(b.itemId, loc) };
    });
    // ======== fridges
    app.get("/fridges", async (req) => {
        const today = toLocalDate(clockNow());
        return db().all(`SELECT f.id, f.name, f.min_c AS "minC", f.max_c AS "maxC", f.readings_per_day AS "readingsPerDay", f.active,
         (SELECT temp_c FROM fridge_readings r WHERE r.fridge_id = f.id ORDER BY at DESC, id DESC LIMIT 1) AS "lastTemp",
         (SELECT at FROM fridge_readings r WHERE r.fridge_id = f.id ORDER BY at DESC, id DESC LIMIT 1) AS "lastAt",
         (SELECT COUNT(*) FROM fridge_readings r WHERE r.fridge_id = f.id AND r.at >= ?) AS "today",
         (SELECT COUNT(*) FROM fridge_readings r WHERE r.fridge_id = f.id AND r.out_of_range = 1 AND r.at >= date(?, '-6 days')) AS "outOfRangeWeek"
       FROM fridges f WHERE f.location_id = ? ORDER BY f.active DESC, f.name`, [today, today, req.ctx.locationId]).map((f) => ({ ...f, active: !!f.active }));
    });
    const zFridge = z.object({ name: z.string().trim().min(2).max(80), minC: zNumber(z.coerce.number({ error: "Enter the lowest temperature" }).finite().min(-40).max(30)),
        maxC: zNumber(z.coerce.number({ error: "Enter the highest temperature" }).finite().min(-40).max(40)),
        readingsPerDay: z.coerce.number().int().min(1).max(24).default(2), active: z.boolean().optional() }).refine((f) => f.maxC > f.minC, "The highest temperature must be above the lowest");
    app.post("/fridges", async (req) => {
        requirePerm(req, "records.setup");
        const b = parse(zFridge, req.body);
        const id = db().run("INSERT INTO fridges(location_id, name, min_c, max_c, readings_per_day, active, created_at) VALUES (?,?,?,?,?,1,?)", [req.ctx.locationId, b.name, b.minC, b.maxC, b.readingsPerDay, nowIso()]).lastId;
        audit(req, "records.fridge_create", "fridge", id, b);
        return { id };
    });
    const ownFridge = (req, id) => {
        const f = db().get("SELECT id, location_id, min_c, max_c, active FROM fridges WHERE id = ?", [id]);
        if (!f || f.location_id !== req.ctx.locationId)
            throw notFound("Fridge");
        return f;
    };
    app.put("/fridges/:id", async (req) => {
        requirePerm(req, "records.setup");
        const id = parse(zId, req.params.id);
        ownFridge(req, id);
        const b = parse(zFridge, req.body);
        db().run("UPDATE fridges SET name=?, min_c=?, max_c=?, readings_per_day=?, active=? WHERE id=?", [b.name, b.minC, b.maxC, b.readingsPerDay, b.active === false ? 0 : 1, id]);
        audit(req, "records.fridge_update", "fridge", id, b);
        return { ok: true };
    });
    app.post("/fridges/:id/readings", async (req) => {
        requirePerm(req, "records");
        const id = parse(zId, req.params.id);
        const f = ownFridge(req, id);
        if (!f.active)
            throw bad("This fridge is not in use");
        // a blank or unreadable value is not 0 °C
        const t = z.number({ error: "Temperature must be a number" }).finite().min(-50).max(60);
        const num = (v) => (v === "" || v == null ? v ?? undefined : typeof v === "string" ? Number(v.replace(",", ".")) : v);
        const b = parse(z.object({ tempC: z.preprocess((v) => (v === "" || v == null ? undefined : num(v)), t),
            minC: z.preprocess((v) => (v === "" || v == null ? null : num(v)), t.nullable()), maxC: z.preprocess((v) => (v === "" || v == null ? null : num(v)), t.nullable()),
            action: zText() }), req.body);
        const out = [b.tempC, b.minC, b.maxC].some((v) => v != null && (v < f.min_c || v > f.max_c));
        if (out && !b.action)
            throw new HttpError(400, `Out of range (${f.min_c}–${f.max_c} °C): say what was done (for example: door closed, medicines moved, engineer called)`, { code: "out_of_range" });
        const rid = db().run("INSERT INTO fridge_readings(fridge_id, at, temp_c, min_c, max_c, out_of_range, action, user_id) VALUES (?,?,?,?,?,?,?,?)", [id, nowIso(), b.tempC, b.minC ?? null, b.maxC ?? null, out ? 1 : 0, b.action, req.ctx.userId]).lastId;
        audit(req, "records.fridge_reading", "fridge", id, { readingId: rid, tempC: b.tempC, outOfRange: out });
        return { id: rid, outOfRange: out };
    });
    app.get("/fridges/:id/readings", async (req) => {
        const id = parse(zId, req.params.id);
        ownFridge(req, id);
        const { from, to } = range(parse(zRange, req.query));
        return db().all(`SELECT r.id, r.at, r.temp_c AS "tempC", r.min_c AS "minC", r.max_c AS "maxC", r.out_of_range AS "outOfRange", r.action, u.display_name AS "user"
       FROM fridge_readings r LEFT JOIN users u ON u.id = r.user_id WHERE r.fridge_id = ? AND r.at >= ? AND r.at < date(?, '+1 day') ORDER BY r.at`, [id, from, to])
            .map((r) => ({ ...r, outOfRange: !!r.outOfRange }));
    });
    // ======== emergency carts and ward stock
    const cartRow = (id, loc) => {
        const c = db().get(`SELECT c.id, c.name, c.kind, c.department_id AS "departmentId", d.name AS department, c.check_every_days AS "checkEveryDays", c.active, c.location_id AS "locationId"
       FROM carts c LEFT JOIN departments d ON d.id = c.department_id WHERE c.id = ?`, [id]);
        if (!c || c.locationId !== loc)
            throw notFound("Cart");
        return c;
    };
    app.get("/carts", async (req) => {
        const today = toLocalDate(clockNow());
        return db().all(`SELECT c.id, c.name, c.kind, d.name AS department, c.check_every_days AS "checkEveryDays", c.active,
         (SELECT COUNT(*) FROM cart_items ci WHERE ci.cart_id = c.id) AS "itemCount",
         (SELECT MAX(at) FROM cart_checks k WHERE k.cart_id = c.id) AS "lastCheck",
         (SELECT status FROM cart_checks k WHERE k.cart_id = c.id ORDER BY at DESC, id DESC LIMIT 1) AS "lastStatus",
         (SELECT MIN(cl.nearest_expiry) FROM cart_check_lines cl WHERE cl.check_id = (SELECT id FROM cart_checks k WHERE k.cart_id = c.id ORDER BY at DESC, id DESC LIMIT 1)
            AND cl.nearest_expiry IS NOT NULL) AS "nearestExpiry"
       FROM carts c LEFT JOIN departments d ON d.id = c.department_id WHERE c.location_id = ? ORDER BY c.active DESC, c.name`, [req.ctx.locationId])
            .map((c) => ({ ...c, active: !!c.active, due: !c.lastCheck || toLocalDate(addDays(parseLocal(c.lastCheck.slice(0, 10)), c.checkEveryDays)) <= today }));
    });
    app.get("/carts/:id", async (req) => {
        const c = cartRow(parse(zId, req.params.id), req.ctx.locationId);
        const last = db().get("SELECT id FROM cart_checks WHERE cart_id = ? ORDER BY at DESC, id DESC LIMIT 1", [c.id]);
        const items = db().all(`SELECT ci.item_id AS "itemId", i.name AS "itemName", i.selection_name AS "selectionName", i.unit, ci.par_qty AS "parQty",
         cl.present AS "lastPresent", cl.nearest_expiry AS "lastExpiry"
       FROM cart_items ci JOIN items i ON i.id = ci.item_id LEFT JOIN cart_check_lines cl ON cl.check_id = ? AND cl.item_id = ci.item_id
       WHERE ci.cart_id = ? ORDER BY i.name COLLATE NOCASE`, [last?.id ?? 0, c.id]).map((r) => ({ ...r, availableHere: available(db(), r.itemId, req.ctx.locationId, { includePlaceholders: false }) }));
        const checks = db().all(`SELECT k.id, k.at, k.seal_no AS "sealNo", k.status, k.note, u.display_name AS "user" FROM cart_checks k LEFT JOIN users u ON u.id = k.user_id
       WHERE k.cart_id = ? ORDER BY k.at DESC, k.id DESC LIMIT 50`, [c.id]);
        return { ...c, active: !!c.active, items, checks };
    });
    const zCart = z.object({
        name: z.string().trim().min(2).max(80), kind: z.enum(["emergency", "ward_stock"]).default("emergency"),
        departmentId: z.coerce.number().int().positive().nullish(), checkEveryDays: z.coerce.number().int().min(1).max(365).default(30), active: z.boolean().optional(),
        items: z.array(z.object({ itemId: z.string().trim().min(1), parQty: zNumber(z.coerce.number({ error: "Enter the quantity" }).finite().positive().min(0.001, "Quantity must be at least 0.001").max(100000)).transform(round3) })).max(300),
    });
    const saveCart = (req, id) => {
        const b = parse(zCart, req.body);
        const d = db();
        if (b.departmentId && !d.get("SELECT 1 FROM departments WHERE id = ? AND location_id = ?", [b.departmentId, req.ctx.locationId]))
            throw bad("Choose a department of this pharmacy");
        if (new Set(b.items.map((i) => i.itemId)).size !== b.items.length)
            throw bad("An item is listed twice");
        return d.tx(() => {
            let cid = id;
            if (cid == null)
                cid = d.run("INSERT INTO carts(location_id, department_id, name, kind, check_every_days, active, created_at) VALUES (?,?,?,?,?,1,?)", [req.ctx.locationId, b.departmentId ?? null, b.name, b.kind, b.checkEveryDays, nowIso()]).lastId;
            else
                d.run("UPDATE carts SET department_id=?, name=?, kind=?, check_every_days=?, active=? WHERE id=?", [b.departmentId ?? null, b.name, b.kind, b.checkEveryDays, b.active === false ? 0 : 1, cid]);
            d.run("DELETE FROM cart_items WHERE cart_id = ?", [cid]);
            for (const i of b.items) {
                if (!d.get("SELECT 1 FROM items WHERE id = ?", [i.itemId]))
                    throw bad(`Item ${i.itemId} not found`);
                d.run("INSERT INTO cart_items(cart_id, item_id, par_qty) VALUES (?,?,?)", [cid, i.itemId, i.parQty]);
            }
            audit(req, id == null ? "records.cart_create" : "records.cart_update", "cart", cid, { name: b.name, items: b.items.length });
            return { id: cid };
        });
    };
    app.post("/carts", async (req) => { requirePerm(req, "records.setup"); return saveCart(req, null); });
    app.put("/carts/:id", async (req) => {
        requirePerm(req, "records.setup");
        const id = parse(zId, req.params.id);
        cartRow(id, req.ctx.locationId);
        return saveCart(req, id);
    });
    /**
     * A check of a cart: the seal number, what is in it and the nearest expiry of each item. With restock, what is missing
     * (up to the par level) is dispensed from this pharmacy's stock to the cart (earliest expiry first, type "cart").
     */
    app.post("/carts/:id/checks", async (req) => {
        requirePerm(req, "records");
        const id = parse(zId, req.params.id);
        const c = cartRow(id, req.ctx.locationId);
        const b = parse(z.object({ sealNo: zText(40), note: zText(), restock: z.boolean().optional(),
            lines: z.array(z.object({ itemId: z.string().trim().min(1), present: zNumber(z.coerce.number({ error: "Enter how many are present" }).finite().min(0).max(100000)),
                expired: zNumber(z.coerce.number({ error: "Enter how many are expired" }).finite().min(0).max(100000)).default(0), nearestExpiry: zDate.nullish() })).max(300) }), req.body);
        if (b.restock)
            requirePerm(req, "dispense");
        const d = db();
        const par = new Map(d.all("SELECT item_id, par_qty FROM cart_items WHERE cart_id = ?", [id]).map((r) => [r.item_id, r.par_qty]));
        for (const l of b.lines)
            if (!par.has(l.itemId))
                throw bad(`Item ${l.itemId} is not in this cart`);
        // a check covers the whole cart, each item once
        if (new Set(b.lines.map((l) => l.itemId)).size !== b.lines.length)
            throw bad("An item is listed twice");
        if (b.lines.length !== par.size)
            throw bad("Check every item of the cart");
        const today = toLocalDate(clockNow());
        for (const l of b.lines) {
            if (l.expired > l.present + 0.0005)
                throw bad("More expired than present");
            if (l.nearestExpiry && l.nearestExpiry < today && !l.expired)
                throw bad("A pack has expired: say how many are expired (they are replaced)");
        }
        return d.tx(() => {
            const checkId = d.run("INSERT INTO cart_checks(cart_id, at, seal_no, status, note, user_id) VALUES (?,?,?,?,?,?)", [id, nowIso(), b.sealNo, "ok", b.note, req.ctx.userId]).lastId;
            let short = 0, restocked = 0;
            for (const l of b.lines) {
                // what is short of the par, counting expired packs (taken out) as missing
                const missing = round3(Math.max(0, par.get(l.itemId) - (l.present - l.expired)));
                let put = 0, restockedExpiry = null;
                if (missing > 0 && b.restock) {
                    const r = dispenseFEFO(d, { locationId: req.ctx.locationId, itemId: l.itemId, qty: missing, type: "cart", userId: req.ctx.userId,
                        includePlaceholders: false, notes: `Cart: ${c.name}`, patientName: c.department ?? c.name });
                    put = r.dispensed;
                    restockedExpiry = r.lines.map((x) => x.expiry).filter((x) => !!x).sort()[0] ?? null;
                    restocked += put;
                }
                if (missing - put > 0.0005)
                    short++;
                // The nearest expiry the checker gave is the expired packs' when some were taken out: kept, the next check would
                // start from a date already past. The restocked packs' instead (what is known of the cart now, 1.38).
                const nearest = l.expired > 0 ? (put > 0 ? restockedExpiry : null) : l.nearestExpiry ?? null;
                d.run("INSERT INTO cart_check_lines(check_id, item_id, present, expired, nearest_expiry, restocked) VALUES (?,?,?,?,?,?)", [checkId, l.itemId, l.present, l.expired, nearest, put]);
            }
            const status = short ? "needs_restock" : restocked > 0 ? "restocked" : "ok";
            d.run("UPDATE cart_checks SET status = ? WHERE id = ?", [status, checkId]);
            audit(req, "records.cart_check", "cart", id, { checkId, status, restocked });
            return { id: checkId, status, restocked: round3(restocked) };
        });
    });
    // ======== interventions
    app.get("/interventions", async (req) => {
        const q = parse(zRange.extend({ patientId: z.string().trim().max(100).optional() }), req.query);
        const { from, to } = range(q);
        const where = ["v.location_id = ?", "v.at >= ?", "v.at < date(?, '+1 day')"];
        const params = [req.ctx.locationId, from, to];
        if (q.patientId) {
            where.push("v.patient_id = ?");
            params.push(q.patientId);
        }
        const rows = db().all(`SELECT v.id, v.at, v.patient_id AS "patientId", p.name AS "patientName", v.order_id AS "orderId", v.item_id AS "itemId", COALESCE(i.selection_name, i.name) AS "itemName",
         v.kind, v.problem, v.recommendation, v.prescriber, v.outcome, v.significance, u.display_name AS "user"
       FROM interventions v LEFT JOIN patients p ON p.id = v.patient_id LEFT JOIN items i ON i.id = v.item_id LEFT JOIN users u ON u.id = v.user_id
       WHERE ${where.join(" AND ")} ORDER BY v.at DESC LIMIT 1000`, params);
        // the figures over the whole period (the list stops at 1000)
        const agg = db().get(`SELECT COUNT(*) total, SUM(CASE WHEN v.outcome IN ('accepted','modified') THEN 1 ELSE 0 END) accepted, SUM(CASE WHEN v.outcome <> 'pending' THEN 1 ELSE 0 END) decided
       FROM interventions v WHERE ${where.join(" AND ")}`, params);
        return { from, to, rows, total: agg.total, accepted: agg.accepted ?? 0,
            acceptanceRate: agg.decided ? Math.round(((agg.accepted ?? 0) / agg.decided) * 100) : null };
    });
    const zIntervention = z.object({
        patientId: z.string().trim().max(100).nullish(), orderId: z.coerce.number().int().positive().nullish(), itemId: z.string().trim().max(40).nullish(),
        kind: z.enum(INTERVENTION_KINDS), problem: z.string().trim().min(3, "Describe the problem").max(1000), recommendation: zText(1000), prescriber: zText(120),
        outcome: z.enum(["pending", "accepted", "modified", "rejected"]).default("pending"), significance: z.enum(["minor", "moderate", "major"]).nullish(),
    });
    app.post("/interventions", async (req) => {
        requirePerm(req, "records");
        const b = parse(zIntervention, req.body);
        if (b.patientId)
            patientInLocation(db(), b.patientId, req.ctx.locationId);
        if (b.orderId && !db().get("SELECT 1 FROM medication_orders WHERE id = ? AND patient_id IS ?", [b.orderId, b.patientId ?? null]))
            throw bad("The order is not this patient's");
        if (b.itemId && !db().get("SELECT 1 FROM items WHERE id = ?", [b.itemId]))
            throw bad("Item not found");
        const id = db().run(`INSERT INTO interventions(at, location_id, patient_id, order_id, item_id, kind, problem, recommendation, prescriber, outcome, significance, user_id, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`, [nowIso(), req.ctx.locationId, b.patientId ?? null, b.orderId ?? null, b.itemId ?? null, b.kind, b.problem, b.recommendation,
            b.prescriber, b.outcome, b.significance ?? null, req.ctx.userId, nowIso()]).lastId;
        audit(req, "records.intervention", "intervention", id, { kind: b.kind, patientId: b.patientId, outcome: b.outcome });
        return { id };
    });
    app.patch("/interventions/:id", async (req) => {
        requirePerm(req, "records");
        const id = parse(zId, req.params.id);
        const v = db().get("SELECT location_id FROM interventions WHERE id = ?", [id]);
        if (!v || v.location_id !== req.ctx.locationId)
            throw notFound("Intervention");
        const b = parse(z.object({ outcome: z.enum(["pending", "accepted", "modified", "rejected"]), recommendation: zText(1000).optional(), prescriber: zText(120).optional() }), req.body);
        db().run(`UPDATE interventions SET outcome = ?, recommendation = COALESCE(?, recommendation), prescriber = COALESCE(?, prescriber), updated_at = ? WHERE id = ?`, [b.outcome, b.recommendation ?? null, b.prescriber ?? null, nowIso(), id]);
        audit(req, "records.intervention_outcome", "intervention", id, b);
        return { ok: true };
    });
    // ======== accreditation pack
    /** The period's records in one report for inspectors (this pharmacy, or ?all=1 every pharmacy). */
    app.get("/accreditation", async (req) => {
        requirePerm(req, "reports");
        const q = parse(zRange.extend({ all: z.coerce.number().optional() }), req.query);
        const { from, to } = range(q);
        return accreditationPack(db(), !!q.all && can(req.ctx, "pharmacies.all") ? null : req.ctx.locationId, from, to);
    });
}
/** The period's records of a pharmacy (null: every one): the accreditation pack, and what the GAHAR evidence reads (modules/gahar). */
export function accreditationPack(d, locationId, from, to) {
    const all = locationId == null;
    const loc = (col) => (all ? "1=1" : `${col} = ${Number(locationId)}`);
    const inRange = (col) => `${col} >= '${from}' AND ${col} < date('${to}', '+1 day')`;
    const days = Math.max(1, Math.round((parseLocal(to).getTime() - parseLocal(from).getTime()) / 86_400_000) + 1);
    const safety = d.all(`SELECT kind, action, COUNT(*) n FROM safety_alerts WHERE ${loc("location_id")} AND ${inRange("at")} GROUP BY kind, action ORDER BY kind`);
    const interventions = d.all(`SELECT kind, outcome, COUNT(*) n FROM interventions WHERE ${loc("location_id")} AND ${inRange("at")} GROUP BY kind, outcome ORDER BY kind`);
    const fridges = d.all(`SELECT f.id, f.name, l.name AS pharmacy, f.min_c AS "minC", f.max_c AS "maxC", f.readings_per_day AS "perDay", f.created_at AS "createdAt",
       (SELECT COUNT(*) FROM fridge_readings r WHERE r.fridge_id = f.id AND ${inRange("r.at")}) AS readings,
       (SELECT COUNT(*) FROM fridge_readings r WHERE r.fridge_id = f.id AND r.out_of_range = 1 AND ${inRange("r.at")}) AS "outOfRange",
       (SELECT MIN(temp_c) FROM fridge_readings r WHERE r.fridge_id = f.id AND ${inRange("r.at")}) AS "lowest",
       (SELECT MAX(temp_c) FROM fridge_readings r WHERE r.fridge_id = f.id AND ${inRange("r.at")}) AS "highest"
     FROM fridges f JOIN locations l ON l.id = f.location_id
     WHERE (f.active = 1 OR EXISTS (SELECT 1 FROM fridge_readings r WHERE r.fridge_id = f.id AND ${inRange("r.at")})) AND ${loc("f.location_id")} ORDER BY l.name, f.name`)
        .map((f) => {
        // the readings due: from the period's start (or when the fridge was added) up to its end (or now), today in part
        const start = Math.max(parseLocal(from).getTime(), parseLocal(String(f.createdAt).slice(0, 19)).getTime());
        const end = Math.min(addDays(parseLocal(to), 1).getTime(), clockNow().getTime());
        // (in local days: the spring clock change makes one day 23 hours, which is still one day of readings)
        const dstShift = (new Date(start).getTimezoneOffset() - new Date(end).getTimezoneOffset()) * 60_000;
        const expected = Math.max(0, Math.floor(((end - start + dstShift) / 86_400_000) * f.perDay + 1e-9));
        const { createdAt: _c, ...rest } = f;
        return { ...rest, expected, compliance: expected ? Math.min(100, Math.round((f.readings / expected) * 100)) : null };
    });
    const controlled = d.all(`SELECT i.id AS "itemId", COALESCE(i.selection_name, i.name) AS "itemName", i.controlled, COUNT(c.id) AS checks,
       SUM(CASE WHEN ABS(c.counted - c.expected) > 0.0005 THEN 1 ELSE 0 END) AS discrepancies
     FROM items i LEFT JOIN cd_checks c ON c.item_id = i.id AND ${loc("c.location_id")} AND ${inRange("c.at")}
     WHERE i.controlled IS NOT NULL GROUP BY i.id
     HAVING MAX(i.active) = 1 OR COUNT(c.id) > 0 OR EXISTS (SELECT 1 FROM batches b WHERE b.item_id = i.id AND ${loc("b.location_id")} AND b.qty > 0.0005)
     ORDER BY i.controlled, i.name`);
    const carts = d.all(`SELECT c.name, l.name AS pharmacy, c.check_every_days AS "every", COUNT(k.id) AS checks, MAX(k.at) AS "lastCheck",
       SUM(CASE WHEN k.status = 'needs_restock' THEN 1 ELSE 0 END) AS "leftShort"
     FROM carts c JOIN locations l ON l.id = c.location_id LEFT JOIN cart_checks k ON k.cart_id = c.id AND ${inRange("k.at")}
     WHERE ${loc("c.location_id")} GROUP BY c.id HAVING MAX(c.active) = 1 OR COUNT(k.id) > 0 ORDER BY l.name, c.name`);
    const recalls = d.all(`SELECT h.kind, COALESCE(i.selection_name, i.name) AS "itemName", h.batch_no AS "batchNo", h.reason, h.created_at AS at FROM batch_holds h JOIN items i ON i.id = h.item_id
     WHERE ${inRange("h.created_at")} AND (h.location_id IS NULL OR ${loc("h.location_id")}) ORDER BY h.created_at`);
    const expiredNow = d.get(`SELECT COUNT(*) batches, ROUND(COALESCE(SUM(qty),0), 3) qty FROM batches WHERE ${loc("location_id")} AND is_placeholder = 0 AND qty > 0 AND expiry_date < '${toLocalDate(clockNow())}'`);
    const supplierReturns = d.get(`SELECT COUNT(*) n, ROUND(COALESCE(SUM(qty),0), 3) qty FROM supplier_returns WHERE ${loc("location_id")} AND ${inRange("at")}`);
    // (1.74) medication reconciliation within 24 hours of admission, and the restricted antimicrobials' approved share
    const medRec = featureOn("med_rec") ? admissions(d, locationId, from, to).figure : null;
    const stewardship = featureOn("stewardship") ? (({ dot, per1000, patientDays, restricted }) => ({ dot, per1000, patientDays, restricted }))(daysOfTherapy(d, locationId, from, to, toLocalDate(clockNow()))) : null;
    return { from, to, days, all, safety, interventions, fridges, controlled, carts, recalls, expiredNow, supplierReturns, medRec, stewardship,
        quality: qualityPack(d, locationId, from, to) };
}
