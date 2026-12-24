// Patients of the current pharmacy (legacy frmPatientDetail, frmMainInterface patient list, frmRestorePatients).
// Fixes: department chosen from this pharmacy's departments by ID (legacy typed free text, §5 #29);
// restore asks for the department instead of taking the first one alphabetically (§2.3);
// the list is always location-scoped (legacy cboFilterDept path was not, §5 #28).
import { asciiDigits, fold, foldLike } from "../../lib/fold.js";
import { z } from "zod";
import { db } from "../../db/index.js";
import { HttpError, audit, bad, can, parse, requirePerm, zDate, zOptStr } from "../../lib/http.js";
import { now as clockNow, nowIso, toLocalDate } from "../../lib/time.js";
import { PATIENT_SELECT, assertLocalDepartment, findPatient, isChildFromDob, patientInLocation, patientView, } from "./scope.js";
import { unknownPatientRoutes } from "./unknown.js";
import { dischargeRoutes, stoppedAtDischarge } from "./discharge.js";
import { allergyItems } from "../../core/safety.js";
import { creatinineProblem } from "../../core/creatinine.js";
import { creatinineOnRecord, signRecordCreatinine } from "../labs/creatinine.js";
// (1.74) digits typed on an Arabic keyboard are the same ID (lib/fold.ts asciiDigits)
const zPatientId = z.string().trim().min(1, "Patient ID is required").max(30, "Patient ID is too long").transform(asciiDigits);
const zDob = zDate.nullish().transform((v) => v || null)
    .refine((v) => !v || v <= toLocalDate(clockNow()), "Date of birth cannot be in the future");
/** An optional measurement within sensible limits (blank = not recorded). */
function optMeasure(what, min, max) {
    return z.preprocess((v) => (v === "" || v == null ? null : Number(v)), z.number({ message: `${what} must be a number` }).finite(`${what} must be a number`)
        .min(min, `${what} looks wrong (at least ${min})`).max(max, `${what} looks wrong (at most ${max})`).nullable()).optional();
}
const patientFields = {
    name: z.string().trim().min(1, "Patient name is required").max(200),
    departmentId: z.coerce.number().int().positive("Choose the department"),
    coverage: zOptStr,
    status: zOptStr,
    diagnosis: zOptStr,
    dob: zDob,
    notes: zOptStr,
    operationId: z.coerce.number().int().positive().nullish().transform((v) => v ?? null),
    sex: z.enum(["M", "F"], { message: "Choose male or female" }).nullish().transform((v) => v ?? null),
    weightKg: optMeasure("Weight", 0.2, 400),
    heightCm: optMeasure("Height", 20, 260),
    allergyStatus: z.enum(["unknown", "nka", "has"], { message: "Invalid allergy status" }).optional(),
    // (1.67) the latest serum creatinine in µmol/L and the date of the result (kidney dose checks, core/renal.ts)
    // (1.76) most laboratories in Egypt report it in mg/dL: 1.4 is answered with its value in µmol/L
    creatinineUmol: optMeasure("Serum creatinine", 0, 3000).superRefine((v, c) => {
        const p = v != null ? creatinineProblem(v) : null;
        if (p)
            c.addIssue({ code: "custom", message: p });
    }),
    creatinineAt: zDate.nullish().transform((v) => v || null)
        .refine((v) => !v || v <= toLocalDate(clockNow()), "The creatinine result cannot be dated in the future").optional(),
    // (1.74) pregnant / breastfeeding / no (null: not recorded): the pregnancy checks (core/safety.ts)
    pregnancy: z.enum(["pregnant", "breastfeeding", "no"], { message: "Choose pregnant, breastfeeding or no" }).nullish().transform((v) => v ?? null).optional(),
    // (1.74) the bed or room of this stay ("12", "ICU-3"; Arabic-keyboard digits as 0-9)
    bed: z.string().trim().max(20, "The bed / room is too long").nullish().transform((v) => (v ? asciiDigits(v) : null)).optional(),
};
/** (1.74) The pregnancy status to keep: none for a man; a changed status gets the time it was recorded. */
function pregnancyOf(b, sex, cur = {}, now) {
    if (sex === "M")
        return { v: null, at: null };
    if (b.pregnancy === undefined || b.pregnancy === (cur.pregnancy ?? null))
        return { v: cur.pregnancy ?? null, at: cur.pregnancy_at ?? null };
    return { v: b.pregnancy, at: b.pregnancy ? now : null };
}
/** The creatinine to keep: a value with its result date (today when none is given), or neither. */
function creatinine(b, cur = {}) {
    const v = b.creatinineUmol !== undefined ? b.creatinineUmol : cur.creatinine_umol ?? null;
    if (v == null)
        return { v: null, at: null };
    const at = b.creatinineAt !== undefined ? b.creatinineAt : b.creatinineUmol !== undefined && b.creatinineUmol !== (cur.creatinine_umol ?? null) ? null : cur.creatinine_at ?? null;
    return { v, at: at ?? toLocalDate(clockNow()) };
}
const createSchema = z.object({ id: zPatientId, ...patientFields });
const updateSchema = z.object(patientFields).partial();
/**
 * (1.74) A search for a bed: "bed 12", "سرير 12", "room 4", "غرفة ٤" (or "#12") finds the patient in that bed / room
 * (bedsFor); null for any other search (which also matches a bed typed exactly, with the name and the ID).
 */
