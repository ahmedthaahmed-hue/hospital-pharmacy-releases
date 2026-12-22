import { z } from "zod";
import { db } from "../../db/index.js";
import { audit, bad, HttpError, notFound, parse, zId, zNumber } from "../../lib/http.js";
import { addDays, nowIso, parseLocal, toLocalDate } from "../../lib/time.js";
import { featureOn } from "../../core/feature-gate.js";
import { assertLocalDepartment } from "../patients/scope.js";
import { isReplay, needs, oneOf, range, reader, recordNo, share, today, zDay, zRange, zText } from "./shared.js";
const F = "area_inspections";
const KIND = oneOf(["pharmacy", "store", "ward"], "Choose the kind of place");
/** An inspection is announced this many days before it is due. */
export const DUE_SOON_DAYS = 3;
/** The areas of a pharmacy with their last inspection and when the next is due (never inspected: due from the start). */
export function areasOf(d, loc, day = today()) {
    return d.all(`SELECT a.id, a.name, a.kind, a.department_id AS "departmentId", dep.name AS department, a.every_days AS "everyDays", a.active, a.created_at AS "createdAt",
       (SELECT MAX(at) FROM inspections n WHERE n.area_id = a.id) AS "lastAt",
       (SELECT COUNT(*) FROM inspection_results r JOIN inspections n ON n.id = r.inspection_id WHERE n.area_id = a.id AND r.result = 'no' AND r.closed_at IS NULL) AS "openActions"
     FROM inspection_areas a LEFT JOIN departments dep ON dep.id = a.department_id WHERE a.location_id = ? ORDER BY a.active DESC, a.kind = 'ward', a.name`, [loc])
        .map((a) => {
        const next = (from) => toLocalDate(addDays(parseLocal(String(from).slice(0, 10)), a.everyDays));
        const dueOn = next(a.lastAt ?? a.createdAt);
        const soon = toLocalDate(addDays(parseLocal(dueOn), -DUE_SOON_DAYS));
        const state = !a.active ? "off" : day > dueOn ? "overdue" : !a.lastAt || day >= soon ? "due" : "ok";
        return { ...a, active: !!a.active, dueOn, state };
    });
}
/** Corrective actions still open at a pharmacy, the earliest due first. */
export function openActions(d, loc, day = today()) {
    return d.all(`SELECT r.id, r.inspection_id AS "inspectionId", a.id AS "areaId", a.name AS "areaName", r.text, r.text_ar AS "textAr", r.note, r.action, r.due_on AS "dueOn", n.at
     FROM inspection_results r JOIN inspections n ON n.id = r.inspection_id JOIN inspection_areas a ON a.id = n.area_id
     WHERE n.location_id = ? AND r.result = 'no' AND r.closed_at IS NULL ORDER BY r.due_on, r.id`, [loc]).map((r) => ({ ...r, overdue: !!r.dueOn && r.dueOn < day }));
}
/** Today's worklist: the areas to inspect now, and the corrective actions due by today. Null: the feature is off. */
export function inspectionsToday(d, loc, day = today()) {
    if (!featureOn(F))
        return null;
    return { areas: areasOf(d, loc, day).filter((a) => a.state === "due" || a.state === "overdue"), actions: openActions(d, loc, day).filter((a) => !a.dueOn || a.dueOn <= day) };
}
/** Figures of a period (the accreditation pack and the month-end pack); a pharmacy or every one (null). */
export function inspectionFigures(d, loc, from, to) {
    const L = (c) => (loc == null ? "1=1" : `${c} = ${Number(loc)}`);
    const rows = d.all(`SELECT a.id, a.name, l.name AS pharmacy, a.kind, a.every_days AS every,
       (SELECT COUNT(*) FROM inspections n WHERE n.area_id = a.id AND n.at >= $from AND n.at < date($to, '+1 day')) AS inspections,
       (SELECT MAX(n.at) FROM inspections n WHERE n.area_id = a.id AND n.at < date($to, '+1 day')) AS "lastAt",
       (SELECT COUNT(*) FROM inspections n JOIN inspection_results r ON r.inspection_id = n.id WHERE n.area_id = a.id AND n.at >= $from AND n.at < date($to, '+1 day') AND r.result = 'no') AS no,
       (SELECT COUNT(*) FROM inspections n JOIN inspection_results r ON r.inspection_id = n.id WHERE n.area_id = a.id AND n.at >= $from AND n.at < date($to, '+1 day') AND r.result = 'no' AND r.closed_at IS NULL) AS open,
       (SELECT COUNT(*) FROM inspections n JOIN inspection_results r ON r.inspection_id = n.id WHERE n.area_id = a.id AND n.at >= $from AND n.at < date($to, '+1 day') AND r.result <> 'na') AS answered,
       (SELECT COUNT(*) FROM inspections n JOIN inspection_results r ON r.inspection_id = n.id WHERE n.area_id = a.id AND n.at >= $from AND n.at < date($to, '+1 day') AND r.result = 'yes') AS yes
     FROM inspection_areas a JOIN locations l ON l.id = a.location_id
     WHERE ${L("a.location_id")} AND (a.active = 1 OR EXISTS (SELECT 1 FROM inspections n WHERE n.area_id = a.id AND n.at >= $from AND n.at < date($to, '+1 day'))) ORDER BY pharmacy, a.name`.replace(/\$from/g, `'${from}'`).replace(/\$to/g, `'${to}'`));
    const sum = (k) => rows.reduce((n, r) => n + r[k], 0);
    return {
        areas: rows.length, inspected: rows.filter((r) => r.inspections > 0).length, inspections: sum("inspections"), findings: sum("no"), open: sum("open"), met: share(sum("yes"), sum("answered")),
        rows: rows.map((r) => ({ ...r, met: share(r.yes, r.answered) })),
    };
}
const checklist = (d, kind) => d.all(`SELECT id, text, text_ar AS "textAr", for_pharmacy AS pharmacy, for_store AS store, for_ward AS ward, active FROM inspection_items WHERE ${kind ? `active = 1 AND for_${kind} = 1` : "active = 1"} ORDER BY sort, id`)
    .map((c) => ({ ...c, pharmacy: !!c.pharmacy, store: !!c.store, ward: !!c.ward, active: !!c.active }));
