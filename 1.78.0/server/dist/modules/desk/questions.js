import { z } from "zod";
import { db } from "../../db/index.js";
import { audit, bad, can, HttpError, notFound, parse, requirePerm, zId, zNumber } from "../../lib/http.js";
import { nowIso, parseLocal, toLocalIso } from "../../lib/time.js";
import { fold, foldLike } from "../../lib/fold.js";
import { assertLocalDepartment, patientInLocation } from "../patients/scope.js";
import { isClinical, isReplay, oneOf, range, recordNo, scopeOf, share, zRange, zText } from "../quality/shared.js";
import { on, userNames } from "./shared.js";
const F = "drug_info";
export const ASKERS = ["doctor", "nurse", "pharmacist", "patient", "other"];
export const CATEGORIES = ["dose", "administration", "iv", "interaction", "side_effect", "pregnancy", "kidney_liver", "children", "alternative", "availability", "identification", "storage", "poisoning", "other"];
/** Needed now, today, or within days. */
export const URGENCIES = ["now", "today", "days"];
/** Reading: those who may write one, and those who see the reports. */
function reader(req) { if (!isClinical(req))
    requirePerm(req, "reports"); on(req, F); }
function writer(req) { if (!isClinical(req))
    throw new HttpError(403, "Medicine questions are answered by those who work with patients and medicines"); on(req, F); }
const zItems = z.array(z.object({ itemId: z.string().trim().max(20).nullish().transform((v) => v || null), name: z.string().trim().min(1, "Choose the medicine").max(300) })).max(20).default([]);
const zAnswer = {
    answer: zText(8000), refs: zText(2000),
    minutes: z.preprocess((v) => (v === "" || v == null ? null : v), zNumber(z.coerce.number({ message: "The time taken is not a number" }).gt(0, "The time taken must be more than 0 minutes").max(10_000, "The time taken is too long")).nullable()),
};
const zQuestion = z.object({
    askedAt: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/, "Choose when it was asked").optional(),
    askerKind: oneOf(ASKERS, "Choose who asked"), askerName: zText(120), contact: zText(120), departmentId: zId.nullish().transform((v) => v ?? null),
    patientId: z.string().trim().max(20).nullish().transform((v) => v || null), items: zItems,
    question: z.string({ message: "Write the question" }).trim().min(1, "Write the question").max(4000),
    category: oneOf(CATEGORIES, "Choose what the question is about"), urgency: oneOf(URGENCIES, "Choose how soon the answer is needed").default("today"),
    ...zAnswer,
});
function view(d, r, req, names = userNames(d)) {
    const here = r.location_id === req.ctx.locationId;
    const patient = here && isClinical(req) && r.patient_id ? d.get("SELECT name FROM patients WHERE id = ?", [r.patient_id])?.name ?? null : null;
    return {
        id: r.id, no: recordNo(r.id), locationId: r.location_id, pharmacy: d.get("SELECT name FROM locations WHERE id = ?", [r.location_id])?.name ?? null, here,
        askedAt: r.asked_at, askerKind: r.asker_kind, askerName: r.asker_name, contact: r.contact, departmentId: r.department_id,
        department: r.department_id ? d.get("SELECT name FROM departments WHERE id = ?", [r.department_id])?.name ?? null : null,
        // (another pharmacy's answer, or one read by someone who only sees reports, is read for the medicine, not for its patient)
        patientId: here && isClinical(req) ? r.patient_id : null, patientName: patient, question: r.question, category: r.category, urgency: r.urgency,
        answer: r.answer, refs: r.refs, minutes: r.minutes, answeredBy: names.get(r.answered_by ?? 0) ?? null, answeredByMe: r.answered_by === req.ctx.userId, answeredAt: r.answered_at,
        checkedBy: names.get(r.checked_by ?? 0) ?? null, checkedAt: r.checked_at, checkNote: r.check_note, createdBy: names.get(r.created_by ?? 0) ?? null, createdAt: r.created_at,
        items: d.all(`SELECT item_id AS "itemId", name FROM drug_question_items WHERE question_id = ? ORDER BY id`, [r.id]),
    };
}
const median = (v) => { if (!v.length)
    return null; const s = [...v].sort((a, b) => a - b), m = s.length >> 1; return Math.round((s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2) * 10) / 10; };