export function bedTerm(term) {
    const m = /^(?:bed|room|سرير|السرير|غرفة|الغرفة|#)\s*[:.]?\s*(\S.*)$/i.exec(term.trim());
    return m ? m[1].trim() : null;
}
/**
 * (1.75) The beds of the pharmacy's patients that a search means: the bed written that way or, when there is none, those
 * with those words in it ("bed 12" is "ICU 12" or "B-12"), never "1" inside "12". Before, only a bed written just "12".
 */
export function bedsFor(beds, wanted) {
    const words = (s) => fold(s).match(/\p{L}+|\p{N}+/gu) ?? [];
    const exact = beds.filter((b) => fold(b) === fold(wanted));
    const w = words(wanted);
    return exact.length || !w.length ? exact : beds.filter((b) => { const have = words(b); return w.every((x) => have.includes(x)); });
}
/** LIKE pattern for a typed search: % and _ are literal. */
const like = (s) => `%${s.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
const deptSchema = z.object({ departmentId: z.coerce.number().int().positive("Choose the department") });
export default async function routes(app) {
    // unknown emergency patients: register with the department only, identify later (unknown.ts)
    unknownPatientRoutes(app);
    // (1.74) a real discharge: when, where to, the orders it stops (discharge.ts)
    dischargeRoutes(app);
    /** Active patients of this pharmacy. ?departmentId= &q= (name or hospital ID). */
    app.get("/", async (req) => {
        const q = req.query;
        const where = ["p.active = 1", "d.location_id = ?"];
        const params = [req.ctx.locationId];
        if (q.departmentId) {
            where.push("p.department_id = ?");
            params.push(Number(q.departmentId));
        }
        const term = (q.q ?? "").trim();
        const bed = bedTerm(term);
        if (bed) {
            const beds = bedsFor(db().all("SELECT DISTINCT p.bed FROM patients p JOIN departments d ON d.id = p.department_id WHERE p.active = 1 AND p.bed IS NOT NULL AND d.location_id = ?", [req.ctx.locationId]).map((r) => r.bed), bed);
            where.push(`p.bed IN (${beds.map(() => "?").join(",") || "NULL"})`);
            params.push(...beds);
        }
        else if (term) {
            where.push("(hps_fold(p.name) LIKE ? ESCAPE '\\' OR hps_fold(p.id) LIKE ? ESCAPE '\\' OR hps_fold(p.bed) = ?)");
            params.push(foldLike(term), foldLike(term), fold(term));
        }
        const rows = db().all(`${PATIENT_SELECT} WHERE ${where.join(" AND ")} ORDER BY p.name COLLATE NOCASE, p.id`, params);
        const counts = new Map(db().all(`SELECT o.patient_id, COUNT(*) n FROM medication_orders o JOIN patients p ON p.id = o.patient_id
       JOIN departments d ON d.id = p.department_id
       WHERE o.status = 'active' AND p.active = 1 AND d.location_id = ? GROUP BY o.patient_id`, [req.ctx.locationId]).map((r) => [r.patient_id, r.n]));
        return rows.map((r) => ({ ...patientView(r), activeOrders: counts.get(r.id) ?? 0 }));
    });
    /**
     * Inactive patients for "restore". scope=local (default): last department belonged to this pharmacy or to none;
     * scope=all: every inactive patient (a returning patient may have been discharged from another pharmacy) — only for
     * those who may see other pharmacies' patients; others see their own pharmacy only, as with stock.
     */
    app.get("/inactive", async (req) => {
        const q = req.query;
        if (q.scope === "all" && !(can(req.ctx, "other_pharmacies") || can(req.ctx, "pharmacies.all")))
            throw new HttpError(403, "You can only see your own pharmacy's patients");
        const where = ["p.active = 0"];
        const params = [];
        if (q.scope !== "all") {
            where.push("(d.location_id = ? OR d.location_id IS NULL)");
            params.push(req.ctx.locationId);
        }
        const term = (q.q ?? "").trim();
        if (term) {
            where.push("(hps_fold(p.name) LIKE ? ESCAPE '\\' OR hps_fold(p.id) LIKE ? ESCAPE '\\')");
            params.push(foldLike(term), foldLike(term));
        }
        return db().all(`${PATIENT_SELECT} WHERE ${where.join(" AND ")} ORDER BY p.updated_at DESC, p.name LIMIT 500`, params)
            .map(patientView);
    });
    /**
     * Duplicate-ID check while typing a new patient (legacy txtPatientID_AfterUpdate).
     * Returns the minimum the legacy message showed: name, department, pharmacy, active.
     */
    app.get("/check/:id", async (req) => {
        // (1.73) it names a patient of any pharmacy: only for those who add patients (the screens that ask), not for a viewer
        // or a role without patients, who could otherwise look up the whole hospital by ID
        requirePerm(req, "patients");
        const id = parse(zPatientId, req.params.id);
        const p = findPatient(db(), id);
        if (!p)
            return { exists: false };
        return {
            exists: true, active: !!p.active, here: p.location_id === req.ctx.locationId,
            patient: { id: p.id, name: p.name, department: p.department, departmentId: p.department_id, locationId: p.location_id, locationName: p.location_name ?? null },
        };
    });
    app.get("/:id", async (req) => {
        const p = patientInLocation(db(), req.params.id, req.ctx.locationId);
        return patientView(p);
    });
    /** Patient label data (legacy rptPatientLabel). */
    app.get("/:id/label", async (req) => {
        const p = patientInLocation(db(), req.params.id, req.ctx.locationId);
        return {
            patientId: p.id, patientName: p.name, department: p.department, coverage: p.coverage, diagnosis: p.diagnosis,
            dob: p.dob, isChild: isChildFromDob(p.dob), notes: p.notes, location: p.location_name ?? null, bed: p.bed ?? null,
        };
    });
    /** New patient. Duplicate ID → 409 with details.code = exists_inactive | exists_active so the UI can offer reactivate/transfer. */
    app.post("/", async (req) => {
        requirePerm(req, "patients");
        const b = parse(createSchema, req.body);
        const d = db();
        assertLocalDepartment(d, b.departmentId, req.ctx.locationId);
        if (b.operationId != null && !d.get("SELECT 1 FROM operations WHERE id=?", [b.operationId]))
            throw bad("Operation not found");
        const existing = findPatient(d, b.id);
        if (existing) {
            const view = patientView(existing);
            if (!existing.active)
                throw new HttpError(409, "This patient ID belongs to an inactive patient", { code: "exists_inactive", patient: view });
            throw new HttpError(409, `This patient ID belongs to an active patient${existing.location_name ? ` in ${existing.location_name}` : ""}`, { code: "exists_active", patient: view });
        }
        const now = nowIso();
        const scr = creatinine(b);
        d.run(`INSERT INTO patients(id,name,coverage,department_id,status,diagnosis,dob,is_child,notes,operation_id,active,created_at,updated_at,
         sex,weight_kg,weight_at,height_cm,height_at,allergy_status,creatinine_umol,creatinine_at,bed)
       VALUES (?,?,?,?,?,?,?,?,?,?,1,?,?,?,?,?,?,?,?,?,?,?)`, [b.id, b.name, b.coverage, b.departmentId, b.status, b.diagnosis, b.dob, isChildFromDob(b.dob) ? 1 : 0, b.notes, b.operationId, now, now,
            b.sex, b.weightKg ?? null, b.weightKg != null ? now : null, b.heightCm ?? null, b.heightCm != null ? now : null, b.allergyStatus === "has" ? "unknown" : b.allergyStatus ?? "unknown",
            scr.v, scr.at, b.bed ?? null]);
        const preg = pregnancyOf(b, b.sex, {}, now);
        if (preg.v)
            d.run("UPDATE patients SET pregnancy = ?, pregnancy_at = ? WHERE id = ?", [preg.v, preg.at, b.id]);
        signRecordCreatinine(req, d, b.id, now);
        audit(req, "patient.create", "patient", b.id, { departmentId: b.departmentId });
        return patientView(findPatient(d, b.id));
    });
    /** Edit. Department changes stay within this pharmacy (use /transfer to receive a patient from another one). */
    app.put("/:id", async (req) => {
        requirePerm(req, "patients");
        const id = req.params.id;
        const d = db();
        const p = patientInLocation(d, id, req.ctx.locationId);
        const b = parse(updateSchema, req.body);
        if (b.departmentId != null)
            assertLocalDepartment(d, b.departmentId, req.ctx.locationId);
        if (b.operationId != null && !d.get("SELECT 1 FROM operations WHERE id=?", [b.operationId]))
            throw bad("Operation not found");
        const next = {
            name: b.name ?? p.name, coverage: b.coverage !== undefined ? b.coverage : p.coverage,
            department_id: b.departmentId ?? p.department_id, status: b.status !== undefined ? b.status : p.status,
            diagnosis: b.diagnosis !== undefined ? b.diagnosis : p.diagnosis, dob: b.dob !== undefined ? b.dob : p.dob,
            notes: b.notes !== undefined ? b.notes : p.notes, operation_id: b.operationId !== undefined ? b.operationId : p.operation_id,
            sex: b.sex !== undefined ? b.sex : p.sex ?? null,
            bed: b.bed !== undefined ? b.bed : p.bed ?? null,
        };
        const now = nowIso();
        // a weight or height keeps the time it was measured (entered): a changed value gets a new time
        const wt = b.weightKg !== undefined && b.weightKg !== (p.weight_kg ?? null) ? { v: b.weightKg, at: b.weightKg == null ? null : now } : { v: p.weight_kg ?? null, at: p.weight_at ?? null };
        const ht = b.heightCm !== undefined && b.heightCm !== (p.height_cm ?? null) ? { v: b.heightCm, at: b.heightCm == null ? null : now } : { v: p.height_cm ?? null, at: p.height_at ?? null };
        // "has allergies" follows the recorded allergies (allergiesChanged); here only unknown / no known allergies are chosen
        const hasActive = !!d.get("SELECT 1 FROM patient_allergies WHERE patient_id = ? AND active = 1", [id]);
        if (b.allergyStatus === "nka" && hasActive)
            throw bad("This patient has allergies recorded — remove them first to mark No known allergies");
        const allergy = b.allergyStatus && b.allergyStatus !== "has" && !hasActive ? b.allergyStatus : p.allergy_status ?? "unknown";
        // (1.78) one creatinine: it is the latest lab result too (labs/creatinine.ts)
        const scr = creatinineOnRecord(req, d, p, creatinine(b, p));
        d.run(`UPDATE patients SET name=?, coverage=?, department_id=?, status=?, diagnosis=?, dob=?, is_child=?, notes=?, operation_id=?, updated_at=?,
         sex=?, weight_kg=?, weight_at=?, height_cm=?, height_at=?, allergy_status=?, creatinine_umol=?, creatinine_at=?, bed=? WHERE id=?`, [next.name, next.coverage, next.department_id, next.status, next.diagnosis, next.dob, isChildFromDob(next.dob) ? 1 : 0,
            next.notes, next.operation_id, now, next.sex, wt.v, wt.at, ht.v, ht.at, allergy, scr.v, scr.at, next.bed, id]);
        const preg = pregnancyOf(b, next.sex, p, now);
        if (preg.v !== (p.pregnancy ?? null) || preg.at !== (p.pregnancy_at ?? null))
            d.run("UPDATE patients SET pregnancy = ?, pregnancy_at = ? WHERE id = ?", [preg.v, preg.at, id]);
        signRecordCreatinine(req, d, id, now);
        // (1.67) what each changed field was before, so the audit log can say what changed
        const cols = { name: "name", coverage: "coverage", departmentId: "department_id", status: "status", diagnosis: "diagnosis", dob: "dob",
            notes: "notes", operationId: "operation_id", sex: "sex", weightKg: "weight_kg", heightCm: "height_cm", allergyStatus: "allergy_status", pregnancy: "pregnancy", bed: "bed" };
        const before = Object.fromEntries(Object.entries(cols).filter(([k, col]) => b[k] !== undefined && (b[k] ?? null) !== (p[col] ?? null)).map(([k, col]) => [k, p[col] ?? null]));
        audit(req, "patient.update", "patient", id, Object.keys(before).length ? { ...b, before } : b);
        return patientView(findPatient(d, id));
    });
    /** Soft delete (legacy cmdDelete: Activity = False). */
    app.post("/:id/deactivate", async (req) => {
        requirePerm(req, "patients");
        const id = req.params.id;
        const p = patientInLocation(db(), id, req.ctx.locationId);
        if (!p.active)
            return patientView(p);
        db().run("UPDATE patients SET active=0, updated_at=? WHERE id=?", [nowIso(), id]);
        audit(req, "patient.deactivate", "patient", id);
        return patientView(findPatient(db(), id));
    });
    /** Reactivate an inactive patient (from any pharmacy) into a department of this pharmacy chosen explicitly. */
    app.post("/:id/reactivate", async (req) => {
        requirePerm(req, "patients");
        const id = req.params.id;
        const { departmentId } = parse(deptSchema, req.body);
        const d = db();
        const p = findPatient(d, id);
        if (!p)
            throw new HttpError(404, "Patient not found");
        if (p.active)
            throw new HttpError(409, "Patient is already active");
        assertLocalDepartment(d, departmentId, req.ctx.locationId);
        d.run("UPDATE patients SET active=1, department_id=?, is_child=?, updated_at=? WHERE id=?", [departmentId, isChildFromDob(p.dob) ? 1 : 0, nowIso(), id]);
        audit(req, "patient.reactivate", "patient", id, { fromDepartmentId: p.department_id, departmentId });
        // (1.74) the orders the last discharge stopped stay stopped: listed so the pharmacist restarts the ones still needed
        const review = stoppedAtDischarge(d, id);
        return { ...patientView(findPatient(d, id)), ...(review.length ? { stoppedAtDischarge: review } : {}) };
    });
    /** Receive an active patient from another department/pharmacy into a department of this pharmacy. */
    app.post("/:id/transfer", async (req) => {
        requirePerm(req, "patients");
        const id = req.params.id;
        const { departmentId } = parse(deptSchema, req.body);
        const d = db();
        const p = findPatient(d, id);
        if (!p)
            throw new HttpError(404, "Patient not found");
        if (!p.active)
            throw new HttpError(409, "Patient is inactive — use Restore");
        assertLocalDepartment(d, departmentId, req.ctx.locationId);
        d.run("UPDATE patients SET department_id=?, is_child=?, updated_at=? WHERE id=?", [departmentId, isChildFromDob(p.dob) ? 1 : 0, nowIso(), id]);
        audit(req, "patient.transfer", "patient", id, { fromDepartmentId: p.department_id, fromLocationId: p.location_id, departmentId });
        return patientView(findPatient(d, id));
    });
    // ---- allergies (core/safety.ts checks every order and dispense against them)
    const zAllergy = z.object({
        kind: z.enum(["ingredient", "class", "other"], { message: "Choose what the patient is allergic to" }),
        value: z.string().trim().min(2, "Enter the medicine, ingredient or class").max(120),
        reaction: zOptStr,
        severity: z.enum(["mild", "moderate", "severe"], { message: "Choose the severity" }).default("moderate"),
    });
    // (1.74) with each allergy: how many catalogue medicines it matches (none: it stops no order — an English name, a class
    // the catalogue does not use, a misspelling were taken without a word) and the patient's running orders it matches
    const allergyList = (id) => {
        const rows = db().all(`SELECT a.id, a.kind, a.value, a.reaction, a.severity, a.created_at AS "createdAt", u.display_name AS "createdBy"
       FROM patient_allergies a LEFT JOIN users u ON u.id = a.created_by WHERE a.patient_id = ? AND a.active = 1 ORDER BY a.id`, [id]);
        if (!rows.length)
            return rows;
        const running = db().all(`SELECT o.item_id, o.sec_item_id, COALESCE(NULLIF(TRIM(i.selection_name), ''), i.name) name FROM medication_orders o JOIN items i ON i.id = o.item_id
       WHERE o.patient_id = ? AND o.status = 'active'`, [id]);
        const find = allergyItems(db());
        return rows.map((a) => {
            const { stops, warns } = find(a);
            return { ...a, matches: stops.size + warns.size,
                onOrders: [...new Set(running.filter((o) => stops.has(o.item_id) || (!!o.sec_item_id && stops.has(o.sec_item_id))).map((o) => o.name))] };
        });
    };
    /** Keeps the patient's allergy status in step: "has" with any allergy recorded, back to unknown when the last is removed. */
    const syncStatus = (id) => {
        const has = !!db().get("SELECT 1 FROM patient_allergies WHERE patient_id = ? AND active = 1", [id]);
        db().run("UPDATE patients SET allergy_status = CASE WHEN ? THEN 'has' WHEN allergy_status = 'has' THEN 'unknown' ELSE allergy_status END, updated_at = ? WHERE id = ?", [has ? 1 : 0, nowIso(), id]);
    };
    app.get("/:id/allergies", async (req) => {
        const p = patientInLocation(db(), req.params.id, req.ctx.locationId);
        return allergyList(p.id);
    });
    app.post("/:id/allergies", async (req) => {
        requirePerm(req, "patients");
        const p = patientInLocation(db(), req.params.id, req.ctx.locationId);
        const b = parse(zAllergy, req.body);
        const id = db().tx(() => {
            if (db().get("SELECT 1 FROM patient_allergies WHERE patient_id = ? AND active = 1 AND kind = ? AND value = ? COLLATE NOCASE", [p.id, b.kind, b.value]))
                throw new HttpError(409, "This allergy is already recorded");
            const r = db().run("INSERT INTO patient_allergies(patient_id, kind, value, reaction, severity, active, created_by, created_at, updated_at) VALUES (?,?,?,?,?,1,?,?,?)", [p.id, b.kind, b.value, b.reaction, b.severity, req.ctx.userId, nowIso(), nowIso()]);
            syncStatus(p.id);
            return r.lastId;
        });
        audit(req, "patient.allergy.add", "patient", p.id, { allergyId: id, ...b });
        return allergyList(p.id);
    });
    app.delete("/:id/allergies/:allergyId", async (req) => {
        requirePerm(req, "patients");
        const p = patientInLocation(db(), req.params.id, req.ctx.locationId);
        const allergyId = Number(req.params.allergyId);
        const a = db().get("SELECT * FROM patient_allergies WHERE id = ? AND patient_id = ? AND active = 1", [allergyId, p.id]);
        if (!a)
            throw new HttpError(404, "Allergy not found");
        db().tx(() => {
            db().run("UPDATE patient_allergies SET active = 0, updated_at = ? WHERE id = ?", [nowIso(), allergyId]);
            syncStatus(p.id);
        });
        audit(req, "patient.allergy.remove", "patient", p.id, { allergyId, kind: a.kind, value: a.value });
        return allergyList(p.id);
    });
}