function areaHere(req) {
    const id = parse(zId, req.params.id);
    const d = db();
    const a = d.get("SELECT id, location_id, name, kind, active FROM inspection_areas WHERE id = ?", [id]);
    if (!a || a.location_id !== req.ctx.locationId)
        throw notFound("Place");
    return { d, a };
}
const zArea = z.object({
    name: z.string().trim().min(2, "Write the place's name").max(120), kind: KIND, departmentId: z.coerce.number().int().positive().nullish().transform((v) => v ?? null),
    everyDays: zNumber(z.coerce.number({ error: "Enter the number of days" }).int("Whole days only").min(1, "At least one day").max(31, "GAHAR asks for an inspection at least every month: 31 days at most")).default(30), active: z.boolean().optional(),
});
function departmentFor(req, d, b) {
    if (b.kind !== "ward")
        return null;
    if (!b.departmentId)
        throw bad("Choose the department whose medicines are inspected");
    return assertLocalDepartment(d, b.departmentId, req.ctx.locationId).id;
}
function inspectionView(d, id) {
    const n = d.get(`SELECT n.id, n.area_id AS "areaId", a.name AS "areaName", a.kind, dep.name AS department, n.at, u.display_name AS "user", n.present, n.note, n.location_id
    FROM inspections n JOIN inspection_areas a ON a.id = n.area_id LEFT JOIN departments dep ON dep.id = a.department_id LEFT JOIN users u ON u.id = n.user_id WHERE n.id = ?`, [id]);
    if (!n)
        return null;
    return { ...n, no: recordNo(n.id), results: d.all(`SELECT r.id, r.item_id AS "itemId", r.text, r.text_ar AS "textAr", r.result, r.note, r.action, r.due_on AS "dueOn", r.closed_at AS "closedAt", c.display_name AS "closedBy", r.closed_note AS "closedNote"
    FROM inspection_results r LEFT JOIN users c ON c.id = r.closed_by WHERE r.inspection_id = ? ORDER BY r.id`, [id]) };
}
export default async function inspectionRoutes(app) {
    app.get("/inspections/areas", async (req) => {
        reader(req, F);
        return { areas: areasOf(db(), req.ctx.locationId), actions: openActions(db(), req.ctx.locationId) };
    });
    app.post("/inspections/areas", async (req) => {
        needs(req, "records.setup", F);
        const b = parse(zArea, req.body), d = db();
        const id = d.run("INSERT INTO inspection_areas(location_id, name, kind, department_id, every_days, active, created_at) VALUES (?,?,?,?,?,1,?)", [req.ctx.locationId, b.name, b.kind, departmentFor(req, d, b), b.everyDays, nowIso()]).lastId;
        audit(req, "inspection.area_create", "inspection_area", id, b);
        return areasOf(d, req.ctx.locationId).find((a) => a.id === id);
    });
    app.put("/inspections/areas/:id", async (req) => {
        needs(req, "records.setup", F);
        const b = parse(zArea, req.body);
        const { d, a } = areaHere(req);
        d.run("UPDATE inspection_areas SET name = ?, kind = ?, department_id = ?, every_days = ?, active = ? WHERE id = ?", [b.name, b.kind, departmentFor(req, d, b), b.everyDays, b.active === false ? 0 : 1, a.id]);
        audit(req, "inspection.area_update", "inspection_area", a.id, b);
        return areasOf(d, req.ctx.locationId).find((x) => x.id === a.id);
    });
    app.get("/inspections/checklist", async (req) => { reader(req, F); return checklist(db()); });
    /** The whole list at once, in its order; a check left out is retired (past inspections keep their own copy of it). */
    app.put("/inspections/checklist", async (req) => {
        needs(req, "records.setup", F);
        const b = parse(z.object({ items: z.array(z.object({ id: zId.nullish(), text: z.string().trim().max(300).default(""), textAr: zText(300), pharmacy: z.boolean(), store: z.boolean(), ward: z.boolean() })).min(1, "Keep at least one check").max(80) }), req.body);
        for (const c of b.items) {
            if (!c.text && !c.textAr)
                throw bad("Write each check, in English or in Arabic");
            if (!c.pharmacy && !c.store && !c.ward)
                throw bad(`Choose where this check is asked: ${c.text || c.textAr}`);
        }
        const d = db();
        d.tx(() => {
            const kept = new Set(b.items.map((c) => c.id).filter(Boolean));
            for (const old of d.all("SELECT id FROM inspection_items WHERE active = 1"))
                if (!kept.has(old.id))
                    d.run("UPDATE inspection_items SET active = 0 WHERE id = ?", [old.id]);
            b.items.forEach((c, i) => {
                const vals = [c.text || c.textAr, c.textAr, c.pharmacy ? 1 : 0, c.store ? 1 : 0, c.ward ? 1 : 0, i + 1];
                if (c.id && d.get("SELECT 1 FROM inspection_items WHERE id = ?", [c.id]))
                    d.run("UPDATE inspection_items SET text = ?, text_ar = ?, for_pharmacy = ?, for_store = ?, for_ward = ?, sort = ?, active = 1 WHERE id = ?", [...vals, c.id]);
                else
                    d.run("INSERT INTO inspection_items(text, text_ar, for_pharmacy, for_store, for_ward, sort) VALUES (?,?,?,?,?,?)", vals);
            });
        });
        audit(req, "inspection.checklist", "inspection_items", null, { checks: b.items.length });
        return checklist(d);
    });
    /** An inspection of an area: every check that applies to it, answered. */
    app.post("/inspections/areas/:id", async (req) => {
        needs(req, "records", F);
        const b = parse(z.object({
            present: zText(120), note: zText(1000),
            results: z.array(z.object({ itemId: zId, text: zText(300), textAr: zText(300), result: oneOf(["yes", "no", "na"], "Answer each check: yes, no or not applicable"),
                note: zText(500), action: zText(500), dueOn: zDay, fixed: z.boolean().optional() })).min(1, "Answer the checks").max(100),
        }), req.body);
        const { d, a } = areaHere(req);
        const replay = isReplay(req);
        const asked = new Map(checklist(d, a.kind).map((c) => [c.id, c]));
        if (!replay) {
            if (!a.active)
                throw new HttpError(409, "This place is no longer inspected");
            const got = new Set(b.results.map((r) => r.itemId));
            if (got.size !== b.results.length)
                throw bad("A check was answered twice");
            if ([...asked.keys()].some((id) => !got.has(id)))
                throw new HttpError(400, "Answer every check — the checklist may have changed: open the inspection again", { code: "unanswered" });
            for (const r of b.results)
                if (r.result === "no") {
                    const n = [...asked.keys()].indexOf(r.itemId) + 1; // its number on the screen (the text itself is in English)
                    if (!r.action)
                        throw bad(`Check ${n}: write what has to be done`);
                    if (!r.fixed && !r.dueOn)
                        throw bad(`Check ${n}: write by when it has to be done`);
                    if (!r.fixed && r.dueOn < today())
                        throw bad(`Check ${n}: the date to finish by has passed`);
                }
        }
        const at = nowIso();
        const id = d.tx(() => {
            const n = d.run("INSERT INTO inspections(area_id, location_id, at, user_id, present, note) VALUES (?,?,?,?,?,?)", [a.id, req.ctx.locationId, at, req.ctx.userId, b.present, b.note]).lastId;
            for (const r of b.results) {
                const c = asked.get(r.itemId) ?? d.get(`SELECT id, text, text_ar AS "textAr" FROM inspection_items WHERE id = ?`, [r.itemId]);
                const no = r.result === "no", fixed = no && !!r.fixed;
                // (the words as they were read: on replay, those of the pharmacy PC)
                d.run("INSERT INTO inspection_results(inspection_id, item_id, text, text_ar, result, note, action, due_on, closed_at, closed_by, closed_note) VALUES (?,?,?,?,?,?,?,?,?,?,?)", [n, c?.id ?? null, (replay ? r.text : null) ?? c?.text ?? r.text ?? r.textAr ?? "—", (replay ? r.textAr : null) ?? c?.textAr ?? null, r.result, r.note, no ? r.action : null, no && !fixed ? r.dueOn : null,
                    fixed ? at : null, fixed ? req.ctx.userId : null, null]);
            }
            return n;
        });
        audit(req, "inspection.done", "inspection", id, { areaId: a.id, area: a.name, checks: b.results.length, no: b.results.filter((r) => r.result === "no").length });
        return inspectionView(d, id);
    });
    app.get("/inspections", async (req) => {
        reader(req, F);
        const q = parse(zRange.extend({ areaId: zId.optional() }), req.query);
        const { from, to } = range(q, 180);
        return { from, to, rows: db().all(`SELECT n.id, a.id AS "areaId", a.name AS "areaName", a.kind, dep.name AS department, n.at, u.display_name AS "user", n.present, n.note,
         (SELECT COUNT(*) FROM inspection_results r WHERE r.inspection_id = n.id AND r.result = 'yes') AS yes,
         (SELECT COUNT(*) FROM inspection_results r WHERE r.inspection_id = n.id AND r.result = 'no') AS no,
         (SELECT COUNT(*) FROM inspection_results r WHERE r.inspection_id = n.id AND r.result = 'na') AS na,
         (SELECT COUNT(*) FROM inspection_results r WHERE r.inspection_id = n.id AND r.result = 'no' AND r.closed_at IS NULL) AS open
       FROM inspections n JOIN inspection_areas a ON a.id = n.area_id LEFT JOIN departments dep ON dep.id = a.department_id LEFT JOIN users u ON u.id = n.user_id
       WHERE n.location_id = ? AND n.at >= ? AND n.at < date(?, '+1 day') ${q.areaId ? "AND n.area_id = ?" : ""} ORDER BY n.at DESC, n.id DESC LIMIT 1000`, [req.ctx.locationId, from, to, ...(q.areaId ? [q.areaId] : [])]) };
    });
    app.get("/inspections/:id", async (req) => {
        reader(req, F);
        const v = inspectionView(db(), parse(zId, req.params.id));
        if (!v || v.location_id !== req.ctx.locationId)
            throw notFound("Inspection");
        return v;
    });
    /** A corrective action done. */
    app.post("/inspections/actions/:id/close", async (req) => {
        needs(req, "records", F);
        const id = parse(zId, req.params.id);
        const b = parse(z.object({ note: z.string().trim().min(2, "Write what was done").max(500) }), req.body);
        const d = db();
        const r = d.get("SELECT r.id, r.result, r.closed_at, r.inspection_id, n.location_id FROM inspection_results r JOIN inspections n ON n.id = r.inspection_id WHERE r.id = ?", [id]);
        if (!r || r.location_id !== req.ctx.locationId || r.result !== "no")
            throw notFound("Action");
        if (r.closed_at)
            throw new HttpError(409, "This action is closed already");
        d.run("UPDATE inspection_results SET closed_at = ?, closed_by = ?, closed_note = ? WHERE id = ?", [nowIso(), req.ctx.userId, b.note, id]);
        audit(req, "inspection.action_closed", "inspection", r.inspection_id, { resultId: id, note: b.note });
        return inspectionView(d, r.inspection_id);
    });
}
