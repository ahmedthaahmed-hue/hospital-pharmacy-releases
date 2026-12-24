import { z } from "zod";
import { db } from "../../db/index.js";
import { audit, bad, can, HttpError, notFound, parse, zDate, zId, zTime } from "../../lib/http.js";
import { addDays, now as clockNow, nowIso, parseLocal, screenDate, screenTime, toLocalDate, toLocalIso } from "../../lib/time.js";
import { featureOn } from "../../core/feature-gate.js";
import { settingStr } from "../../core/settings.js";
import { shiftTimes } from "../../core/shifts.js";
import { isReplay, oneOf, range, zRange, zText } from "../quality/shared.js";
import { desk, setup, userNames } from "./shared.js";
const F = "tasks";
export const REPEATS = ["none", "shift", "day", "week", "month"];
/* ---------------- when it is due ---------------- */
const shifts = () => shiftTimes(settingStr("desk.shifts")) ?? ["08:00"];
/** The first change of shift after `t`: the end of the shift that `t` is in. */
export function shiftEnd(t, times = shifts()) {
    for (let day = 0; day < 3; day++)
        for (const hm of times) {
            const at = parseLocal(`${toLocalDate(addDays(t, day))}T${hm}:00`);
            if (at > t)
                return at;
        }
    throw new Error("no shift times");
}
/** The time after `due` at which it is due again. The 31st is the last day of a month that has none (anchor keeps it). */
export function step(repeat, due, anchor, times = shifts()) {
    if (repeat === "shift")
        return shiftEnd(due, times);
    if (repeat === "day")
        return addDays(due, 1);
    if (repeat === "week")
        return addDays(due, 7);
    const last = new Date(due.getFullYear(), due.getMonth() + 2, 0).getDate();
    return new Date(due.getFullYear(), due.getMonth() + 1, Math.min(anchor, last), due.getHours(), due.getMinutes());
}
/** Done at `now`: the first time after it, and how many times passed in between without it being done. */
export function following(repeat, due, now, anchor, times = shifts()) {
    let next = step(repeat, due, anchor, times), missed = 0;
    while (next <= now) {
        next = step(repeat, next, anchor, times);
        missed++;
    }
    return { due: next, missed };
}
const lastDone = (d, id) => d.get("SELECT * FROM task_done WHERE task_id = ? ORDER BY done_at DESC, id DESC LIMIT 1", [id]);
function views(d, rows, now, me = 0) {
    const names = userNames(d), t = toLocalIso(now), endOfDay = `${toLocalDate(now)}T23:59:59`, endOfShift = toLocalIso(shiftEnd(now));
    return rows.map((r) => {
        const l = lastDone(d, r.id);
        // waiting: done for now, and its next turn has not begun (an evening job done in the morning is not asked for again)
        const state = r.ended_at ? "ended" : r.due_at < t ? "overdue" : l && l.due_at > t ? "waiting" : r.due_at <= (r.repeat === "shift" && endOfShift > endOfDay ? endOfShift : endOfDay) ? "today" : "later";
        return { id: r.id, title: r.title, note: r.note, userId: r.user_id, user: names.get(r.user_id ?? 0) ?? null, repeat: r.repeat, dueAt: r.due_at, state, createdBy: names.get(r.created_by ?? 0) ?? null, mine: r.created_by === me, endedAt: r.ended_at,
            last: l ? { id: l.id, at: l.done_at, by: names.get(l.done_by ?? 0) ?? null, mine: l.done_by === me, note: l.note, dueAt: l.due_at } : null };
    });
}
const openRows = (d, loc) => d.all("SELECT * FROM tasks WHERE location_id = ? AND ended_at IS NULL ORDER BY due_at, id", [loc]);
export const overdueTasks = (d, loc, now) => openRows(d, loc).filter((r) => r.due_at < toLocalIso(now));
/** Today's worklist: overdue first, then due by the end of today. Null: the feature is off. */
export function tasksToday(d, loc, now) {
    if (!featureOn(F))
        return null;
    return views(d, openRows(d, loc), now).filter((t) => t.state === "overdue" || t.state === "today");
}
/** Who a task may be for: those with an account who can work at this pharmacy. */
const staff = (d, loc) => d.all("SELECT id, display_name AS name FROM users WHERE active = 1 AND (location_id IS NULL OR location_id = ?) ORDER BY display_name", [loc]);
/* ---------------- routes ---------------- */
const zTask = z.object({ title: z.string({ message: "Write what has to be done" }).trim().min(1, "Write what has to be done").max(200), note: zText(1000),
    userId: zId.nullish().transform((v) => v ?? null), repeat: oneOf(REPEATS, "Choose how often").default("none"),
    // (every shift: due at the end of the shift, nothing to type)
    dueOn: zDate.nullish(), dueTime: zTime.nullish() });
