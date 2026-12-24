import { z } from "zod";
import { db } from "../../db/index.js";
import { audit, bad, HttpError, notFound, parse, zDate, zDateTime, zId } from "../../lib/http.js";
import { parseNum } from "../../lib/num.js";
import { addDays, addHours, now as clockNow, nowIso, parseLocal, toLocalDate, toLocalIso } from "../../lib/time.js";
import { creatinineToUmol, CREATININE_UNITS } from "../../core/creatinine.js";
import { patientInLocation } from "../patients/scope.js";
import { isReplay, needs, reader, today, zText } from "../quality/shared.js";
import { flagOf } from "./limits.js";
import { monitoringDue, rulesOf } from "./monitoring.js";
const F = "labs";
/** A number typed by a person: "0,5", "٠٫٥" and "½" too; blank is refused, or null where it may be left out. */
export const zTyped = (what) => z.preprocess((v) => (typeof v === "string" ? parseNum(v) : v), z.number({ error: `${what} must be a number` }).finite(`${what} must be a number`).max(1e9, `${what} is too large`));
export const zMaybe = (what) => z.preprocess((v) => (v === undefined || v === null || (typeof v === "string" && !v.trim()) ? null : typeof v === "string" ? parseNum(v) : v), z.number({ error: `${what} must be a number` }).finite(`${what} must be a number`).max(1e9, `${what} is too large`).nullable());
/** Orders stopped this many days ago can still have a level tied to them (the sample was taken before). */
const RECENT_DAYS = 7;
const testRows = (d, where = "1 = 1", p = []) => d.all(`SELECT t.*, u.display_name AS limits_by_name, (SELECT COUNT(*) FROM lab_results r WHERE r.test_id = t.id) AS results
  FROM lab_tests t LEFT JOIN users u ON u.id = t.limits_by WHERE ${where} ORDER BY t.active DESC, t.kind = 'level', t.sort, t.id`, p);
const testView = (t) => ({ id: t.id, code: t.code, name: t.name, nameAr: t.name_ar, unit: t.unit, kind: t.kind, low: t.low, high: t.high, critLow: t.crit_low, critHigh: t.crit_high,
    source: t.source, limitsBy: t.limits_by_name, limitsAt: t.limits_at, active: !!t.active, used: t.results > 0 });
const zTest = z.object({
    name: z.string().trim().min(2, "Write the test's name in English").max(80), nameAr: zText(80), unit: z.string().trim().min(1, "Write the unit the laboratory uses").max(20),
    kind: z.enum(["test", "level"], { message: "Choose a test or a medicine level" }), low: zMaybe("The low limit"), high: zMaybe("The high limit"), critLow: zMaybe("The critical low limit"), critHigh: zMaybe("The critical high limit"),
    source: zText(200), active: z.boolean().default(true),
    /** The unit was changed and the limits were typed again for it. */
    limitsForUnit: z.boolean().optional(),
});
function checkTest(d, b, cur) {
    if (cur?.code === "creatinine") {
        if (!CREATININE_UNITS.includes(b.unit))
            throw bad("The creatinine is in µmol/L or mg/dL: the kidney dose checks read it");
        if (!b.active)
            throw bad("The creatinine stays on the list: the kidney dose checks read it");
        if (b.kind !== "test")
            throw bad("The creatinine is a test, not a medicine level");
    }
    const same = d.get("SELECT id FROM lab_tests WHERE hps_fold(name) = hps_fold(?) AND id <> ?", [b.name, cur?.id ?? 0]);
    if (same)
        throw new HttpError(409, "A test with this name is on the list already");
    const lim = [b.low, b.high, b.critLow, b.critHigh];
    if (lim.some((x) => x != null && x < 0))
        throw bad("A limit cannot be negative");
    if (b.low != null && b.high != null && !(b.low < b.high))
        throw bad("The low limit must be under the high one");
    if (b.critLow != null && b.low != null && b.critLow > b.low)
        throw bad("The critical low limit cannot be above the low limit");
    if (b.critHigh != null && b.high != null && b.critHigh < b.high)
        throw bad("The critical high limit cannot be under the high limit");
    if (b.critLow != null && b.critHigh != null && !(b.critLow < b.critHigh))
        throw bad("The critical low limit must be under the critical high one");
    if (lim.some((x) => x != null) && !b.source)
        throw bad("Write where the limits come from (the laboratory's report, a reference)");
    if (cur && b.unit !== cur.unit && lim.some((x) => x != null) && !b.limitsForUnit && [cur.low, cur.high, cur.crit_low, cur.crit_high].some((x) => x != null))
        throw new HttpError(409, `The limits were typed for ${cur.unit}. Type them again for ${b.unit}, or clear them`, { code: "unit_changed" });
}
const RESULT = `SELECT r.id, r.patient_id, r.test_id, r.value, r.qualifier, r.unit, r.umol, r.taken_at, r.time_known, r.order_id, r.last_dose_at, r.last_dose_from, r.note, r.source, r.entered_at,
    u.display_name AS entered_by, r.void_at, v.display_name AS void_by, r.void_reason, t.code, t.name AS test, t.name_ar, t.unit AS test_unit, t.low, t.high, t.crit_low, t.crit_high,
    COALESCE(NULLIF(TRIM(i.selection_name), ''), i.name) AS order_item, o.dose AS order_dose
  FROM lab_results r JOIN lab_tests t ON t.id = r.test_id LEFT JOIN users u ON u.id = r.entered_by LEFT JOIN users v ON v.id = r.void_by
    LEFT JOIN medication_orders o ON o.id = r.order_id LEFT JOIN items i ON i.id = o.item_id`;