/** The figures of a period, by the day of the question; a pharmacy or every one (null). */
export function questionFigures(d, loc, from, to) {
    const rows = d.all(`SELECT * FROM drug_questions WHERE ${loc == null ? "1=1" : "location_id = ?"} AND asked_at >= ? AND asked_at < date(?, '+1 day')`, loc == null ? [from, to] : [loc, from, to]);
    const by = (col, keys) => keys.map((key) => ({ key, n: rows.filter((r) => r[col] === key).length })).filter((x) => x.n > 0);
    const answered = rows.filter((r) => r.answered_at), checked = answered.filter((r) => r.checked_at).length;
    const items = d.all(`SELECT x.name, COUNT(DISTINCT q.id) AS n FROM drug_question_items x JOIN drug_questions q ON q.id = x.question_id
    WHERE ${loc == null ? "1=1" : "q.location_id = ?"} AND q.asked_at >= ? AND q.asked_at < date(?, '+1 day') GROUP BY COALESCE(x.item_id, x.name) ORDER BY n DESC, x.name LIMIT 10`, loc == null ? [from, to] : [loc, from, to]);
    return {
        total: rows.length, answered: answered.length, open: rows.length - answered.length, checked, checkedShare: share(checked, answered.length), withRefs: answered.filter((r) => String(r.refs ?? "").trim()).length,
        medianMinutes: median(answered.filter((r) => r.minutes != null).map((r) => Number(r.minutes))),
        /** From the question to its answer, in hours. */
        medianHours: median(answered.map((r) => Math.max(0, (parseLocal(r.answered_at).getTime() - parseLocal(r.asked_at).getTime()) / 3_600_000))),
        categories: by("category", CATEGORIES).sort((a, b) => b.n - a.n), askers: by("asker_kind", ASKERS).sort((a, b) => b.n - a.n), urgencies: by("urgency", URGENCIES), items,
    };
}
export default async function routes(app) {
    const here = (req, d) => {
        const id = parse(zId, req.params.id);
        const r = d.get("SELECT * FROM drug_questions WHERE id = ? AND location_id = ?", [id, req.ctx.locationId]);
        if (!r)
            throw notFound("Question");
        return r;
    };
    const check = (req, d, b, was) => {
        if (b.patientId && b.patientId !== was?.patient_id)
            patientInLocation(d, b.patientId, req.ctx.locationId);
        if (b.departmentId && b.departmentId !== was?.department_id)
            assertLocalDepartment(d, b.departmentId, req.ctx.locationId);
        if (b.askedAt && toLocalIso(parseLocal(b.askedAt)) > nowIso() && !isReplay(req))
            throw bad("The time it was asked is in the future");
        // an answer nobody can trace back to its source is not drug information
        if (b.answer && !b.refs)
            throw bad("Write the references the answer rests on");
        if (!b.answer && (b.refs || b.minutes != null))
            throw bad("Write the answer");
    };
    const putItems = (d, id, items) => {
        d.run("DELETE FROM drug_question_items WHERE question_id = ?", [id]);
        for (const it of items)
            d.run("INSERT INTO drug_question_items(question_id, item_id, name) VALUES (?,?,?)", [id, it.itemId && d.get("SELECT 1 FROM items WHERE id = ?", [it.itemId]) ? it.itemId : null, it.name]);
    };
    app.get("/questions", async (req) => {
        reader(req);
        const q = parse(zRange.extend({ q: z.string().trim().max(200).optional(), state: z.enum(["open", "to_check", "answered"]).optional(), category: oneOf(CATEGORIES, "Choose from the list").optional(), itemId: z.string().trim().max(20).optional() }), req.query);
        const d = db(), where = [], params = [];
        // a search looks through every earlier answer; without one, the period's questions and those still open
        const searching = !!q.q || !!q.itemId;
        if (q.all) {
            if (!can(req.ctx, "other_pharmacies"))
                requirePerm(req, "pharmacies.all");
        }
        else {
            where.push("q.location_id = ?");
            params.push(req.ctx.locationId);
        }
        const { from, to } = range(q, 90);
        if (!searching) {
            where.push("((q.asked_at >= ? AND q.asked_at < date(?, '+1 day')) OR q.answered_at IS NULL)");
            params.push(from, to);
        }
        for (const w of (q.q ?? "").split(/\s+/).filter((x) => fold(x)).slice(0, 8)) {
            where.push(`(hps_fold(COALESCE(q.question, '') || ' ' || COALESCE(q.answer, '') || ' ' || COALESCE(q.refs, '') || ' ' || COALESCE(q.asker_name, '')) LIKE ? ESCAPE '\\'
        OR EXISTS (SELECT 1 FROM drug_question_items x LEFT JOIN items i ON i.id = x.item_id WHERE x.question_id = q.id AND hps_fold(x.name || ' ' || COALESCE(i.name, '') || ' ' || COALESCE(i.active_ingredient, '')) LIKE ? ESCAPE '\\'))`);
            params.push(foldLike(w), foldLike(w));
        }
        if (q.itemId) {
            where.push("EXISTS (SELECT 1 FROM drug_question_items x WHERE x.question_id = q.id AND x.item_id = ?)");
            params.push(q.itemId);
        }
        if (q.category) {
            where.push("q.category = ?");
            params.push(q.category);
        }
        if (q.state)
            where.push(q.state === "open" ? "q.answered_at IS NULL" : q.state === "to_check" ? "q.answered_at IS NOT NULL AND q.checked_at IS NULL" : "q.answered_at IS NOT NULL");
        const rows = d.all(`SELECT q.* FROM drug_questions q WHERE ${where.join(" AND ")} ORDER BY q.answered_at IS NOT NULL, CASE WHEN q.answered_at IS NULL THEN CASE q.urgency WHEN 'now' THEN 0 WHEN 'today' THEN 1 ELSE 2 END END, q.asked_at DESC, q.id DESC LIMIT 500`, params);
        const names = userNames(d);
        return { from, to, searching, rows: rows.map((r) => view(d, r, req, names)), openCount: Number(d.get("SELECT COUNT(*) n FROM drug_questions WHERE location_id = ? AND answered_at IS NULL", [req.ctx.locationId]).n) };
    });
    app.get("/questions/figures", async (req) => {
        reader(req);
        const q = parse(zRange, req.query), { from, to } = range(q, 90);
        return { from, to, ...questionFigures(db(), scopeOf(req, q.all), from, to) };
    });
    app.post("/questions", async (req) => {
        writer(req);
        const d = db(), b = parse(zQuestion, req.body), at = nowIso();
        check(req, d, b);
        return d.tx(() => {
            const id = d.run(`INSERT INTO drug_questions(location_id, asked_at, asker_kind, asker_name, contact, department_id, patient_id, question, category, urgency, answer, refs, minutes, answered_by, answered_at, created_by, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [req.ctx.locationId, b.askedAt ? toLocalIso(parseLocal(b.askedAt)) : at, b.askerKind, b.askerName, b.contact, b.departmentId, b.patientId, b.question, b.category, b.urgency, b.answer, b.refs, b.minutes,
                b.answer ? req.ctx.userId : null, b.answer ? at : null, req.ctx.userId, at, at]).lastId;
            putItems(d, id, b.items);
            audit(req, "drug_info.create", "drug_question", id, { category: b.category, answered: !!b.answer });
            return { id };
        });
    });
    app.put("/questions/:id", async (req) => {
        writer(req);
        const d = db(), r = here(req, d), b = parse(zQuestion, req.body), at = nowIso();
        check(req, d, b, r);
        // what somebody else answered stays his: whoever checks (or sets up the records) may correct it
        const same = b.answer === r.answer && b.refs === r.refs && b.minutes === r.minutes, another = r.answered_by != null && r.answered_by !== req.ctx.userId;
        if (another && !can(req.ctx, "records.setup"))
            throw new HttpError(403, "Only the one who answered, or whoever sets up the records, changes an answered question");
        if (r.answered_at && !b.answer)
            throw bad("Write the answer");
        d.tx(() => {
            d.run(`UPDATE drug_questions SET asked_at = ?, asker_kind = ?, asker_name = ?, contact = ?, department_id = ?, patient_id = ?, question = ?, category = ?, urgency = ?, answer = ?, refs = ?, minutes = ?, updated_at = ? WHERE id = ?`, [b.askedAt ? toLocalIso(parseLocal(b.askedAt)) : r.asked_at, b.askerKind, b.askerName, b.contact, b.departmentId, b.patientId, b.question, b.category, b.urgency, b.answer, b.refs, b.minutes, at, r.id]);
            putItems(d, r.id, b.items);
            if (b.answer && !same)
                d.run("UPDATE drug_questions SET answered_by = ?, answered_at = COALESCE(answered_at, ?) WHERE id = ?", [req.ctx.userId, at, r.id]);
            // changed after it was checked: the check was of other words
            if (r.checked_at && (!same || b.question !== r.question))
                d.run("UPDATE drug_questions SET checked_by = NULL, checked_at = NULL, check_note = NULL WHERE id = ?", [r.id]);
            audit(req, b.answer && !r.answered_at ? "drug_info.answer" : "drug_info.update", "drug_question", r.id);
        });
        return { ok: true };
    });
    app.post("/questions/:id/check", async (req) => {
        requirePerm(req, "orders.verify");
        on(req, F);
        const d = db(), r = here(req, d), b = parse(z.object({ note: zText(1000) }), req.body ?? {});
        if (!r.answered_at)
            throw new HttpError(409, "This question has no answer yet");
        if (r.answered_by === req.ctx.userId)
            throw new HttpError(409, "You wrote this answer: another pharmacist checks it");
        if (r.checked_at)
            return { ok: true };
        d.run("UPDATE drug_questions SET checked_by = ?, checked_at = ?, check_note = ?, updated_at = ? WHERE id = ?", [req.ctx.userId, nowIso(), b.note, nowIso(), r.id]);
        audit(req, "drug_info.check", "drug_question", r.id);
        return { ok: true };
    });
    // a question with no answer, written by mistake
    app.delete("/questions/:id", async (req) => {
        writer(req);
        const d = db(), r = here(req, d);
        if (r.answered_at)
            throw new HttpError(409, "An answered question stays in the log");
        if (r.created_by !== req.ctx.userId && !can(req.ctx, "records.setup"))
            throw new HttpError(403, "Only the one who wrote this question, or whoever sets up the records, deletes it");
        d.tx(() => { d.run("DELETE FROM drug_question_items WHERE question_id = ?", [r.id]); d.run("DELETE FROM drug_questions WHERE id = ?", [r.id]); audit(req, "drug_info.delete", "drug_question", r.id); });
        return { ok: true };
    });
}
