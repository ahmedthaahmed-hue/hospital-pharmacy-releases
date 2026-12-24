import { z } from "zod";
import { db } from "../../db/index.js";
import { asciiDigits } from "../../lib/fold.js";
import { audit, bad, can, HttpError, notFound, parse, zDate, zId, zOptStr } from "../../lib/http.js";
import { nowIso } from "../../lib/time.js";
import { requireFeature } from "../../core/feature-gate.js";
import { assertLocalDepartment, patientInLocation } from "../patients/scope.js";
import { ANONYMOUS_PERM } from "./anonymous.js";
import { clinical, isClinical, isReplay, jsonList, jsonMap, needs, notFuture, oneOf, range, reader, recordNo, scopeOf, share, today, zRange, zText } from "./shared.js";
const F = "med_errors";
export const STAGES = ["prescribing", "transcribing", "preparing", "dispensing", "administration", "monitoring", "storage", "unknown"];
/** What went wrong (after the NCC MERP taxonomy's types), and the problems of a therapy (Cipolle, Strand and Morley's). */
export const ERROR_TYPES = ["omission", "wrong_dose", "wrong_medicine", "wrong_patient", "wrong_time", "wrong_route", "wrong_form", "wrong_rate", "wrong_duration", "wrong_preparation",
    "wrong_label", "expired", "allergy", "interaction", "monitoring", "other"];
