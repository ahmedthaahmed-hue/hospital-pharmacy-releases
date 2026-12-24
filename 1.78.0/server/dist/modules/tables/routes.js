// /api/admin/tables — Admin → Tables (release 1.77, docs/TABLES.md): the system's tables, to look at and to correct, on
// a PC of the hospital and, through the owner's Control app, from anywhere. catalog.ts says what each table is and what
// may be changed in it; engine.ts does it; checks.ts finds what looks wrong; remote.ts keeps patients at the hospital.
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { db } from "../../db/index.js";
import { verifyPassword } from "../../auth/passwords.js";
import { requireFeature } from "../../core/feature-gate.js";
import { audit, bad, HttpError, notFound, parse, requirePerm, zId } from "../../lib/http.js";
import { throttledCheck } from "../../lib/rate-limit.js";
import { now as clockNow, nowIso, toLocalIso } from "../../lib/time.js";
import { nodeConfig } from "../../platform/node-config.js";
import { cell } from "../data-io/export.js";
import { checkBy, checkCount, checkRows, CHECKS, stillWrong } from "./checks.js";
import { GROUPS, TABLES } from "./catalog.js";
import { addRow, auditBatch, changeRow, columnsOf, countOf, deleteRow, editsOf, editView, history, keysOf, mergeRows, nameOf, options, patientTables, query, rawRow, relatedCounts, relatedOf, rowOf, shape, summary, tableInfo, undo } from "./engine.js";
import { renumberPatient } from "./patients.js";
import { closedError, patientsClosed, patientsUntil, setPatientsUntil } from "./remote.js";
const MAX_BULK = 5000, MAX_DELETE = 500, MAX_CSV = 200_000;
/** More records than this at once: how many is typed back. */
const SURE = 10;
const zReason = z.string({ error: "Say why" }).trim().min(3, "Say why (it is kept with the change)").max(500);
const zMaybeReason = z.string().trim().max(500).nullish().transform((v) => v || null);
const zSort = z.array(z.object({ col: z.string().max(60), dir: z.enum(["asc", "desc"]) })).max(4);
const zWhere = {
    search: z.string().max(200).nullish(),
    filters: z.array(z.object({ col: z.string().max(60), op: z.enum(["eq", "ne", "contains", "starts", "gt", "gte", "lt", "lte", "between", "empty", "filled", "in"]), value: z.unknown().optional(), value2: z.unknown().optional() })).max(20).optional(),
    keys: z.array(z.string().max(300)).max(MAX_BULK).optional(),
};
const zPage = z.coerce.number().int().min(1).max(1_000_000).default(1);
const zSet = z.record(z.string().max(60), z.union([z.string(), z.number(), z.boolean(), z.null()]));
const zChange = z.discriminatedUnion("how", [
    z.object({ how: z.literal("set"), col: z.string().max(60), value: z.union([z.string(), z.number(), z.boolean(), z.null()]) }),
    z.object({ how: z.literal("replace"), col: z.string().max(60), find: z.string().min(1, "Enter the text to find").max(300), with: z.string().max(300), whole: z.boolean().optional(), matchCase: z.boolean().optional() }),
]);
/** The table asked for; a table that names patients is refused to the remote session while it is closed. */
function table(req, name) {
    const s = shape(db(), name ?? req.params.t);
    if (s.def.patients && patientsClosed(req))
        throw closedError();
    if (s.def.patients && req.ctx.remote)
        noteRemoteView(req, s);
    return s;
}
/** The hospital sees that patients' tables were opened from far away: once an hour for each table. */
const noted = new Map();
function noteRemoteView(req, s) {
    const k = `${req.ctx.token}:${s.t}`;
    if (Date.now() - (noted.get(k) ?? 0) < 3600_000)
        return;
    if (noted.size > 1000)
        noted.clear();
    noted.set(k, Date.now());
    auditBatch(req, s, "remote_view", {});
}
const sure = (count, typed) => {
    if (count > SURE && typed !== count)
        throw new HttpError(400, `This is about ${count} records: type the number to go on`, { code: "sure", count });
};
const plans = new Map();
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function newValue(c, now) {
    if (c.how === "set")
        return c.value;
    if (now == null)
        return now;
    const re = new RegExp(c.whole ? `^${escape(c.find)}$` : escape(c.find), c.matchCase ? "gu" : "giu");
    return String(now).replace(re, () => c.with);
}
class DryRun extends Error {
}
export default async function tablesRoutes(app) {
    app.addHook("preHandler", async (req) => {
        requirePerm(req, "admin.tables");
        requireFeature("table_editor");
        if (nodeConfig().role === "pharmacy")
            throw new HttpError(409, "Open Tables on the main server: a pharmacy PC holds only a copy");
        if (req.ctx.deviceId && !req.ctx.remote)
            throw new HttpError(403, "Open Tables on a PC, or in the Control app");
    });
    app.get("/", async (req) => {
        const closed = patientsClosed(req);
        return { groups: GROUPS, tables: Object.keys(TABLES).map((t) => tableInfo(db(), t, closed && !!TABLES[t].patients)),
            remote: { me: !!req.ctx.remote, patientsUntil: patientsUntil(), mayAllow: req.ctx.owner && !req.ctx.remote } };
    });
    app.get("/t/:t", async (req) => {
        const s = table(req);
        return { table: tableInfo(db(), s.t, false), pk: s.pk, columns: columnsOf(db(), s), related: relatedOf(db(), s.t), defaultSort: (s.def.sort ?? [[s.pk[0], "asc"]]).map(([col, dir]) => ({ col, dir })) };
    });
    app.post("/t/:t/query", async (req) => {
        const s = table(req);
        const b = parse(z.object({ ...zWhere, sort: zSort.optional(), page: zPage, pageSize: z.union([z.literal(25), z.literal(50), z.literal(100), z.literal(200)]).default(50) }), req.body ?? {});
        return query(db(), s, b, b.sort, b.page, b.pageSize);
    });
    app.get("/t/:t/options", async (req) => {
        const s = table(req);
        const p = parse(z.object({ col: z.string().max(60), q: z.string().trim().max(100).default("") }), req.query);
        return options(db(), s, p.col, p.q);
    });
    app.post("/t/:t/summary", async (req) => {
        const s = table(req);
        const b = parse(z.object({ ...zWhere, by: z.string().max(60).nullable(), byDate: z.enum(["day", "month", "year"]).optional(),
            measures: z.array(z.object({ fn: z.enum(["count", "sum", "avg", "min", "max"]), col: z.string().max(60).optional() })).min(1, "Choose what to add up").max(6) }), req.body);
        return summary(db(), s, b, b.by, b.byDate, b.measures);
    });
    app.get("/t/:t/row/:key", async (req) => {
        const s = table(req), key = req.params.key;
        return { row: rowOf(db(), s, key), name: nameOf(db(), s, key), related: relatedCounts(db(), s, key), history: history(db(), { table: s.t, key, closed: [] }, 1, 50).rows };
    });
    app.patch("/t/:t/row/:key", async (req) => {
        const s = table(req), key = req.params.key;
        const b = parse(z.object({ set: zSet, was: zSet.default({}), reason: zMaybeReason }), req.body);
        if (!Object.keys(b.set).length)
            throw bad("Nothing to change");
        const r = changeRow(req, db(), s, key, b.set, b.was, { reason: b.reason });
        return { row: rowOf(db(), s, key), edit: r.edit, warnings: r.warnings };
    });
    app.post("/t/:t/rows", async (req) => {
        const s = table(req);
        const b = parse(z.object({ set: zSet, reason: zMaybeReason }), req.body);
        const r = addRow(req, db(), s, b.set, { reason: b.reason });
        return { row: rowOf(db(), s, r.key), edit: r.edit, warnings: r.warnings };
    });
    app.post("/t/:t/delete", async (req) => {
        const s = table(req);
        const b = parse(z.object({ keys: z.array(z.string().max(300)).min(1, "Choose the records").max(MAX_DELETE, `At most ${MAX_DELETE} records at a time`), reason: zReason, sure: z.number().int().optional() }), req.body);
        const keys = [...new Set(b.keys)];
        sure(keys.length, b.sure);
        const batch = randomUUID(), many = keys.length > 1;
        db().tx(() => {
            const names = many ? keys.slice(0, 30).map((k) => nameOf(db(), s, k)) : [];
            for (const k of keys)
                deleteRow(req, db(), s, k, { reason: b.reason, batch, quiet: many });
            if (many)
                auditBatch(req, s, "delete_many", { count: keys.length, names, reason: b.reason });
        });
        return { deleted: keys.length, batch };
    });
    app.post("/t/:t/bulk/preview", async (req) => {
        const s = table(req);
        const b = parse(z.object({ ...zWhere, change: zChange }), req.body), d = db();
        const col = s.by.get(b.change.col);
        if (!col)
            throw bad("That column is not in this table");
        if (!col.bulk)
            throw new HttpError(403, `${col.label}: ${col.why ?? "change it one record at a time"}`, { code: "not_editable" });
        if (b.change.how === "replace" && col.type !== "text" && col.type !== "long")
            throw bad("Find and replace works on text: use Set to for this column");
        const keys = keysOf(d, s, b, MAX_BULK);
        if (keys.length > MAX_BULK)
            throw bad(`More than ${MAX_BULK} records match: narrow the filter first`);
        const rows = [], sample = [], problems = [], warned = new Set();
        // done for real and taken back: what is shown is what would happen, by the same checks
        try {
            d.tx(() => {
                for (const key of keys) {
                    const was = rawRow(d, s, key)[col.name], to = newValue(b.change, was);
                    try {
                        const r = d.tx(() => changeRow(req, d, s, key, { [col.name]: to }, {}, { quiet: true, reason: "preview" }));
                        const c = r.changes[0];
                        if (!c)
                            continue;
                        rows.push({ key, was: c.b, to: c.a });
                        r.warnings.forEach((w) => warned.add(w));
                        if (sample.length < 50)
                            sample.push({ key, name: r.name, before: c.bl ?? c.b, after: c.al ?? c.a });
                    }
                    catch (e) {
                        if (!(e instanceof HttpError))
                            throw e;
                        if (problems.length < 200)
                            problems.push({ key, name: nameOf(d, s, key), error: e.message });
                    }
                }
                throw new DryRun();
            });
        }
        catch (e) {
            if (!(e instanceof DryRun))
                throw e;
        }
        const now = Date.now(), token = randomUUID();
        for (const [k, p] of plans)
            if (p.expires < now || p.user === req.ctx.userId)
                plans.delete(k);
        plans.set(token, { user: req.ctx.userId, t: s.t, change: b.change, rows, expires: now + 15 * 60_000 });
        return { count: rows.length, sample, problems, warnings: [...warned].slice(0, 10), token };
    });
    app.post("/t/:t/bulk", async (req) => {
        const s = table(req);
        const b = parse(z.object({ token: z.string().max(60), reason: zReason, sure: z.number().int().optional() }), req.body), d = db();
        const p = plans.get(b.token);
        if (!p || p.t !== s.t || p.user !== req.ctx.userId || p.expires < Date.now())
            throw new HttpError(409, "Look at the changes again first", { code: "stale" });
        if (!p.rows.length)
            throw bad("Nothing to change");
        sure(p.rows.length, b.sure);
        const batch = randomUUID(), many = p.rows.length > 1;
        d.tx(() => {
            for (const r of p.rows)
                changeRow(req, d, s, r.key, { [p.change.col]: r.to }, { [p.change.col]: r.was }, { reason: b.reason, batch, quiet: many });
            if (many)
                auditBatch(req, s, "change_many", { count: p.rows.length, field: s.by.get(p.change.col).label, ...(p.change.how === "set" ? { to: p.change.value } : { find: p.change.find, with: p.change.with }), reason: b.reason });
        });
        plans.delete(b.token);
        return { changed: p.rows.length, batch };
    });
    app.post("/t/patients/renumber", async (req) => {
        table(req, "patients");
        const b = parse(z.object({ from: z.string().min(1).max(60), to: z.string({ error: "Enter the right patient number" }).trim().min(1, "Enter the right patient number").max(60), merge: z.boolean().optional(), reason: zReason }), req.body);
        return renumberPatient(req, db(), b.from, b.to, !!b.merge, { reason: b.reason });
    });
    app.post("/t/:t/merge", async (req) => {
        const s = table(req);
        const b = parse(z.object({ from: z.string().min(1).max(60), into: z.string().min(1).max(60), reason: zReason }), req.body);
        return mergeRows(req, db(), s, b.from, b.into, { reason: b.reason });
    });
    app.get("/history", async (req) => {
        const p = parse(z.object({ table: z.string().max(60).optional(), key: z.string().max(300).optional(), page: zPage }), req.query);
        if (p.table)
            table(req, p.table);
        return history(db(), { table: p.table, key: p.key, closed: patientsClosed(req) ? patientTables() : [] }, p.page);
    });
    app.post("/undo", async (req) => {
        const b = parse(z.object({ edit: zId.optional(), batch: z.string().max(60).optional() }).refine((x) => (x.edit == null) !== (x.batch == null), "Choose what to undo"), req.body), d = db();
        const edits = editsOf(d, b);
        for (const t of new Set(edits.map((e) => e.tbl)))
            table(req, t);
        return { undone: undo(req, d, edits, (e, how) => {
                const u = JSON.parse(e.undo ?? "{}");
                renumberPatient(req, d, u.to, u.from, false, how);
            }) };
    });
    app.get("/checks", async (req) => {
        const closed = patientsClosed(req), d = db();
        return { checks: CHECKS.map((c) => {
                const locked = closed && !!TABLES[c.table].patients;
                return { key: c.key, title: c.title, text: c.text, table: c.table, tableLabel: TABLES[c.table].label, severity: c.severity, fixable: !!c.fix, count: locked ? null : checkCount(d, c) };
            }) };
    });
    const check = (req) => { const c = checkBy(req.params.key); if (!c)
        throw notFound("Check"); return { c, s: table(req, c.table) }; };
    app.get("/checks/:key", async (req) => {
        const { c } = check(req), { page } = parse(z.object({ page: zPage }), req.query);
        return { table: c.table, title: c.title, text: c.text, ...checkRows(db(), c, page, 50), pageSize: 50, ...(c.fix ? { fix: { label: c.fix.label, text: c.fix.text } } : {}) };
    });
    app.post("/checks/:key/fix", async (req) => {
        const { c, s } = check(req), d = db();
        if (!c.fix)
            throw bad("These are corrected one at a time");
        const b = parse(z.object({ keys: z.array(z.string().max(300)).min(1, "Choose the records").max(MAX_BULK), reason: zReason }), req.body);
        const batch = randomUUID(), keys = [...new Set(b.keys)];
        let fixed = 0;
        d.tx(() => {
            for (const k of keys) {
                const row = rawRow(d, s, k);
                if (!stillWrong(d, c, row, s))
                    continue;
                if (changeRow(req, d, s, k, c.fix.set(row), {}, { reason: b.reason, batch, quiet: true }).edit)
                    fixed++;
            }
            if (fixed)
                auditBatch(req, s, "fix", { check: c.title, count: fixed, reason: b.reason });
        });
        return { fixed, batch };
    });
    app.get("/views", async (req) => {
        const closed = new Set(patientsClosed(req) ? patientTables() : []);
        return { rows: db().all("SELECT * FROM table_views WHERE user_id = ? OR shared = 1 ORDER BY name COLLATE NOCASE, id", [req.ctx.userId])
                .filter((v) => Object.hasOwn(TABLES, v.tbl) && !closed.has(v.tbl))
                .map((v) => ({ id: v.id, name: v.name, table: v.tbl, tableLabel: TABLES[v.tbl].label, shared: !!v.shared, mine: v.user_id === req.ctx.userId, state: JSON.parse(v.state) })) };
    });
    app.post("/views", async (req) => {
        const b = parse(z.object({ name: z.string({ error: "Name the view" }).trim().min(1, "Name the view").max(80), table: z.string().max(60), shared: z.boolean().default(false), state: z.record(z.string(), z.unknown()) }), req.body);
        const s = table(req, b.table), state = JSON.stringify(b.state);
        if (state.length > 20_000)
            throw bad("This view is too large to keep");
        const d = db(), old = d.get("SELECT id FROM table_views WHERE user_id = ? AND tbl = ? AND name = ? COLLATE NOCASE", [req.ctx.userId, s.t, b.name]);
        if (old) {
            d.run("UPDATE table_views SET shared = ?, state = ? WHERE id = ?", [b.shared ? 1 : 0, state, old.id]);
            return { id: old.id };
        }
        return { id: Number(d.run("INSERT INTO table_views(name, tbl, user_id, shared, state, created_at) VALUES (?,?,?,?,?,?)", [b.name, s.t, req.ctx.userId, b.shared ? 1 : 0, state, nowIso()]).lastId) };
    });
    app.delete("/views/:id", async (req) => {
        const id = parse(zId, req.params.id);
        if (!db().run(`DELETE FROM table_views WHERE id = ? AND (user_id = ? OR (shared = 1 AND ?))`, [id, req.ctx.userId, req.ctx.owner ? 1 : 0]).changes)
            throw notFound("View");
        return { ok: true };
    });
    app.post("/t/:t/export", async (req, reply) => {
        if (req.ctx.remote)
            throw new HttpError(403, "Tables are saved as files at the hospital only", { code: "remote" });
        const s = table(req), d = db();
        const b = parse(z.object({ ...zWhere, columns: z.array(z.string().max(60)).max(100).optional(), sort: zSort.optional() }), req.body ?? {});
        const n = countOf(d, s, b);
        if (n > MAX_CSV)
            throw bad(`More than ${MAX_CSV} records: narrow the filter first`);
        const all = columnsOf(d, s), cols = b.columns?.length ? b.columns.flatMap((c) => all.find((x) => x.name === c) ?? []) : all;
        const text = (c, v, l) => cell(l ?? c.options?.find((o) => o.value === v)?.label ?? (c.type === "bool" && v != null ? (v ? "Yes" : "No") : v));
        const lines = [cols.map((c) => cell(c.label)).join(",")];
        for (let page = 1; lines.length <= n; page++) {
            const r = query(d, s, b, b.sort, page, 20_000);
            for (const x of r.rows)
                lines.push(cols.map((c) => text(c, x.v[c.name], x.l[c.name])).join(","));
            if (r.rows.length < 20_000)
                break;
        }
        auditBatch(req, s, "export", { count: n });
        return reply.header("content-type", "text/csv; charset=utf-8").header("cache-control", "no-store")
            .header("content-disposition", `attachment; filename="${s.t}-${nowIso().slice(0, 10)}.csv"`).send(`\uFEFF${lines.join("\r\n")}\r\n`);
    });
    /** The hospital's administrator opens patients' tables to the owner's remote access for a time, or closes them. */
    app.post("/remote-patients", async (req) => {
        if (!req.ctx.owner || req.ctx.remote)
            throw new HttpError(403, "Only the hospital's administrator can do this, at the hospital");
        const b = parse(z.object({ hours: z.union([z.literal(0), z.literal(24), z.literal(168), z.literal(720)]), password: z.string().max(200).default("") }), req.body);
        if (b.hours) { // closing them needs no password
            const u = db().get("SELECT password_hash FROM users WHERE id = ?", [req.ctx.userId]);
            if (!throttledCheck("reauth", req.ip, req.ctx.username, () => !!u && verifyPassword(b.password, u.password_hash)))
                throw new HttpError(400, "Your password is wrong");
        }
        const until = b.hours ? toLocalIso(new Date(clockNow().getTime() + b.hours * 3600_000)) : null;
        setPatientsUntil(until);
        audit(req, "tables.remote_patients", "system", null, { until });
        return { patientsUntil: until };
    });
}
export { editView };
