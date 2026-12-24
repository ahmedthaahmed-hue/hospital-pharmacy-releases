import { z } from "zod";
import { db } from "../../db/index.js";
import { asciiDigits } from "../../lib/fold.js";
import { audit, bad, can, HttpError, notFound, parse, zDate, zDateTime, zId, zOptStr } from "../../lib/http.js";
import { addDays, nowIso, parseLocal, toLocalDate } from "../../lib/time.js";
import { ageYears, patientInLocation } from "../patients/scope.js";
import { clinical, isReplay, jsonList, jsonMap, needs, notFuture, oneOf, range, reader, recordNo, scopeOf, share, today, zDay, zRange, zText } from "./shared.js";
const F = "adr_reports";
export const SERIOUS_REASONS = ["death", "life_threatening", "hospitalization", "prolonged", "anomaly", "disability", "intervention", "other"];
const YES_NO = ["yes", "no", "unknown"];
/** Naranjo et al., Clin Pharmacol Ther 1981;30:239-45: the points of yes and no for each question (not known: 0). */
export const NARANJO_POINTS = [[1, 0], [2, -1], [1, 0], [2, -1], [-1, 2], [-1, 1], [1, 0], [1, 0], [1, 0], [1, 0]];
/** The score of ten answers, or null while one is not answered. */
export function naranjoScore(answers) {
    if (!answers)
        return null;
    let n = 0;
    for (const [i, [yes, no]] of NARANJO_POINTS.entries()) {
        const a = answers[`q${i + 1}`];
        if (a !== "yes" && a !== "no" && a !== "unknown")
            return null;
        n += a === "yes" ? yes : a === "no" ? no : 0;
    }
    return n;
}
export const naranjoCategory = (score) => (score == null ? null : score >= 9 ? "definite" : score >= 5 ? "probable" : score >= 1 ? "possible" : "doubtful");
/** The first letter of each name: "أحمد عبد الله سالم" → "أ. ع. س." ("عبد" and "أبو" go with the name after them). */
export function initialsOf(name) {
    const words = name.replace(/\s*-.*$/, "").split(/\s+/).filter((w) => /^\p{L}/u.test(w));
    const out = [];
    for (let i = 0; i < words.length; i++) {
        out.push(`${[...words[i]][0]}.`);
        if (/^(عبد|أبو|ابو)$/.test(words[i]))
            i++;
    }
    return out.slice(0, 5).join(" ");
}
const zMedicine = z.object({
    suspected: z.boolean(), itemId: zOptStr, name: z.string().trim().min(1, "Write the medicine's name").max(250),
    strength: zText(80), usedFor: zText(200), dose: zText(120), route: zText(80), startedOn: zDay, stoppedOn: zDay, batchNo: zText(60),
});
const optWeight = z.preprocess((v) => (v === "" || v == null ? null : Number(v)), z.number({ message: "Weight must be a number" }).positive("Weight must be more than 0").max(500, "Weight looks wrong").nullable()).optional();
const zReport = z.object({
    initials: zText(40), sex: z.enum(["M", "F"], { message: "Choose male or female" }).nullish().transform((v) => v ?? null), weightKg: optWeight, age: zText(40),
    medicines: z.array(zMedicine).max(60),
    description: z.string().trim().min(3, "Describe the reaction").max(4000),
    startedOn: zDay, stoppedOn: zDay,
    dechallenge: oneOf(YES_NO, "Say whether it stopped after stopping the medicine").nullish(),
    rechallenge: oneOf([...YES_NO, "not_retaken"], "Say whether it came back after retaking the medicine").nullish(),
    outcome: oneOf(["recovered", "not_recovered", "recovering", "sequelae", "fatal"], "Choose the patient's condition").nullish(),
    serious: oneOf(YES_NO, "Say whether the reaction was serious").nullish(),
    seriousReasons: z.array(oneOf(SERIOUS_REASONS, "Choose why it was serious")).max(8).default([]), seriousOther: zText(200),
    reporterKind: oneOf(["patient", "physician", "pharmacist", "nurse", "other"], "Choose who reports").nullish(), reporterOther: zText(80),
    reporterName: zText(120), reporterSpecialty: zText(120), reporterAddress: zText(250), reporterEmail: zText(120), reporterPhone: zText(60),
    reportedOn: zDay, comments: zText(4000), actionTaken: zText(2000), prescriber: zText(120), prescriberToldAt: zDateTime.nullish(),
    naranjo: z.record(z.string().regex(/^q([1-9]|10)$/), oneOf(YES_NO, "Answer yes, no or not known")).nullish(),
});
/** What a report still needs before it is valid: a patient, a reporter, a reaction and a suspected medicine (guideline 4.5). */
export function missingOf(d, r) {
    const out = [];
    if (!r.initials && !r.age && !r.sex && r.weight_kg == null)
        out.push("patient");
    if (!d.get("SELECT 1 FROM adr_medicines WHERE report_id = ? AND suspected = 1", [r.id]))
        out.push("medicine");
    if (!r.description)
        out.push("reaction");
    if (!r.reporter_name)
        out.push("reporter");
    return out;
}
function view(d, r) {
    const name = (id) => (id ? d.get("SELECT display_name n FROM users WHERE id = ?", [id])?.n ?? null : null);
    return {
        id: r.id, no: recordNo(r.id), status: r.status, patientId: r.patient_id, patientName: r.patient_id ? d.get("SELECT name FROM patients WHERE id = ?", [r.patient_id])?.name ?? null : null,
        initials: r.initials, sex: r.sex, weightKg: r.weight_kg, age: r.age, description: r.description, startedOn: r.started_on, stoppedOn: r.stopped_on,
        dechallenge: r.dechallenge, rechallenge: r.rechallenge, outcome: r.outcome, serious: r.serious, seriousReasons: jsonList(r.serious_reasons), seriousOther: r.serious_other,
        reporterKind: r.reporter_kind, reporterOther: r.reporter_other, reporterName: r.reporter_name, reporterSpecialty: r.reporter_specialty, reporterAddress: r.reporter_address,
        reporterEmail: r.reporter_email, reporterPhone: r.reporter_phone, reportedOn: r.reported_on, comments: r.comments, actionTaken: r.action_taken,
        prescriber: r.prescriber, prescriberToldAt: r.prescriber_told_at, prescriberToldBy: name(r.prescriber_told_by),
        naranjo: r.naranjo ? jsonMap(r.naranjo) : null, naranjoScore: r.naranjo_score, naranjoCategory: naranjoCategory(r.naranjo_score),
        sentOn: r.sent_on, sentHow: r.sent_how, sentReference: r.sent_reference, sentBy: name(r.sent_by), closedAt: r.closed_at, closedBy: name(r.closed_by), closedNote: r.closed_note,
        createdBy: name(r.created_by), createdAt: r.created_at, updatedAt: r.updated_at, missing: missingOf(d, r),
        // (ingredient: what an allergy to it is written as)
        medicines: d.all(`SELECT m.id, m.suspected, m.item_id AS "itemId", m.name, i.active_ingredient AS ingredient, m.strength, m.used_for AS "usedFor", m.dose, m.route, m.started_on AS "startedOn", m.stopped_on AS "stoppedOn", m.batch_no AS "batchNo"
      FROM adr_medicines m LEFT JOIN items i ON i.id = m.item_id WHERE m.report_id = ? ORDER BY m.suspected DESC, m.id`, [r.id]).map((m) => ({ ...m, suspected: !!m.suspected })),
    };
}
function reportHere(req) {
    const id = parse(zId, req.params.id);
    const d = db();
    const r = d.get("SELECT * FROM adr_reports WHERE id = ?", [id]);
    if (!r || r.location_id !== req.ctx.locationId)
        throw notFound("Report");
    return { d, r };
}
/** A draft is its writer's, and those who keep the records. */
function mayEdit(req, r) {
    if (r.created_by !== req.ctx.userId && !can(req.ctx, "records"))
        throw new HttpError(403, "This report was written by someone else — someone who keeps the records can change it");
    if (r.status !== "draft")
        throw new HttpError(409, "This report was sent — take it back to a draft to change it", { code: "not_draft" });
}
function check(req, d, b) {
    if (isReplay(req))
        return;
    notFuture(req, b.startedOn, "The day the reaction started");
    notFuture(req, b.stoppedOn, "The day the reaction stopped");
    notFuture(req, b.reportedOn, "The date of reporting");
    if (b.startedOn && b.stoppedOn && b.stoppedOn < b.startedOn)
        throw bad("The reaction stopped before it started — check the dates");
    for (const m of b.medicines) {
        if (m.startedOn && m.stoppedOn && m.stoppedOn < m.startedOn)
            throw bad(`${m.name}: stopped before it started — check the dates`);
        if (m.itemId && !d.get("SELECT 1 FROM items WHERE id = ?", [m.itemId]))
            throw bad("Item not found");
    }
    if (b.serious === "yes" && !b.seriousReasons.length)
        throw bad("Say why the reaction was serious (one reason or more)");
    if (b.seriousReasons.includes("other") && !b.seriousOther)
        throw bad("Write the other reason it was serious");
    if (b.outcome === "fatal" && b.serious !== "yes")
        throw bad("A reaction the patient died of is serious: mark it serious, patient died");
}
const COLS = ["initials", "sex", "weight_kg", "age", "description", "started_on", "stopped_on", "dechallenge", "rechallenge", "outcome", "serious", "serious_reasons", "serious_other",
    "reporter_kind", "reporter_other", "reporter_name", "reporter_specialty", "reporter_address", "reporter_email", "reporter_phone", "reported_on", "comments", "action_taken",
    "prescriber", "prescriber_told_at", "naranjo", "naranjo_score"];