export const PROBLEM_TYPES = ["unnecessary", "needs_more", "ineffective", "dose_low", "dose_high", "side_effect", "adherence", "other"];
export const CATEGORIES = ["A", "B", "C", "D", "E", "F", "G", "H", "I"];
export const FACTORS = ["look_alike", "unclear_order", "verbal_order", "handover", "interruption", "workload", "missing_information", "calculation", "unfamiliar", "labelling", "storage", "shortage", "equipment", "system", "other"];
/** Who is told (GAHAR MMS.17, a to e), and the patient or family. */
export const INFORMED = ["prescriber", "ptc", "quality", "leaders", "authority", "patient"];
const REACHED = oneOf(["yes", "no", "unknown"], "Say whether it reached the patient");
const zItems = z.array(z.object({ itemId: zOptStr, name: z.string().trim().min(1, "Write the medicine's name").max(200) })).max(20).default([]);
const zNew = z.object({
    /** The form's own random number (made in the browser when it opens): the same form sent twice is one report. */
    ref: z.string().regex(/^[A-Za-z0-9-]{16,64}$/, "Open the form again"),
    kind: oneOf(["error", "therapy_problem"], "Choose what you are reporting"), reached: REACHED.default("unknown"),
    stage: oneOf(STAGES, "Choose where it happened"), type: z.string({ message: "Choose what went wrong" }),
    occurredOn: zDate, description: z.string().trim().min(3, "Write what happened").max(4000), actionTaken: zText(2000),
    departmentId: z.coerce.number().int().positive().nullish().transform((v) => v ?? null), patientId: zOptStr.transform((v) => v && asciiDigits(v)), items: zItems,
});
const zReview = z.object({
    kind: oneOf(["error", "therapy_problem"], "Choose what it was"), reached: REACHED, stage: oneOf(STAGES, "Choose where it happened"), type: z.string({ message: "Choose what went wrong" }),
    category: oneOf(CATEGORIES, "Choose the category").nullish().transform((v) => v ?? null),
    factors: z.array(oneOf(FACTORS, "Choose from the list")).max(FACTORS.length).default([]),
    analysis: zText(4000), prevention: zText(4000), actionTaken: zText(2000),
    informed: z.partialRecord(oneOf(INFORMED, "Choose from the list"), zDate).default({}),
});
function checkType(kind, type) {
    if (!(kind === "error" ? ERROR_TYPES : PROBLEM_TYPES).includes(type))
        throw bad(kind === "error" ? "Choose what went wrong" : "Choose the problem");
}
/** A and B: did not reach the patient; C to I: it did. */
export function categoryFits(category, reached) {
    return !category || reached === "unknown" || (reached === "no") === (category === "A" || category === "B");
}
const reviewer = (req) => can(req.ctx, "records.setup");
function view(d, r, req) {
    const name = (id) => (id ? d.get("SELECT display_name n FROM users WHERE id = ?", [id])?.n ?? null : null);
    const mine = r.reporter_id != null && r.reporter_id === req.ctx.userId;
    return {
        id: r.id, no: recordNo(r.id), status: r.status, anonymous: !!r.anonymous, reporter: reviewer(req) || mine ? name(r.reporter_id) : null, mine,
        reportedAt: r.reported_at, occurredOn: r.occurred_on, kind: r.kind, reached: r.reached, nearMiss: r.kind === "error" && r.reached === "no", stage: r.stage, type: r.type, category: r.category,
        departmentId: r.department_id, department: r.department_id ? d.get("SELECT name FROM departments WHERE id = ?", [r.department_id])?.name ?? null : null,
        patientId: r.patient_id, patientName: r.patient_id ? d.get("SELECT name FROM patients WHERE id = ?", [r.patient_id])?.name ?? null : null,
        description: r.description, actionTaken: r.action_taken, factors: jsonList(r.factors), analysis: r.analysis, prevention: r.prevention, informed: jsonMap(r.informed),
        analysedBy: name(r.analysed_by), analysedAt: r.analysed_at, closedBy: name(r.closed_by), closedAt: r.closed_at,
        items: d.all(`SELECT item_id AS "itemId", name FROM med_error_items WHERE error_id = ? ORDER BY id`, [r.id]),
    };
}
/** Saves a report; `reporter` null: anonymous (the day only, and no user in the audit line either). */
function save(req, b, reporter) {
    const d = db();
    const had = d.get("SELECT id FROM med_errors WHERE ref = ?", [b.ref]);
    if (had)
        return had.id;
    checkType(b.kind, b.type);
    notFuture(req, b.occurredOn, "The day it happened");
    if (b.departmentId)
        assertLocalDepartment(d, b.departmentId, req.ctx.locationId);
    if (b.patientId)
        patientInLocation(d, b.patientId, req.ctx.locationId);
    const day = `${today()}T00:00:00`, at = reporter == null ? day : nowIso();
    return d.tx(() => {
        const id = d.run(`INSERT INTO med_errors(ref, location_id, anonymous, reporter_id, reported_at, occurred_on, kind, reached, stage, type, department_id, patient_id, description, action_taken, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [b.ref, req.ctx.locationId, reporter == null ? 1 : 0, reporter, at, b.occurredOn, b.kind, b.reached, b.stage, b.type, b.departmentId, b.patientId, b.description, b.actionTaken, at]).lastId;
        for (const it of b.items)
            d.run("INSERT INTO med_error_items(error_id, item_id, name) VALUES (?,?,?)", [id, it.itemId && d.get("SELECT 1 FROM items WHERE id = ?", [it.itemId]) ? it.itemId : null, it.name]);
        const details = { kind: b.kind, reached: b.reached, stage: b.stage, type: b.type };
        if (reporter != null)
            audit(req, "med_error.report", "med_error", id, details);
        // (not audit(): it writes the user, the hour and the phone or the remote person the request came from)
        else
            d.run("INSERT INTO audit_log(at, user_id, location_id, action, entity, entity_id, details) VALUES (?, NULL, ?, 'med_error.report_anonymous', 'med_error', ?, ?)", [day, req.ctx.locationId, String(id), JSON.stringify(details)]);
        return id;
    });
}
function errorHere(req) {
    const id = parse(zId, req.params.id);
    const d = db();
    const r = d.get("SELECT * FROM med_errors WHERE id = ?", [id]);
    if (!r || r.location_id !== req.ctx.locationId || !(reviewer(req) || (r.reporter_id != null && r.reporter_id === req.ctx.userId)))
        throw notFound("Report");
    return { d, r };
}
/** Figures of a period (by the day it happened): the managers' view, the accreditation pack and the month-end pack. */
export function errorFigures(d, loc, from, to) {
    const where = `${loc == null ? "1=1" : "e.location_id = ?"} AND e.occurred_on >= ? AND e.occurred_on <= ?`;
    const P = loc == null ? [from, to] : [loc, from, to];
    const rows = d.all(`SELECT * FROM med_errors e WHERE ${where}`, P);
    const errors = rows.filter((r) => r.kind === "error"), near = errors.filter((r) => r.reached === "no");
    const by = (list) => { const m = new Map(); for (const v of list)
        m.set(v ?? "none", (m.get(v ?? "none") ?? 0) + 1); return [...m].map(([key, n]) => ({ key, n })); };
    const top = (list) => by(list).sort((a, b) => b.n - a.n || a.key.localeCompare(b.key));
    const lines = d.get(`SELECT COUNT(*) n FROM dispenses e WHERE ${loc == null ? "1=1" : "e.location_id = ?"} AND e.type <> 'return' AND e.at >= ? AND e.at < date(?, '+1 day')`, P).n;
    const months = new Map();
    for (let m = from.slice(0, 7); m <= to.slice(0, 7); m = nextMonth(m))
        months.set(m, { month: m, reached: 0, nearMiss: 0, unknown: 0, problems: 0 });
    for (const r of rows) {
        const m = months.get(String(r.occurred_on).slice(0, 7));
        if (m) {
            if (r.kind !== "error")
                m.problems++;
            else if (r.reached === "no")
                m.nearMiss++;
            else if (r.reached === "yes")
                m.reached++;
            else
                m.unknown++;
        }
    }
    return {
        total: rows.length, errors: errors.length, nearMiss: near.length, reachedPatient: errors.filter((r) => r.reached === "yes").length, therapyProblems: rows.length - errors.length,
        // of the errors where it is known: the share caught before the patient
        nearMissShare: share(near.length, errors.filter((r) => r.reached !== "unknown").length), harm: rows.filter((r) => r.category && r.category >= "E").length,
        open: rows.filter((r) => r.status !== "closed").length, closed: rows.filter((r) => r.status === "closed").length, anonymous: rows.filter((r) => r.anonymous).length,
        dispensedLines: lines, per1000: lines ? Math.round((errors.length / lines) * 1000 * 100) / 100 : null,
        stages: top(rows.map((r) => r.stage)), types: top(rows.map((r) => `${r.kind}:${r.type}`)), categories: by(rows.map((r) => r.category)).sort((a, b) => a.key.localeCompare(b.key)),
        factors: top(rows.flatMap((r) => jsonList(r.factors))), informed: top(rows.flatMap((r) => Object.keys(jsonMap(r.informed)))), months: [...months.values()],
        medicines: d.all(`SELECT m.name, COUNT(DISTINCT e.id) n FROM med_error_items m JOIN med_errors e ON e.id = m.error_id WHERE ${where} GROUP BY COALESCE(m.item_id, m.name) ORDER BY n DESC, m.name LIMIT 15`, P),
    };
}
const nextMonth = (m) => (m.endsWith("-12") ? `${Number(m.slice(0, 4)) + 1}-01` : `${m.slice(0, 5)}${String(Number(m.slice(5)) + 1).padStart(2, "0")}`);
export default async function errorRoutes(app) {
    app.post("/errors", async (req) => {
        clinical(req, F);
        const id = save(req, parse(zNew, req.body), req.ctx.userId);
        return { id, no: recordNo(id) };
    });
    // (not in the server's request log: the hour and the PC's address say who was at it)
    app.post("/errors/anonymous", { logLevel: "silent" }, async (req) => {
        if (!can(req.ctx, ANONYMOUS_PERM))
            clinical(req, F);
        else if (!isReplay(req))
            requireFeature(F);
        const id = save(req, parse(zNew, req.body), null);
        return { id, no: recordNo(id) };
    });
    /** The period's reports and every open one: all of them for those who analyse, else the user's own. */
    app.get("/errors", async (req) => {
        reader(req, F);
        const { from, to } = range(parse(zRange, req.query), 90);
        const d = db();
        const rows = !isClinical(req) ? [] : d.all(`SELECT * FROM med_errors WHERE location_id = ? AND ((occurred_on >= ? AND occurred_on <= ?) OR status <> 'closed') ${reviewer(req) ? "" : "AND reporter_id = ?"}
      ORDER BY occurred_on DESC, id DESC LIMIT 1000`, [req.ctx.locationId, from, to, ...(reviewer(req) ? [] : [req.ctx.userId])]);
        return { from, to, reviewer: reviewer(req), rows: rows.map((r) => view(d, r, req)) };
    });
    /** Counts only: no names, no text. */
    app.get("/errors/summary", async (req) => {
        if (!reviewer(req))
            needs(req, "reports", F);
        else
            reader(req, F);
        const q = parse(zRange, req.query);
        const { from, to } = range(q, 180);
        const loc = scopeOf(req, q.all);
        return { from, to, all: loc == null, ...errorFigures(db(), loc, from, to) };
    });
    app.get("/errors/:id", async (req) => {
        reader(req, F);
        const { d, r } = errorHere(req);
        return view(d, r, req);
    });
    app.put("/errors/:id/analysis", async (req) => {
        needs(req, "records.setup", F);
        const b = parse(zReview, req.body);
        const { d, r } = errorHere(req);
        if (r.status === "closed")
            throw new HttpError(409, "This report is closed — open it again to change it", { code: "closed" });
        checkType(b.kind, b.type);
        if (!categoryFits(b.category, b.reached))
            throw bad(b.reached === "no" ? "Categories C to I are for errors that reached the patient — this one did not" : "Categories A and B are for errors that did not reach the patient — this one did");
        for (const day of Object.values(b.informed))
            notFuture(req, day ?? null, "The day someone was told");
        d.run(`UPDATE med_errors SET status = 'analysed', kind = ?, reached = ?, stage = ?, type = ?, category = ?, factors = ?, analysis = ?, prevention = ?, action_taken = ?, informed = ?, analysed_by = ?, analysed_at = ?, updated_at = ? WHERE id = ?`, [b.kind, b.reached, b.stage, b.type, b.category, JSON.stringify([...new Set(b.factors)]), b.analysis, b.prevention, b.actionTaken, JSON.stringify(b.informed), req.ctx.userId, nowIso(), nowIso(), r.id]);
        audit(req, "med_error.analysis", "med_error", r.id, { kind: b.kind, reached: b.reached, stage: b.stage, type: b.type, category: b.category, factors: b.factors, informed: b.informed });
        return view(d, d.get("SELECT * FROM med_errors WHERE id = ?", [r.id]), req);
    });
    app.post("/errors/:id/close", async (req) => {
        needs(req, "records.setup", F);
        const { d, r } = errorHere(req);
        if (r.status === "closed")
            throw new HttpError(409, "This report is closed already");
        if (!isReplay(req)) {
            if (r.kind === "error" && !r.category)
                throw bad("Choose the NCC MERP category before closing");
            if (!r.analysis || !r.prevention)
                throw bad("Write why it happened and what will prevent it before closing");
        }
        d.run("UPDATE med_errors SET status = 'closed', closed_by = ?, closed_at = ?, updated_at = ? WHERE id = ?", [req.ctx.userId, nowIso(), nowIso(), r.id]);
        audit(req, "med_error.close", "med_error", r.id, { category: r.category });
        return view(d, d.get("SELECT * FROM med_errors WHERE id = ?", [r.id]), req);
    });
    app.post("/errors/:id/reopen", async (req) => {
        needs(req, "records.setup", F);
        const { d, r } = errorHere(req);
        if (r.status !== "closed")
            throw new HttpError(409, "This report is not closed");
        d.run("UPDATE med_errors SET status = 'analysed', closed_by = NULL, closed_at = NULL, updated_at = ? WHERE id = ?", [nowIso(), r.id]);
        audit(req, "med_error.reopen", "med_error", r.id);
        return view(d, d.get("SELECT * FROM med_errors WHERE id = ?", [r.id]), req);
    });
}
