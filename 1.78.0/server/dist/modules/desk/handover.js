import { z } from "zod";
import { db } from "../../db/index.js";
import { audit, HttpError, notFound, parse, zId } from "../../lib/http.js";
import { addHours, now as clockNow, nowIso, parseLocal, toLocalDate, toLocalIso } from "../../lib/time.js";
import { featureOn } from "../../core/feature-gate.js";
import { assertLocalDepartment, patientInLocation } from "../patients/scope.js";
import { fridgeProblems, lateAndMissed, stockProblems, toVerify } from "../today/routes.js";
import { openOwed } from "../stock/owed.js";
import { approvalQueue } from "../stewardship/routes.js";
import { inspectionsToday } from "../quality/inspections.js";
import { isReplay, range, recordNo, zRange, zText } from "../quality/shared.js";
import { overdueTasks } from "./tasks.js";
import { desk, userNames } from "./shared.js";
const F = "handover";
/** A controlled medicine in stock is due for a count when its last one is older than this. */
export const CD_COUNT_HOURS = 24;
export const FIGURES = ["verify", "missed", "owed", "out", "below", "controlled", "fridges", "recalls", "approvals", "inspections", "tasks", "questions"];
const NAMES = 6;
/** Controlled medicines with stock here that nobody counted in the last CD_COUNT_HOURS. */
export function controlledDue(d, loc, now) {
    return d.all(`SELECT i.id, COALESCE(NULLIF(i.selection_name, ''), i.name) AS name, (SELECT MAX(at) FROM cd_checks c WHERE c.item_id = i.id AND c.location_id = ?) AS "lastAt"
     FROM items i WHERE i.controlled IS NOT NULL AND EXISTS (SELECT 1 FROM batches b WHERE b.item_id = i.id AND b.location_id = ? AND b.is_placeholder = 0 AND b.qty > 0) ORDER BY i.name`, [loc, loc])
        .filter((r) => !r.lastAt || r.lastAt < toLocalIso(addHours(now, -CD_COUNT_HOURS)));
}
/** What the system knows at this moment; only what has something to say, in a fixed order. */
export function systemFigures(d, loc, now = clockNow()) {
    const day = toLocalDate(now), out = [];
    const put = (key, names, n = names.length) => { if (n > 0)
        out.push({ key, n, names: [...new Set(names)].slice(0, NAMES) }); };
    put("verify", [], toVerify(d, loc, 0, now).rows.length);
    put("missed", [], lateAndMissed(d, loc, now).doses.length);
    const owed = [...new Set(openOwed(d, loc).map((o) => o.itemName))];
    put("owed", owed);
    const stock = stockProblems(d, loc, day);
    put("out", stock.filter((s) => s.status === "out").map((s) => s.itemName));
    put("below", stock.filter((s) => s.status === "below").map((s) => s.itemName));
    if (featureOn("controlled"))
        put("controlled", controlledDue(d, loc, now).map((c) => c.name));
    put("fridges", fridgeProblems(d, loc, now).map((f) => f.name));
    put("recalls", d.all(`SELECT DISTINCT COALESCE(NULLIF(i.selection_name, ''), i.name) AS name FROM batch_holds h JOIN items i ON i.id = h.item_id
     WHERE h.active = 1 AND h.kind = 'recall' AND (h.location_id IS NULL OR h.location_id = ?) ORDER BY name`, [loc]).map((r) => r.name));
    if (featureOn("stewardship")) {
        const q = approvalQueue(loc).filter((r) => r.state === "pending");
        put("approvals", q.map((r) => String(r.itemName)), q.length);
    }
    const ins = inspectionsToday(d, loc, day);
    if (ins)
        put("inspections", ins.areas.map((a) => a.name), ins.areas.length + ins.actions.length);
    if (featureOn("tasks"))
        put("tasks", overdueTasks(d, loc, now).map((t) => t.title));
    if (featureOn("drug_info"))
        put("questions", [], Number(d.get("SELECT COUNT(*) n FROM drug_questions WHERE location_id = ? AND answered_at IS NULL", [loc]).n));
    return out;
}
const zFigures = z.array(z.object({ key: z.enum(FIGURES), n: z.coerce.number().int().min(0).max(100_000), names: z.array(z.string().trim().max(300)).max(NAMES) })).max(FIGURES.length);
const readFigures = (s) => { try {
    const p = zFigures.safeParse(JSON.parse(s));
    return p.success ? p.data : [];
}
catch {
    return [];
} };
const zNote = z.object({
    text: z.string({ message: "Write the note" }).trim().min(1, "Write the note").max(2000), urgent: z.boolean().default(false),
    patientId: z.string().trim().max(20).nullish().transform((v) => v || null), itemId: z.string().trim().max(20).nullish().transform((v) => v || null), departmentId: zId.nullish().transform((v) => v ?? null),
});
const NOTE = `SELECT n.id, n.handover_id AS "handoverId", n.text, n.urgent, n.patient_id AS "patientId", p.name AS "patientName", n.item_id AS "itemId", COALESCE(NULLIF(i.selection_name, ''), i.name) AS "itemName",
    n.department_id AS "departmentId", dep.name AS department, n.created_by AS "createdById", n.created_at AS "createdAt", n.done_at AS "doneAt", n.done_by AS "doneById", n.done_note AS "doneNote"
  FROM shift_notes n LEFT JOIN patients p ON p.id = n.patient_id LEFT JOIN items i ON i.id = n.item_id LEFT JOIN departments dep ON dep.id = n.department_id`;