function values(b) {
    const serious = b.serious === "yes";
    return [b.initials, b.sex, b.weightKg ?? null, b.age, b.description, b.startedOn, b.stoppedOn, b.dechallenge ?? null, b.rechallenge ?? null, b.outcome ?? null, b.serious ?? null,
        serious ? JSON.stringify([...new Set(b.seriousReasons)]) : null, serious && b.seriousReasons.includes("other") ? b.seriousOther : null,
        b.reporterKind ?? null, b.reporterKind === "other" ? b.reporterOther : null, b.reporterName, b.reporterSpecialty, b.reporterAddress, b.reporterEmail, b.reporterPhone, b.reportedOn ?? today(),
        b.comments, b.actionTaken, b.prescriber, b.prescriberToldAt ?? null, b.naranjo && Object.keys(b.naranjo).length ? JSON.stringify(b.naranjo) : null, naranjoScore(b.naranjo ?? null)];
}
function saveMedicines(d, id, list) {
    d.run("DELETE FROM adr_medicines WHERE report_id = ?", [id]);
    for (const m of list)
        d.run(`INSERT INTO adr_medicines(report_id, suspected, item_id, name, strength, used_for, dose, route, started_on, stopped_on, batch_no) VALUES (?,?,?,?,?,?,?,?,?,?,?)`, [id, m.suspected ? 1 : 0, m.itemId && d.get("SELECT 1 FROM items WHERE id = ?", [m.itemId]) ? m.itemId : null, m.name, m.strength, m.usedFor, m.dose, m.route, m.startedOn, m.stoppedOn, m.batchNo]);
}
/** The trade name with the generic one after it, as the form asks. */
export function tradeAndGeneric(name, ingredient) {
    const g = ingredient?.trim();
    return g && !name.toLowerCase().includes(g.toLowerCase()) ? `${name} (${g})` : name;
}
/** "500 mg"; none when the catalogue has only a unit, or a dash. */
export const strengthOf = (strength, unit) => (/\d/.test(strength ?? "") ? [strength, unit].filter(Boolean).join(" ") : null);
/** The patient's current medicines and those of the last 30 days, as the form lists them. */
export function medicinesOf(d, patientId, locationId) {
    const day = today(), since = toLocalDate(addDays(parseLocal(day), -30));
    const orders = d.all(`SELECT o.item_id, o.dose, o.route, o.start_date, o.duration_days, o.status, o.updated_at, o.discharge_stopped_at, o.prn_indication,
       COALESCE(NULLIF(TRIM(i.selection_name), ''), i.name) name, i.active_ingredient, i.strength, i.strength_unit, i.default_dose
     FROM medication_orders o JOIN items i ON i.id = o.item_id WHERE o.patient_id = ? ORDER BY o.start_date DESC, o.id DESC`, [patientId]);
    const out = new Map();
    for (const o of orders) {
        let stop = o.status === "stopped" ? String(o.discharge_stopped_at ?? o.updated_at).slice(0, 10) : null;
        if (!stop && o.duration_days) {
            const last = toLocalDate(addDays(parseLocal(o.start_date), Math.max(1, Math.ceil(o.duration_days)) - 1));
            if (last < day)
                stop = last;
        }
        if (o.start_date > day || (stop && stop < since) || (stop && stop < o.start_date))
            continue;
        const was = out.get(o.item_id);
        // the same medicine ordered again: one line, from its first day (an order changed is not a new medicine)
        if (was) {
            if (o.start_date < was.startedOn)
                was.startedOn = o.start_date;
            continue;
        }
        out.set(o.item_id, { itemId: o.item_id, ingredient: o.active_ingredient ?? null, name: tradeAndGeneric(o.name, o.active_ingredient), strength: strengthOf(o.strength, o.strength_unit), usedFor: o.prn_indication ?? null,
            dose: o.dose ?? o.default_dose ?? null, route: o.route ?? null, startedOn: o.start_date, stoppedOn: stop, current: !stop, batchNo: null });
    }
    // given without an order (a manual dispense)
    for (const x of d.all(`SELECT x.item_id, MIN(x.at) first, COALESCE(NULLIF(TRIM(i.selection_name), ''), i.name) name, i.active_ingredient, i.strength, i.strength_unit, i.default_route
     FROM dispenses x JOIN items i ON i.id = x.item_id WHERE x.patient_id = ? AND x.location_id = ? AND x.type <> 'return' AND x.at >= ? GROUP BY x.item_id ORDER BY first DESC`, [patientId, locationId, since]))
        if (!out.has(x.item_id))
            out.set(x.item_id, { itemId: x.item_id, ingredient: x.active_ingredient ?? null, name: tradeAndGeneric(x.name, x.active_ingredient), strength: strengthOf(x.strength, x.strength_unit), usedFor: null,
                dose: null, route: x.default_route ?? null, startedOn: String(x.first).slice(0, 10), stoppedOn: null, current: false, batchNo: null });
    for (const m of out.values()) {
        const b = d.get(`SELECT b.batch_no FROM dispenses x JOIN batches b ON b.id = x.batch_id
      WHERE x.patient_id = ? AND x.item_id = ? AND x.location_id = ? AND x.type <> 'return' AND b.is_placeholder = 0 ORDER BY x.at DESC, x.id DESC LIMIT 1`, [patientId, m.itemId, locationId]);
        m.batchNo = b?.batch_no ?? null; // (temporary stock has no batch number to report)
    }
    return [...out.values()].sort((a, b) => Number(b.current) - Number(a.current) || b.startedOn.localeCompare(a.startedOn));
}
/** Figures of a period at a pharmacy, or everywhere (null): the summary, the accreditation pack and the month-end pack. */
export function adrFigures(d, loc, from, to) {
    const where = `${loc == null ? "1=1" : "r.location_id = ?"} AND r.reported_on >= ? AND r.reported_on <= ?`;
    const P = loc == null ? [from, to] : [loc, from, to];
    const rows = d.all(`SELECT r.* FROM adr_reports r WHERE ${where}`, P);
    const count = (list) => { const m = new Map(); for (const v of list)
        m.set(v ?? "none", (m.get(v ?? "none") ?? 0) + 1); return [...m].map(([key, n]) => ({ key, n })).sort((a, b) => b.n - a.n || a.key.localeCompare(b.key)); };
    const told = rows.filter((r) => r.prescriber_told_at).length;
    return {
        total: rows.length, serious: rows.filter((r) => r.serious === "yes").length, draft: rows.filter((r) => r.status === "draft").length,
        sent: rows.filter((r) => r.sent_on).length, closed: rows.filter((r) => r.status === "closed").length, prescriberTold: told, prescriberToldShare: share(told, rows.length),
        outcomes: count(rows.map((r) => r.outcome)), reasons: count(rows.flatMap((r) => (r.serious === "yes" ? jsonList(r.serious_reasons) : []))),
        causality: count(rows.map((r) => naranjoCategory(r.naranjo_score))), reporters: count(rows.map((r) => r.reporter_kind)),
        medicines: d.all(`SELECT m.name, COUNT(DISTINCT r.id) n, COUNT(DISTINCT CASE WHEN r.serious = 'yes' THEN r.id END) serious FROM adr_medicines m JOIN adr_reports r ON r.id = m.report_id
       WHERE m.suspected = 1 AND ${where} GROUP BY COALESCE(m.item_id, m.name) ORDER BY n DESC, m.name LIMIT 15`, P),
    };
}
export default async function adrRoutes(app) {
    /** The period's reports, and every draft not sent yet whenever it was written. */
    app.get("/adr", async (req) => {
        reader(req, F);
        const q = parse(zRange.extend({ patientId: z.string().trim().max(30).optional() }), req.query);
        const { from, to } = range(q, 90);
        const d = db();
        const rows = d.all(`SELECT * FROM adr_reports WHERE location_id = ? AND ${q.patientId ? "patient_id = ?" : "((reported_on >= ? AND reported_on <= ?) OR status = 'draft')"} ORDER BY reported_on DESC, id DESC LIMIT 1000`, q.patientId ? [req.ctx.locationId, q.patientId] : [req.ctx.locationId, from, to]);
        return { from, to, rows: rows.map((r) => { const v = view(d, r); return { ...v, mine: r.created_by === req.ctx.userId }; }) };
    });
    app.get("/adr/summary", async (req) => {
        reader(req, F);
        const q = parse(zRange, req.query);
        const { from, to } = range(q, 90);
        const loc = scopeOf(req, q.all);
        return { from, to, all: loc == null, ...adrFigures(db(), loc, from, to) };
    });
    /** A new report's fields as this pharmacy's record of the patient has them. */
    app.get("/adr/start", async (req) => {
        clinical(req, F);
        const { patientId } = parse(z.object({ patientId: z.string().trim().min(1, "Choose the patient").max(30).transform(asciiDigits) }), req.query);
        const d = db();
        const p = patientInLocation(d, patientId, req.ctx.locationId);
        const age = ageYears(p.dob);
        return {
            patientId: p.id, patientName: p.name, initials: p.unidentified != null ? null : initialsOf(p.name), sex: p.sex ?? null, weightKg: p.weight_kg ?? null, age: age == null ? null : String(age),
            diagnosis: p.diagnosis ?? null, allergyStatus: p.allergy_status ?? "unknown",
            allergies: d.all("SELECT value FROM patient_allergies WHERE patient_id = ? AND active = 1 ORDER BY id", [p.id]).map((a) => a.value),
            medicines: medicinesOf(d, p.id, req.ctx.locationId),
        };
    });
    app.get("/adr/:id", async (req) => {
        reader(req, F);
        const { d, r } = reportHere(req);
        return { ...view(d, r), mine: r.created_by === req.ctx.userId };
    });
    app.post("/adr", async (req) => {
        clinical(req, F);
        const b = parse(zReport.extend({ patientId: zOptStr.transform((v) => v && asciiDigits(v)) }), req.body);
        const d = db();
        if (b.patientId)
            patientInLocation(d, b.patientId, req.ctx.locationId);
        check(req, d, b);
        const at = nowIso();
        const id = d.tx(() => {
            const n = d.run(`INSERT INTO adr_reports(location_id, patient_id, prescriber_told_by, created_by, created_at, updated_at, ${COLS.join(", ")}) VALUES (?,?,?,?,?,?,${COLS.map(() => "?").join(",")})`, [req.ctx.locationId, b.patientId, b.prescriberToldAt ? req.ctx.userId : null, req.ctx.userId, at, at, ...values(b)]).lastId;
            saveMedicines(d, n, b.medicines);
            return n;
        });
        audit(req, "adr.create", "adr_report", id, { patientId: b.patientId, serious: b.serious ?? null, suspected: b.medicines.filter((m) => m.suspected).map((m) => m.name) });
        return view(d, d.get("SELECT * FROM adr_reports WHERE id = ?", [id]));
    });
    app.put("/adr/:id", async (req) => {
        clinical(req, F);
        const b = parse(zReport, req.body);
        const { d, r } = reportHere(req);
        mayEdit(req, r);
        check(req, d, b);
        d.tx(() => {
            d.run(`UPDATE adr_reports SET ${COLS.map((c) => `${c} = ?`).join(", ")}, prescriber_told_by = ?, updated_at = ? WHERE id = ?`, [...values(b), b.prescriberToldAt ? (b.prescriberToldAt === r.prescriber_told_at ? r.prescriber_told_by : req.ctx.userId) : null, nowIso(), r.id]);
            saveMedicines(d, r.id, b.medicines);
        });
        audit(req, "adr.update", "adr_report", r.id, { serious: b.serious ?? null, outcome: b.outcome ?? null, suspected: b.medicines.filter((m) => m.suspected).map((m) => m.name) });
        return view(d, d.get("SELECT * FROM adr_reports WHERE id = ?", [r.id]));
    });
    /** A draft written by mistake. A report that was sent is never deleted. */
    app.delete("/adr/:id", async (req) => {
        clinical(req, F);
        const { d, r } = reportHere(req);
        mayEdit(req, r);
        if (r.sent_on)
            throw new HttpError(409, "This report was sent once — close it instead of deleting it");
        d.run("DELETE FROM adr_reports WHERE id = ?", [r.id]);
        audit(req, "adr.delete", "adr_report", r.id, { patientId: r.patient_id, description: r.description });
        return { ok: true };
    });
    /** Somebody sent it to the EDA (its web form, by e-mail, by hand): recorded here, not done here. */
    app.post("/adr/:id/sent", async (req) => {
        needs(req, "records", F);
        const b = parse(z.object({ on: zDate, how: oneOf(["online", "email", "hand", "phone"], "Choose how it was sent"), reference: zText(120) }), req.body);
        const { d, r } = reportHere(req);
        if (r.status !== "draft")
            throw new HttpError(409, "This report was sent already");
        notFuture(req, b.on, "The day it was sent");
        const missing = missingOf(d, r);
        if (missing.length && !isReplay(req))
            throw new HttpError(400, "The report is not complete yet: it needs a patient detail, a suspected medicine, the reaction and the reporter's name", { code: "adr_incomplete", missing });
        d.run("UPDATE adr_reports SET status = 'sent', sent_on = ?, sent_how = ?, sent_reference = ?, sent_by = ?, updated_at = ? WHERE id = ?", [b.on, b.how, b.reference, req.ctx.userId, nowIso(), r.id]);
        audit(req, "adr.sent", "adr_report", r.id, b);
        return view(d, d.get("SELECT * FROM adr_reports WHERE id = ?", [r.id]));
    });
    /** When the prescriber was told (GAHAR MMS.16, evidence 5): at any time, sent or not. */
    app.post("/adr/:id/prescriber", async (req) => {
        clinical(req, F);
        const b = parse(z.object({ prescriber: z.string().trim().min(2, "Write the prescriber's name").max(120) }), req.body);
        const { d, r } = reportHere(req);
        d.run("UPDATE adr_reports SET prescriber = ?, prescriber_told_at = ?, prescriber_told_by = ?, updated_at = ? WHERE id = ?", [b.prescriber, nowIso(), req.ctx.userId, nowIso(), r.id]);
        audit(req, "adr.prescriber_told", "adr_report", r.id, b);
        return view(d, d.get("SELECT * FROM adr_reports WHERE id = ?", [r.id]));
    });
    app.post("/adr/:id/close", async (req) => {
        needs(req, "records", F);
        const b = parse(z.object({ note: zText(1000) }), req.body);
        const { d, r } = reportHere(req);
        if (r.status === "closed")
            throw new HttpError(409, "This report is closed already");
        if (r.status === "draft" && !b.note)
            throw bad("Say why it is closed without being sent to the EDA");
        d.run("UPDATE adr_reports SET status = 'closed', closed_at = ?, closed_by = ?, closed_note = ?, updated_at = ? WHERE id = ?", [nowIso(), req.ctx.userId, b.note, nowIso(), r.id]);
        audit(req, "adr.close", "adr_report", r.id, { ...b, sent: !!r.sent_on });
        return view(d, d.get("SELECT * FROM adr_reports WHERE id = ?", [r.id]));
    });
    /** Back to a draft, to correct it and send it again. What was sent before stays in the audit log. */
    app.post("/adr/:id/reopen", async (req) => {
        needs(req, "records", F);
        const { d, r } = reportHere(req);
        if (r.status === "draft")
            throw new HttpError(409, "This report is a draft already");
        d.run("UPDATE adr_reports SET status = 'draft', closed_at = NULL, closed_by = NULL, closed_note = NULL, updated_at = ? WHERE id = ?", [nowIso(), r.id]);
        audit(req, "adr.reopen", "adr_report", r.id, { was: r.status, sentOn: r.sent_on, sentReference: r.sent_reference });
        return view(d, d.get("SELECT * FROM adr_reports WHERE id = ?", [r.id]));
    });
}