export default async function routes(app) {
    const here = (req, d) => {
        const id = parse(zId, req.params.id);
        const t = d.get("SELECT * FROM tasks WHERE id = ? AND location_id = ?", [id, req.ctx.locationId]);
        if (!t)
            throw notFound("Task");
        return t;
    };
    /** A job for once: whoever does the daily work. One that comes back belongs to the pharmacy's setup. */
    const mayChange = (req, t) => {
        if (t.repeat !== "none")
            setup(req, F);
        else if (t.created_by !== req.ctx.userId && !can(req.ctx, "records.setup"))
            throw new HttpError(403, "Only the one who added this task, or whoever sets up the records, changes it");
    };
    const read = (req, d, was) => {
        const b = parse(zTask, req.body);
        if (b.repeat !== "none")
            setup(req, F);
        // (the one it was for already stays allowed: his account may have been closed or moved since)
        if (b.userId && b.userId !== was?.user_id && !staff(d, req.ctx.locationId).some((u) => u.id === b.userId) && !isReplay(req))
            throw bad("Choose someone who works at this pharmacy");
        let due;
        if (b.repeat === "shift")
            due = was?.repeat === "shift" ? parseLocal(was.due_at) : shiftEnd(clockNow());
        else {
            if (!b.dueOn)
                throw bad("Choose the day it is due");
            if (!b.dueTime)
                throw bad("Choose the time it is due");
            due = parseLocal(`${b.dueOn}T${b.dueTime.padStart(5, "0")}:00`);
            if (due < clockNow() && toLocalIso(due) !== was?.due_at && !isReplay(req))
                throw bad("The time it is due has already passed");
        }
        return { ...b, due };
    };
    app.get("/tasks", async (req) => {
        desk(req, F);
        const d = db(), loc = req.ctx.locationId, now = clockNow();
        return { now: nowIso(), tasks: views(d, openRows(d, loc), now, req.ctx.userId), staff: staff(d, loc), shifts: shifts(), me: req.ctx.userId };
    });
    app.get("/tasks/done", async (req) => {
        desk(req, F);
        const { from, to } = range(parse(zRange, req.query), 30);
        const d = db(), names = userNames(d);
        return { from, to, rows: d.all(`SELECT x.id, x.task_id AS "taskId", t.title, t.repeat, x.due_at AS "dueAt", x.done_at AS "doneAt", x.done_by AS "byId", x.note, x.missed FROM task_done x JOIN tasks t ON t.id = x.task_id
       WHERE x.location_id = ? AND x.done_at >= ? AND x.done_at < date(?, '+1 day') ORDER BY x.done_at DESC, x.id DESC LIMIT 2000`, [req.ctx.locationId, from, to])
                .map(({ byId, ...r }) => ({ ...r, by: names.get(byId) ?? null, mine: byId === req.ctx.userId, late: r.doneAt > r.dueAt })) };
    });
    app.post("/tasks", async (req) => {
        desk(req, F);
        const d = db(), b = read(req, d), at = nowIso();
        const id = d.run("INSERT INTO tasks(location_id, title, note, user_id, repeat, due_at, anchor, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)", [req.ctx.locationId, b.title, b.note, b.userId, b.repeat, toLocalIso(b.due), b.due.getDate(), req.ctx.userId, at, at]).lastId;
        audit(req, "task.create", "task", id, { title: b.title, repeat: b.repeat });
        return { id };
    });
    app.put("/tasks/:id", async (req) => {
        desk(req, F);
        const d = db(), t = here(req, d);
        mayChange(req, t);
        if (t.ended_at)
            throw new HttpError(409, "This task has ended");
        const b = read(req, d, t);
        d.run("UPDATE tasks SET title = ?, note = ?, user_id = ?, repeat = ?, due_at = ?, anchor = ?, updated_at = ? WHERE id = ?", [b.title, b.note, b.userId, b.repeat, toLocalIso(b.due), toLocalIso(b.due) === t.due_at ? t.anchor : b.due.getDate(), nowIso(), t.id]);
        audit(req, "task.update", "task", t.id, { title: b.title });
        return { ok: true };
    });
    app.post("/tasks/:id/stop", async (req) => {
        desk(req, F);
        const d = db(), t = here(req, d);
        mayChange(req, t);
        if (t.ended_at)
            return { ok: true };
        d.run("UPDATE tasks SET ended_at = ?, ended_by = ?, updated_at = ? WHERE id = ?", [nowIso(), req.ctx.userId, nowIso(), t.id]);
        audit(req, "task.stop", "task", t.id, { title: t.title });
        return { ok: true };
    });
    app.post("/tasks/:id/done", async (req) => {
        desk(req, F);
        const d = db(), t = here(req, d), now = clockNow();
        // dueAt: which time was meant, as the screen showed it (someone else may have done it since)
        const b = parse(z.object({ note: zText(500), dueAt: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/, "Invalid time") }), req.body);
        const due = toLocalIso(parseLocal(b.dueAt));
        const had = d.get("SELECT * FROM task_done WHERE task_id = ? AND due_at = ? ORDER BY id DESC LIMIT 1", [t.id, due]);
        const write = (missed) => {
            const id = d.run("INSERT INTO task_done(task_id, location_id, due_at, done_at, done_by, note, missed) VALUES (?,?,?,?,?,?,?)", [t.id, t.location_id, due, nowIso(), req.ctx.userId, b.note, missed]).lastId;
            audit(req, "task.done", "task", t.id, { title: t.title });
            return id;
        };
        if (isReplay(req) && (t.ended_at || due !== t.due_at)) {
            // done on two PCs while one was offline: the first stands; a time nobody recorded is added to the history
            if (!had)
                d.tx(() => { write(0); });
            return { ok: true };
        }
        if (had && (t.ended_at || due !== t.due_at))
            throw new HttpError(409, `${userNames(d).get(had.done_by ?? 0) ?? "Someone"} has already done this`);
        if (t.ended_at || due !== t.due_at)
            throw new HttpError(409, "This task was changed meanwhile: look at it again");
        const last = lastDone(d, t.id);
        if (last && last.due_at > toLocalIso(now) && !isReplay(req))
            throw new HttpError(409, `Done already: its next turn begins ${screenDate(last.due_at)} ${screenTime(last.due_at.slice(11, 16))}`);
        return d.tx(() => {
            if (t.repeat === "none") {
                write(0);
                d.run("UPDATE tasks SET ended_at = ?, ended_by = ?, updated_at = ? WHERE id = ?", [nowIso(), req.ctx.userId, nowIso(), t.id]);
                return { ok: true };
            }
            const next = following(t.repeat, parseLocal(t.due_at), now, t.anchor ?? parseLocal(t.due_at).getDate());
            write(next.missed);
            d.run("UPDATE tasks SET due_at = ?, updated_at = ? WHERE id = ?", [toLocalIso(next.due), nowIso(), t.id]);
            return { ok: true, dueAt: toLocalIso(next.due) };
        });
    });
    // pressed by mistake: the last time it was done is taken back, by whoever did it or whoever sets up the records
    app.post("/tasks/:id/undo", async (req) => {
        desk(req, F);
        const d = db(), t = here(req, d), l = lastDone(d, t.id);
        if (!l)
            throw new HttpError(409, "Nothing to take back: this task has not been done");
        if (l.done_by !== req.ctx.userId && !can(req.ctx, "records.setup"))
            throw new HttpError(403, "Only the one who did it, or whoever sets up the records, takes it back");
        d.tx(() => {
            d.run("DELETE FROM task_done WHERE id = ?", [l.id]);
            d.run("UPDATE tasks SET due_at = ?, ended_at = NULL, ended_by = NULL, updated_at = ? WHERE id = ?", [l.due_at, nowIso(), t.id]);
            audit(req, "task.undo", "task", t.id, { title: t.title });
        });
        return { ok: true };
    });
}