function notes(d, where, params, me) {
    const names = userNames(d);
    return d.all(`${NOTE} WHERE ${where} ORDER BY n.urgent DESC, n.created_at, n.id`, params).map(({ createdById, doneById, ...n }) => ({ ...n, urgent: !!n.urgent,
        createdBy: names.get(createdById) ?? null, doneBy: names.get(doneById) ?? null, mine: createdById === me, fresh: n.handoverId == null }));
}
/** The notes a handover passed on: written by then, and not done before it. */
const passedOn = (d, h, me) => notes(d, "n.location_id = ? AND n.handover_id IS NOT NULL AND n.created_at <= ? AND (n.done_at IS NULL OR n.done_at >= ?)", [h.location_id, h.at, h.at], me);
const lastOne = (d, loc) => d.get("SELECT * FROM shift_handovers WHERE location_id = ? ORDER BY at DESC, id DESC LIMIT 1", [loc]);
function view(d, h, me) {
    const names = userNames(d);
    return { id: h.id, no: recordNo(h.id), at: h.at, from: names.get(h.from_user_id ?? 0) ?? null, mine: h.from_user_id === me, receivedAt: h.received_at, receivedBy: names.get(h.received_by ?? 0) ?? null, figures: readFigures(h.figures) };
}
/** Today's worklist. Null: the feature is off. */
export function handoverToday(d, loc, me) {
    if (!featureOn(F))
        return null;
    const last = lastOne(d, loc);
    return { last: last ? view(d, last, me) : null, notes: notes(d, "n.location_id = ? AND n.done_at IS NULL", [loc], me) };
}
export default async function routes(app) {
    app.get("/handover", async (req) => {
        desk(req, F);
        const d = db(), loc = req.ctx.locationId, now = clockNow();
        const last = lastOne(d, loc);
        // what was done since the last handover stays in sight, so that whoever hands over sees the shift's work
        const since = last?.at ?? toLocalIso(addHours(now, -24));
        return { now: nowIso(), figures: systemFigures(d, loc, now), last: last ? view(d, last, req.ctx.userId) : null,
            notes: notes(d, "n.location_id = ? AND n.done_at IS NULL", [loc], req.ctx.userId), done: notes(d, "n.location_id = ? AND n.done_at >= ?", [loc, since], req.ctx.userId) };
    });
    const checked = (req, d) => {
        const b = parse(zNote, req.body);
        if (b.patientId)
            patientInLocation(d, b.patientId, req.ctx.locationId);
        if (b.departmentId)
            assertLocalDepartment(d, b.departmentId, req.ctx.locationId);
        if (b.itemId && !d.get("SELECT 1 FROM items WHERE id = ?", [b.itemId]))
            throw notFound("Item");
        return b;
    };
    const noteHere = (req, d) => {
        const id = parse(zId, req.params.id);
        const n = d.get("SELECT * FROM shift_notes WHERE id = ? AND location_id = ?", [id, req.ctx.locationId]);
        if (!n)
            throw notFound("Note");
        return n;
    };
    /** Whoever took over read it as it was: only its writer changes it, and only until it is handed over. */
    const mayChange = (req, n) => {
        if (n.created_by !== req.ctx.userId)
            throw new HttpError(403, "Only the one who wrote a note changes it");
        if (n.done_at)
            throw new HttpError(409, "This note is done");
        if (n.handover_id != null && !isReplay(req))
            throw new HttpError(409, "This note was handed over: mark it as done, and write a new one");
    };
    const short = (t) => (t.length > 80 ? `${t.slice(0, 79)}…` : t);
    app.post("/handover/notes", async (req) => {
        desk(req, F);
        const d = db(), b = checked(req, d), at = nowIso();
        const id = d.run("INSERT INTO shift_notes(location_id, text, urgent, patient_id, item_id, department_id, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)", [req.ctx.locationId, b.text, b.urgent ? 1 : 0, b.patientId, b.itemId, b.departmentId, req.ctx.userId, at, at]).lastId;
        // (the text stays out of the audit log: it may name a patient, and it is kept in the note itself)
        audit(req, "handover.note", "shift_note", id, { urgent: b.urgent, about: b.patientId ? "patient" : b.itemId ? "item" : b.departmentId ? "department" : null });
        return { id };
    });
    app.put("/handover/notes/:id", async (req) => {
        desk(req, F);
        const d = db(), n = noteHere(req, d);
        mayChange(req, n);
        const b = checked(req, d);
        d.run("UPDATE shift_notes SET text = ?, urgent = ?, patient_id = ?, item_id = ?, department_id = ?, updated_at = ? WHERE id = ?", [b.text, b.urgent ? 1 : 0, b.patientId, b.itemId, b.departmentId, nowIso(), n.id]);
        audit(req, "handover.note_change", "shift_note", n.id);
        return { ok: true };
    });
    app.delete("/handover/notes/:id", async (req) => {
        desk(req, F);
        const d = db(), n = noteHere(req, d);
        mayChange(req, n);
        d.run("DELETE FROM shift_notes WHERE id = ?", [n.id]);
        audit(req, "handover.note_delete", "shift_note", n.id);
        return { ok: true };
    });
    app.post("/handover/notes/:id/done", async (req) => {
        desk(req, F);
        const d = db(), n = noteHere(req, d), b = parse(z.object({ note: zText(500) }), req.body ?? {});
        if (n.done_at)
            return { ok: true }; // two people on two PCs, or pressed twice: done once
        d.run("UPDATE shift_notes SET done_at = ?, done_by = ?, done_note = ?, updated_at = ? WHERE id = ?", [nowIso(), req.ctx.userId, b.note, nowIso(), n.id]);
        audit(req, "handover.note_done", "shift_note", n.id);
        return { ok: true };
    });
    app.post("/handover/notes/:id/reopen", async (req) => {
        desk(req, F);
        const d = db(), n = noteHere(req, d);
        if (!n.done_at)
            return { ok: true };
        d.run("UPDATE shift_notes SET done_at = NULL, done_by = NULL, done_note = NULL, updated_at = ? WHERE id = ?", [nowIso(), n.id]);
        audit(req, "handover.note_reopen", "shift_note", n.id);
        return { ok: true };
    });
    app.post("/handover", async (req) => {
        desk(req, F);
        const d = db(), loc = req.ctx.locationId, b = parse(z.object({ figures: zFigures.optional() }), req.body ?? {});
        const at = nowIso();
        const figures = isReplay(req) ? b.figures ?? [] : systemFigures(d, loc);
        return d.tx(() => {
            const id = d.run("INSERT INTO shift_handovers(location_id, at, from_user_id, figures) VALUES (?,?,?,?)", [loc, at, req.ctx.userId, JSON.stringify(figures)]).lastId;
            d.run("UPDATE shift_notes SET handover_id = ? WHERE location_id = ? AND handover_id IS NULL AND created_at <= ?", [id, loc, at]);
            const open = Number(d.get("SELECT COUNT(*) n FROM shift_notes WHERE location_id = ? AND done_at IS NULL", [loc]).n);
            audit(req, "handover.give", "handover", id, { notes: open });
            return { id, notes: open };
        });
    });
    app.post("/handover/:id/receive", async (req) => {
        desk(req, F);
        const d = db(), id = parse(zId, req.params.id);
        const h = d.get("SELECT * FROM shift_handovers WHERE id = ? AND location_id = ?", [id, req.ctx.locationId]);
        if (!h)
            throw notFound("Handover");
        if (h.from_user_id === req.ctx.userId)
            throw new HttpError(409, "You wrote this handover: the pharmacist who takes over marks it as received");
        if (h.received_at) {
            if (h.received_by === req.ctx.userId || isReplay(req))
                return { ok: true };
            throw new HttpError(409, "Someone else has already marked this handover as received");
        }
        d.run("UPDATE shift_handovers SET received_at = ?, received_by = ? WHERE id = ?", [nowIso(), req.ctx.userId, id]);
        audit(req, "handover.receive", "handover", id);
        return { ok: true };
    });
    app.get("/handover/history", async (req) => {
        desk(req, F);
        const { from, to } = range(parse(zRange, req.query), 30);
        const d = db();
        const rows = d.all("SELECT * FROM shift_handovers WHERE location_id = ? AND at >= ? AND at < date(?, '+1 day') ORDER BY at DESC, id DESC LIMIT 1000", [req.ctx.locationId, from, to]);
        return { from, to, rows: rows.map((h) => ({ ...view(d, h, req.ctx.userId), waitedMinutes: h.received_at ? Math.max(0, Math.round((parseLocal(h.received_at).getTime() - parseLocal(h.at).getTime()) / 60_000)) : null,
                notes: Number(d.get("SELECT COUNT(*) n FROM shift_notes n WHERE n.location_id = ? AND n.handover_id IS NOT NULL AND n.created_at <= ? AND (n.done_at IS NULL OR n.done_at >= ?)", [h.location_id, h.at, h.at]).n) })) };
    });
    app.get("/handover/:id", async (req) => {
        desk(req, F);
        const d = db(), id = parse(zId, req.params.id);
        const h = d.get("SELECT * FROM shift_handovers WHERE id = ? AND location_id = ?", [id, req.ctx.locationId]);
        if (!h)
            throw notFound("Handover");
        return { ...view(d, h, req.ctx.userId), notes: passedOn(d, h, req.ctx.userId) };
    });
}