export function resultView(r) {
    const hours = r.last_dose_at ? Math.round(((parseLocal(r.taken_at.slice(0, 19)).getTime() - parseLocal(`${r.last_dose_at.slice(0, 16)}:00`).getTime()) / 3_600_000) * 10) / 10 : null;
    return { id: r.id, testId: r.test_id, test: r.test, testAr: r.name_ar, value: r.value, qualifier: r.qualifier, unit: r.unit, umol: r.umol, takenAt: r.taken_at, timeKnown: !!r.time_known,
        flag: flagOf(r, { code: r.code, unit: r.test_unit, low: r.low, high: r.high, crit_low: r.crit_low, crit_high: r.crit_high }),
        orderId: r.order_id, orderItem: r.order_item, orderDose: r.order_dose, lastDoseAt: r.last_dose_at, lastDoseFrom: r.last_dose_from, hoursSinceDose: hours,
        note: r.note, source: r.source, enteredAt: r.entered_at, enteredBy: r.entered_by, voidAt: r.void_at, voidBy: r.void_by, voidReason: r.void_reason };
}
/** The orders a level may be about, with the doses dispensed for them (the time since the last dose is counted from one). */
function ordersOf(d, patientId) {
    const since = toLocalIso(addDays(clockNow(), -RECENT_DAYS));
    const rows = d.all(`SELECT o.id, o.status, o.order_type AS "orderType", COALESCE(NULLIF(TRIM(i.selection_name), ''), i.name) AS item, o.dose, o.frequency_hours AS "frequencyHours", o.updated_at
    FROM medication_orders o JOIN items i ON i.id = o.item_id WHERE o.patient_id = ? AND (o.status <> 'stopped' OR o.updated_at >= ?) ORDER BY o.status = 'active' DESC, o.display_order, o.id`, [patientId, since]);
    if (!rows.length)
        return [];
    const doses = d.all(`SELECT order_id AS id, slot_at AS at FROM dispensed_slots WHERE order_id IN (${rows.map(() => "?").join(",")}) AND slot_at >= ? ORDER BY slot_at DESC`, [...rows.map((r) => r.id), since.slice(0, 16)]);
    return rows.map(({ updated_at: _u, ...r }) => ({ ...r, doses: doses.filter((x) => x.id === r.id).map((x) => x.at) }));
}
const zResults = z.object({
    takenAt: z.union([zDateTime, zDate], { error: "Enter when the sample was taken" }),
    results: z.array(z.object({
        testId: zId, value: zTyped("The result"), qualifier: z.enum(["<", ">"]).nullish().transform((v) => v ?? null), unit: z.string().trim().max(20).nullish(),
        orderId: zId.nullish(), lastDoseAt: zDateTime.nullish(), note: zText(300),
    })).min(1, "Type at least one result").max(60),
});
export default async function routes(app) {
    // ---- the list of tests
    app.get("/tests", async (req) => { reader(req, F); return testRows(db()).map(testView); });
    const limitsOf = (b) => [b.low, b.high, b.critLow, b.critHigh];
    app.post("/tests", async (req) => {
        needs(req, "safety.rules", F);
        const b = parse(zTest, req.body), d = db();
        checkTest(d, b);
        const any = limitsOf(b).some((x) => x != null), at = nowIso();
        const id = d.run(`INSERT INTO lab_tests(name, name_ar, unit, kind, low, high, crit_low, crit_high, source, limits_by, limits_at, sort, active, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,(SELECT COALESCE(MAX(sort), 0) + 1 FROM lab_tests),?,?)`, [b.name, b.nameAr, b.unit, b.kind, ...limitsOf(b), any ? b.source : null, any ? req.ctx.userId : null, any ? at : null, b.active ? 1 : 0, at]).lastId;
        audit(req, "labs.test_create", "lab_test", id, { name: b.name, unit: b.unit, low: b.low, high: b.high, critLow: b.critLow, critHigh: b.critHigh, source: b.source });
        return testView(testRows(d, "t.id = ?", [id])[0]);
    });
    app.put("/tests/:id", async (req) => {
        needs(req, "safety.rules", F);
        const d = db(), cur = testRows(d, "t.id = ?", [parse(zId, req.params.id)])[0];
        if (!cur)
            throw notFound("Test");
        const b = parse(zTest, req.body);
        checkTest(d, b, cur);
        const was = [cur.low, cur.high, cur.crit_low, cur.crit_high], any = limitsOf(b).some((x) => x != null);
        const changed = limitsOf(b).some((x, i) => x !== was[i]) || b.unit !== cur.unit || (any && b.source !== cur.source);
        d.run("UPDATE lab_tests SET name = ?, name_ar = ?, unit = ?, kind = ?, low = ?, high = ?, crit_low = ?, crit_high = ?, source = ?, active = ? WHERE id = ?", [b.name, b.nameAr, b.unit, b.kind, ...limitsOf(b), any ? b.source : null, b.active ? 1 : 0, cur.id]);
        if (changed)
            d.run("UPDATE lab_tests SET limits_by = ?, limits_at = ? WHERE id = ?", [any ? req.ctx.userId : null, any ? nowIso() : null, cur.id]);
        audit(req, "labs.test_update", "lab_test", cur.id, { name: b.name, unit: b.unit, low: b.low, high: b.high, critLow: b.critLow, critHigh: b.critHigh, source: b.source, active: b.active,
            before: { unit: cur.unit, low: cur.low, high: cur.high, critLow: cur.crit_low, critHigh: cur.crit_high, source: cur.source } });
        return testView(testRows(d, "t.id = ?", [cur.id])[0]);
    });
    // ---- a patient's results
    const patientHere = (req) => patientInLocation(db(), String(req.params.id), req.ctx.locationId);
    const patientLabs = (d, p) => ({
        patient: { id: p.id, name: p.name },
        results: d.all(`${RESULT} WHERE r.patient_id = ? ORDER BY r.taken_at DESC, r.id DESC LIMIT 3000`, [p.id]).map(resultView),
    });
    app.get("/patients/:id", async (req) => {
        reader(req, F);
        const d = db(), p = patientHere(req);
        return { ...patientLabs(d, p), tests: testRows(d).map(testView), orders: ordersOf(d, p.id), due: monitoringDue(d, req.ctx.locationId, clockNow(), p.id) };
    });
    app.post("/patients/:id/results", async (req) => {
        needs(req, "patients", F);
        const b = parse(zResults, req.body), d = db(), p = patientHere(req), replay = isReplay(req);
        const timeKnown = b.takenAt.length > 10, taken = timeKnown ? (b.takenAt.length === 16 ? `${b.takenAt}:00` : b.takenAt) : `${b.takenAt}T00:00:00`;
        if (!replay && (timeKnown ? taken > toLocalIso(addHours(clockNow(), 0.1)) : b.takenAt > today()))
            throw bad("The sample is dated in the future: check the date and time");
        if (!replay && p.dob && taken.slice(0, 10) < p.dob.slice(0, 10))
            throw bad("The sample is dated before the patient was born: check the date");
        const tests = new Map(testRows(d).map((t) => [t.id, t]));
        const seen = new Set();
        const rows = b.results.map((r) => {
            const t = tests.get(r.testId);
            if (!t || (!t.active && !replay))
                throw bad("A test is no longer on the hospital's list: open the form again");
            if (seen.has(`${t.id}|${r.orderId ?? ""}`))
                throw bad(`${t.name} is typed twice`);
            seen.add(`${t.id}|${r.orderId ?? ""}`);
            if (r.value < 0)
                throw bad(`${t.name}: a result cannot be negative`);
            let unit = r.unit || t.unit, umol = null;
            if (t.code === "creatinine") {
                if (!CREATININE_UNITS.includes(unit))
                    throw bad("The creatinine is in µmol/L or mg/dL");
                if (r.qualifier)
                    throw bad("Type the creatinine as a number, without < or >: the kidney dose checks read it");
                umol = creatinineToUmol(r.value, unit);
            }
            else if (!replay)
                unit = t.unit;
            let orderId = null, lastAt = null, from = null;
            if (r.orderId != null) {
                const o = d.get("SELECT id, patient_id FROM medication_orders WHERE id = ?", [r.orderId]);
                if (!o || o.patient_id !== p.id) {
                    if (!replay)
                        throw notFound("Order");
                }
                else
                    orderId = o.id;
            }
            if (r.lastDoseAt) {
                lastAt = r.lastDoseAt.slice(0, 16);
                if (lastAt > taken.slice(0, 16) && !replay)
                    throw bad(`${t.name}: the last dose is after the sample`);
                if (!timeKnown && !replay)
                    throw bad("Enter the time the sample was taken: without it the time since the last dose is not known");
                from = orderId && d.get("SELECT 1 FROM dispensed_slots WHERE order_id = ? AND slot_at = ?", [orderId, lastAt]) ? "dispensed" : "typed";
            }
            const again = d.get(`SELECT 1 FROM lab_results WHERE patient_id = ? AND test_id = ? AND taken_at = ? AND value = ? AND unit = ? AND qualifier IS ? AND void_at IS NULL`, [p.id, t.id, taken, r.value, unit, r.qualifier]);
            if (again && !replay)
                throw new HttpError(409, `${t.name} is already recorded with this result for this sample`, { code: "repeated", testId: t.id });
            return { t, r, unit, umol, orderId, lastAt, from };
        });
        const at = nowIso();
        const ids = d.tx(() => rows.map((x) => d.run(`INSERT INTO lab_results(patient_id, test_id, value, qualifier, unit, umol, taken_at, time_known, order_id, last_dose_at, last_dose_from, note, source, entered_at, entered_by)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'typed',?,?)`, [p.id, x.t.id, x.r.value, x.r.qualifier, x.unit, x.umol, taken, timeKnown ? 1 : 0, x.orderId, x.lastAt, x.from, x.r.note, at, req.ctx.userId]).lastId));
        audit(req, "labs.results", "patient", p.id, { takenAt: taken, n: rows.length, results: rows.map((x) => `${x.t.name} ${x.r.qualifier ?? ""}${x.r.value} ${x.unit}`) });
        const saved = d.all(`${RESULT} WHERE r.id IN (${ids.map(() => "?").join(",")}) ORDER BY r.id`, ids).map(resultView);
        // the creatinine the checks use from now on, when it is not the one just typed (a later one is on record)
        const c = rows.find((x) => x.umol != null), now = patientHere(req);
        const used = c && now.creatinine_umol != null && !(now.creatinine_umol === c.umol && now.creatinine_at?.slice(0, 10) === taken.slice(0, 10)) ? { umol: now.creatinine_umol, at: now.creatinine_at } : null;
        return { saved, creatinineUsed: used };
    });
    app.post("/results/:id/void", async (req) => {
        needs(req, "patients", F);
        const id = parse(zId, req.params.id), d = db();
        const b = parse(z.object({ reason: z.string().trim().min(3, "Write why the result is removed").max(300) }), req.body);
        const r = d.get(`${RESULT} WHERE r.id = ?`, [id]);
        if (!r)
            throw notFound("Result");
        const p = patientInLocation(d, r.patient_id, req.ctx.locationId);
        if (r.void_at)
            throw new HttpError(409, "This result was removed already");
        d.run("UPDATE lab_results SET void_at = ?, void_by = ?, void_reason = ? WHERE id = ?", [nowIso(), req.ctx.userId, b.reason, id]);
        audit(req, "labs.result_void", "patient", p.id, { test: r.test, value: r.value, unit: r.unit, takenAt: r.taken_at, reason: b.reason });
        return patientLabs(d, p);
    });
    // ---- monitoring
    app.get("/monitoring", async (req) => {
        reader(req, F);
        const d = db();
        return { rules: rulesOf(d, true), due: monitoringDue(d, req.ctx.locationId) };
    });
    const zRule = z.object({ kind: z.enum(["item", "ingredient", "class", "group"], { message: "Choose the medicine or the drug group" }), value: z.string().trim().min(1, "Choose the medicine or the drug group").max(120), testId: zId,
        timing: z.enum(["days", "dose"], { message: "Choose when the result is needed" }), n: z.preprocess((v) => (typeof v === "string" ? parseNum(v) : v), z.number({ error: "Type a whole number" }).int("Type a whole number").min(1, "At least 1")),
        source: z.string().trim().min(3, "Write the reason or the reference this comes from").max(300), active: z.boolean().default(true) });
    const checkRule = (d, b, id = 0) => {
        if (b.kind === "item" && !d.get("SELECT 1 FROM items WHERE id = ?", [b.value]))
            throw notFound("Item");
        if (!d.get("SELECT 1 FROM lab_tests WHERE id = ? AND active = 1", [b.testId]))
            throw bad("Choose a test from the hospital's list");
        if (b.timing === "dose" && b.n < 2)
            throw bad("Choose the 2nd dose or a later one: for a result before treatment, ask for one from the last days");
        if (b.n > (b.timing === "dose" ? 100 : 366))
            throw bad(b.timing === "dose" ? "At most the 100th dose" : "At most 366 days");
        if (d.get("SELECT 1 FROM lab_monitor_rules WHERE kind = ? AND value = ? COLLATE NOCASE AND test_id = ? AND timing = ? AND active = 1 AND id <> ?", [b.kind, b.value, b.testId, b.timing, id]) && b.active)
            throw new HttpError(409, "There is already a rule for this medicine and this test: change that one");
    };
    app.post("/monitoring/rules", async (req) => {
        needs(req, "safety.rules", F);
        const b = parse(zRule, req.body), d = db(), at = nowIso();
        checkRule(d, b);
        const id = d.run("INSERT INTO lab_monitor_rules(kind, value, test_id, timing, n, source, active, created_by, created_at, updated_by, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)", [b.kind, b.value, b.testId, b.timing, b.n, b.source, b.active ? 1 : 0, req.ctx.userId, at, req.ctx.userId, at]).lastId;
        const r = rulesOf(d, true).find((x) => x.id === id);
        audit(req, "labs.rule_create", "lab_rule", id, { medicine: r.label, test: r.test, timing: r.timing, n: r.n, source: r.source });
        return r;
    });
    app.put("/monitoring/rules/:id", async (req) => {
        needs(req, "safety.rules", F);
        const b = parse(zRule, req.body), d = db(), id = parse(zId, req.params.id), cur = rulesOf(d, true).find((x) => x.id === id);
        if (!cur)
            throw notFound("Rule");
        checkRule(d, b, id);
        d.run("UPDATE lab_monitor_rules SET kind = ?, value = ?, test_id = ?, timing = ?, n = ?, source = ?, active = ?, updated_by = ?, updated_at = ? WHERE id = ?", [b.kind, b.value, b.testId, b.timing, b.n, b.source, b.active ? 1 : 0, req.ctx.userId, nowIso(), id]);
        const r = rulesOf(d, true).find((x) => x.id === id);
        audit(req, "labs.rule_update", "lab_rule", id, { medicine: r.label, test: r.test, timing: r.timing, n: r.n, source: r.source, active: r.active, before: { medicine: cur.label, test: cur.test, timing: cur.timing, n: cur.n, active: cur.active } });
        return r;
    });
    /** Not needed for this patient until a day, with the reason (it comes back on the list after it). */
    app.post("/monitoring/skip", async (req) => {
        needs(req, "patients", F);
        const b = parse(z.object({ ruleId: zId, orderId: zId, until: zDate, reason: z.string().trim().min(3, "Write why the test is not needed").max(300) }), req.body), d = db();
        const rule = rulesOf(d, true).find((x) => x.id === b.ruleId);
        if (!rule)
            throw notFound("Rule");
        const o = d.get("SELECT id, patient_id FROM medication_orders WHERE id = ?", [b.orderId]);
        if (!o)
            throw notFound("Order");
        const p = patientInLocation(d, o.patient_id, req.ctx.locationId);
        if (!isReplay(req)) {
            if (b.until < today())
                throw bad("The day has passed: choose today or later");
            if (b.until > toLocalDate(addDays(clockNow(), 90)))
                throw bad("At most 90 days: the patient is asked about again after that");
        }
        d.run("INSERT INTO lab_monitor_skips(rule_id, patient_id, order_id, until, reason, at, user_id) VALUES (?,?,?,?,?,?,?)", [rule.id, p.id, o.id, b.until, b.reason, nowIso(), req.ctx.userId]);
        audit(req, "labs.monitor_skip", "patient", p.id, { test: rule.test, until: b.until, reason: b.reason });
        return { ok: true };
    });
}
