import { audit, bad, HttpError, notFound, zDate, zDateTime } from "../../lib/http.js";
import { asciiDigits, fold, foldLike } from "../../lib/fold.js";
import { parseNum } from "../../lib/num.js";
import { nowIso } from "../../lib/time.js";
import { SAFE_COLUMNS, SECRET } from "../data-io/export.js";
import { adjust, move } from "../stock/service.js";
import { allocateItemNo } from "../items/routes.js";
import { PATIENT_TABLES } from "../patients/unknown.js";
import { GROUPS, LABELS, LINKS, TABLES } from "./catalog.js";
const q = (s) => `"${s.replace(/"/g, '""')}"`;
const SEP = "~";
/** A table bigger than this is searched as typed, without folding spelling variants (each row would run through JavaScript). */
const BIG = 150_000;
/* ---------------- what a table is made of ---------------- */
const shapes = new WeakMap();
const fkCache = new WeakMap();
/** Every link between tables: the declared ones, and catalog.ts LINKS. */
function links(d) {
    let l = fkCache.get(d);
    if (!l) {
        l = [];
        for (const { name } of d.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"))
            for (const f of d.all(`PRAGMA foreign_key_list(${q(name)})`))
                l.push({ table: name, col: f.from, to: f.table, toCol: f.to ?? pkOf(d, f.table)[0], onDelete: f.on_delete });
        for (const [t, c, to] of LINKS)
            if (!l.some((x) => x.table === t && x.col === c))
                l.push({ table: t, col: c, to, toCol: "id", onDelete: "TEXT" });
        fkCache.set(d, l);
    }
    return l;
}
const pkOf = (d, t) => d.all(`PRAGMA table_info(${q(t)})`).filter((c) => c.pk).sort((a, b) => a.pk - b.pk).map((c) => c.name);
function typeOf(name, sql, def, isRef) {
    if (def.type)
        return def.type;
    if (def.options)
        return "enum";
    if (isRef)
        return "ref";
    if (/^(active|is_)/.test(name))
        return "bool";
    if (/(^|_)at$|_until$/.test(name) && /TEXT/i.test(sql))
        return "datetime";
    if (/(^|_)(on|date|from)$|^dob$/.test(name) && /TEXT/i.test(sql))
        return "date";
    return /INT/i.test(sql) ? "int" : /REAL|NUM/i.test(sql) ? "number" : "text";
}
const title = (name) => { const s = name.replace(/_id$/, "").replaceAll("_", " "); return s[0].toUpperCase() + s.slice(1); };
/** Columns whose text is the hospital's own, shown as it is and never translated. */
const ENGLISH_DATA = /^(kind|action|status|role|entity)$/;
/** The table as the screen may see it; 404 for one that is not in the catalogue. */
export function shape(d, t) {
    const def = Object.hasOwn(TABLES, t) ? TABLES[t] : undefined;
    if (!def)
        throw notFound("Table");
    let m = shapes.get(d);
    if (!m)
        shapes.set(d, m = new Map());
    let s = m.get(t);
    if (!s) {
        const info = d.all(`PRAGMA table_info(${q(t)})`);
        if (!info.length)
            throw notFound("Table");
        const fk = new Map(links(d).filter((l) => l.table === t && Object.hasOwn(TABLES, l.to)).map((l) => [l.col, l.to]));
        const cols = info.flatMap((c) => {
            const cd = def.cols?.[c.name] ?? {};
            if (cd.hide || (SECRET.test(c.name) && !SAFE_COLUMNS.has(`${t}.${c.name}`)))
                return [];
            const ref = cd.ref ?? (cd.type && cd.type !== "ref" ? undefined : fk.get(c.name));
            const type = typeOf(c.name, c.type, cd, !!ref);
            const editable = !!cd.edit && def.mode !== "read";
            return [{ name: c.name, label: cd.label ?? LABELS[c.name] ?? title(c.name), type, def: cd, nullable: !c.notnull && !c.pk, pk: c.pk, dflt: c.dflt_value,
                    required: !!cd.required || (!!c.notnull && c.dflt_value == null && type !== "bool"), editable, addable: !!def.add && (cd.add ?? editable), bulk: editable && !cd.noBulk,
                    ...(editable ? {} : { why: cd.why ?? (def.mode === "read" ? def.note : "Kept by the system") }), ...(ref ? { ref: { table: ref } } : {}),
                    data: type === "text" && !ENGLISH_DATA.test(c.name) || type === "long" || type === "ref" }];
        });
        const pk = info.filter((c) => c.pk).sort((a, b) => a.pk - b.pk).map((c) => c.name);
        s = { t, def, cols, by: new Map(cols.map((c) => [c.name, c])), pk, all: new Set(info.map((c) => c.name)) };
        m.set(t, s);
    }
    return s;
}
/** The columns as sent to the screen (lists that come from the database are read now). */
export const columnsOf = (d, s) => s.cols.map(({ def, nullable: _n, pk: _p, dflt: _d, ...c }) => ({ ...c,
    ...(def.options ? { options: typeof def.options === "function" ? def.options(d) : def.options } : {}) }));
export function tableInfo(d, t, locked) {
    const { def } = shape(d, t);
    const w = def.mode !== "read" && !locked;
    return { name: t, label: def.label, group: def.group, mode: def.mode, patients: !!def.patients,
        rows: locked ? null : d.get(`SELECT COUNT(*) n FROM ${q(t)}`).n,
        can: { edit: w, add: w && !!def.add, delete: w && !!def.delete, merge: w && !!def.merge, renumber: w && !!def.renumber },
        ...(def.note ? { note: def.note } : {}), ...(def.fixAt ? { fixAt: def.fixAt } : {}), ...(locked ? { locked: "remote" } : {}) };
}
/* ---------------- rows ---------------- */
export const keyOf = (s, r) => s.pk.map((c) => String(r[c])).join(SEP);
function keySql(s, key, a = "t") {
    const parts = s.pk.length === 1 ? [key] : key.split(SEP);
    if (parts.length !== s.pk.length)
        throw notFound("Record");
    return [s.pk.map((c) => `${a}.${q(c)} = ?`).join(" AND "), parts];
}
export function rawRow(d, s, key) {
    const [w, p] = keySql(s, key);
    const r = d.get(`SELECT * FROM ${q(s.t)} t WHERE ${w}`, p);
    if (!r)
        throw notFound("Record");
    return r;
}
const labelSql = (table, value) => `(SELECT ${TABLES[table].name} FROM ${q(table)} r WHERE r.${q(refPk(table))} = ${value})`;
/** The column a link to `table` holds (each linked table has one). */
const refPk = (table) => ({ item_barcodes: "code", dispense_types: "code", order_types: "code" }[table] ?? "id");
const selectList = (s) => [...s.cols.map((c) => `t.${q(c.name)} AS ${q(c.name)}`), ...s.pk.filter((p) => !s.by.has(p)).map((p) => `t.${q(p)} AS ${q(p)}`),
    ...s.cols.filter((c) => c.ref).map((c) => `${labelSql(c.ref.table, `t.${q(c.name)}`)} AS ${q(`~${c.name}`)}`)].join(", ");
function toRow(s, r) {
    const v = {}, l = {};
    for (const c of s.cols) {
        v[c.name] = r[c.name];
        const x = r[`~${c.name}`];
        if (x != null)
            l[c.name] = String(x);
    }
    return { key: keyOf(s, r), v, l };
}
export function rowOf(d, s, key) {
    const [w, p] = keySql(s, key);
    const r = d.get(`SELECT ${selectList(s)} FROM ${q(s.t)} t WHERE ${w}`, p);
    if (!r)
        throw notFound("Record");
    return toRow(s, r);
}
export const nameOf = (d, s, key) => {
    const [w, p] = keySql(s, key, "r");
    return String(d.get(`SELECT ${s.def.name} n FROM ${q(s.t)} r WHERE ${w}`, p)?.n ?? key);
};
const colOf = (s, name) => { const c = s.by.get(name); if (!c)
    throw bad("That column is not in this table"); return c; };
const isNumber = (t) => t === "number" || t === "int" || t === "bool";
/** A day typed against a date with a time covers the whole day. */
const endOfDay = (c, v) => (c.type === "datetime" && typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) ? `${v}T99` : v);
function filterVal(c, v) {
    if (v == null || v === "")
        throw bad(`Enter a value for ${c.label}`);
    if (!isNumber(c.type))
        return typeof v === "number" ? v : String(v).slice(0, 500);
    const n = typeof v === "boolean" ? Number(v) : parseNum(v);
    if (!Number.isFinite(n))
        throw bad(`${c.label}: enter a number`);
    return n;
}
function filterSql(s, f) {
    const c = colOf(s, f.col), x = `t.${q(c.name)}`;
    const shown = c.ref ? labelSql(c.ref.table, x) : x;
    switch (f.op) {
        case "empty": return [`(${x} IS NULL OR ${x} = '')`, []];
        case "filled": return [`(${x} IS NOT NULL AND ${x} <> '')`, []];
        case "contains": return [`hps_fold(${shown}) LIKE ? ESCAPE '\\'`, [foldLike(String(f.value ?? ""))]];
        case "starts": return [`hps_fold(${shown}) LIKE ? ESCAPE '\\'`, [foldLike(String(f.value ?? "")).slice(1)]];
        case "in": {
            const vs = (Array.isArray(f.value) ? f.value : [f.value]).slice(0, 500).map((v) => filterVal(c, v));
            return [`${x} IN (${vs.map(() => "?").join(",")})`, vs];
        }
        case "between": return [`(${x} >= ? AND ${x} <= ?)`, [filterVal(c, f.value), endOfDay(c, filterVal(c, f.value2))]];
    }
    const v = filterVal(c, f.value), day = endOfDay(c, v);
    switch (f.op) {
        case "eq": return day !== v ? [`(${x} >= ? AND ${x} <= ?)`, [v, day]] : [`${x} = ?`, [v]];
        case "ne": return day !== v ? [`(${x} IS NULL OR ${x} < ? OR ${x} > ?)`, [v, day]] : [`${x} IS NOT ?`, [v]];
        case "gt": return [`${x} > ?`, [day]];
        case "gte": return [`${x} >= ?`, [v]];
        case "lt": return [`${x} < ?`, [v]];
        default: return [`${x} <= ?`, [day]];
    }
}
function whereSql(d, s, w) {
    const parts = [], params = [];
    const add = ([sql, p]) => { parts.push(sql); params.push(...p); };
    for (const f of w.filters ?? [])
        add(filterSql(s, f));
    if (w.keys) {
        if (!w.keys.length)
            parts.push("0");
        else if (s.pk.length === 1)
            add([`t.${q(s.pk[0])} IN (SELECT value FROM json_each(?))`, [JSON.stringify(s.by.get(s.pk[0])?.type === "int" || /^(id)$/.test(s.pk[0]) && w.keys.every((k) => /^\d+$/.test(k)) && !textKey(d, s) ? w.keys.map(Number) : w.keys)]]);
        else {
            const k = w.keys.slice(0, 1000).map((x) => keySql(s, x));
            add([`(${k.map((x) => `(${x[0]})`).join(" OR ")})`, k.flatMap((x) => x[1])]);
        }
    }
    const text = (w.search ?? "").trim().slice(0, 200);
    if (text) {
        const big = d.get(`SELECT COUNT(*) n FROM ${q(s.t)}`).n > BIG;
        const like = foldLike(text), plain = `%${asciiDigits(text).replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
        const or = [];
        for (const c of s.cols) {
            const x = `t.${q(c.name)}`;
            if (c.ref) {
                const r = c.ref.table;
                or.push(`${x} IN (SELECT r.${q(refPk(r))} FROM ${q(r)} r WHERE hps_fold(${TABLES[r].name}) LIKE ? ESCAPE '\\')`, `${x} = ?`);
                params.push(like, text);
            }
            else if (c.type === "text" || c.type === "long") {
                or.push(big ? `${x} LIKE ? ESCAPE '\\'` : `hps_fold(${x}) LIKE ? ESCAPE '\\'`);
                params.push(big ? plain : like);
            }
            else if (c.pk && /^\d+$/.test(asciiDigits(text))) {
                or.push(`${x} = ?`);
                params.push(Number(asciiDigits(text)));
            }
        }
        // a link that is also a table of its own size (every dispense) is too slow to read for its names: catalogue-sized ones only
        parts.push(or.length ? `(${or.join(" OR ")})` : "0");
    }
    return [parts.length ? `WHERE ${parts.join(" AND ")}` : "", params];
}
const textKey = (d, s) => /TEXT/i.test(d.all(`PRAGMA table_info(${q(s.t)})`).find((c) => c.name === s.pk[0])?.type ?? "");
function orderSql(s, sort) {
    const list = (sort?.length ? sort : (s.def.sort ?? [[s.pk[0], "asc"]]).map(([col, dir]) => ({ col, dir }))).slice(0, 4).flatMap((o) => {
        const c = s.by.get(o.col);
        if (!c)
            return [];
        const x = c.ref ? labelSql(c.ref.table, `t.${q(c.name)}`) : `t.${q(c.name)}`;
        return [`${x}${isNumber(c.type) ? "" : " COLLATE NOCASE"} ${o.dir === "desc" ? "DESC" : "ASC"}`];
    });
    return `ORDER BY ${[...list, ...s.pk.map((p) => `t.${q(p)}`)].join(", ")}`;
}
export function query(d, s, w, sort, page, pageSize) {
    const [where, p] = whereSql(d, s, w);
    const total = d.get(`SELECT COUNT(*) n FROM ${q(s.t)} t ${where}`, p).n;
    const last = Math.max(1, Math.ceil(total / pageSize)), at = Math.min(page, last);
    const rows = d.all(`SELECT ${selectList(s)} FROM ${q(s.t)} t ${where} ${orderSql(s, sort)} LIMIT ? OFFSET ?`, [...p, pageSize, (at - 1) * pageSize]);
    return { total, page: at, pageSize, rows: rows.map((r) => toRow(s, r)) };
}
/** The keys a filter finds, at most `max` + 1 of them. */
export function keysOf(d, s, w, max) {
    const [where, p] = whereSql(d, s, w);
    return d.all(`SELECT ${s.pk.map((c) => `t.${q(c)}`).join(", ")} FROM ${q(s.t)} t ${where} ${orderSql(s)} LIMIT ?`, [...p, max + 1]).map((r) => keyOf(s, r));
}
export const countOf = (d, s, w) => { const [where, p] = whereSql(d, s, w); return d.get(`SELECT COUNT(*) n FROM ${q(s.t)} t ${where}`, p).n; };
/** The values to choose from: the linked table's records, or what the column already holds. */
export function options(d, s, col, text) {
    const c = colOf(s, col), LIMIT = 40, like = foldLike(text);
    if (c.ref) {
        const r = c.ref.table, sh = shape(d, r), pk = q(refPk(r)), active = sh.all.has("active") ? "r.active DESC, " : "";
        const rows = d.all(`SELECT r.${pk} value, ${TABLES[r].name} label FROM ${q(r)} r
      WHERE ? = '' OR hps_fold(${TABLES[r].name}) LIKE ? ESCAPE '\\' OR r.${pk} = ? ORDER BY ${active}label COLLATE NOCASE LIMIT ?`, [text, like, text, LIMIT + 1]);
        return { rows: rows.slice(0, LIMIT).map((x) => ({ value: x.value, label: String(x.label ?? x.value) })), more: rows.length > LIMIT };
    }
    if (c.type !== "text" && c.type !== "enum")
        return { rows: [], more: false };
    const rows = d.all(`SELECT t.${q(c.name)} value FROM ${q(s.t)} t WHERE t.${q(c.name)} <> '' AND (? = '' OR hps_fold(t.${q(c.name)}) LIKE ? ESCAPE '\\')
    GROUP BY 1 ORDER BY COUNT(*) DESC, 1 LIMIT ?`, [text, like, LIMIT + 1]);
    return { rows: rows.slice(0, LIMIT).map((x) => ({ value: x.value, label: String(x.value) })), more: rows.length > LIMIT };
}
export function summary(d, s, w, by, byDate, measures) {
    const [where, p] = whereSql(d, s, w), LIMIT = 500;
    const c = by ? colOf(s, by) : null, x = c && `t.${q(c.name)}`;
    const group = !c ? "NULL" : byDate && (c.type === "date" || c.type === "datetime") ? `substr(${x}, 1, ${{ day: 10, month: 7, year: 4 }[byDate]})` : x;
    const ms = measures.map((m) => {
        if (m.fn === "count")
            return "COUNT(*)";
        const col = colOf(s, m.col ?? "");
        if (!isNumber(col.type) && !((m.fn === "min" || m.fn === "max") && /^date/.test(col.type)))
            throw bad(`${col.label} is not a number`);
        return `${{ sum: "ROUND(SUM", avg: "ROUND(AVG", min: "(MIN", max: "(MAX" }[m.fn]}(t.${q(col.name)})${m.fn === "sum" || m.fn === "avg" ? ", 3" : ""})`;
    });
    const rows = d.all(`SELECT ${group} AS k, ${ms.map((m, i) => `${m} AS m${i}`).join(", ")} FROM ${q(s.t)} t ${where} GROUP BY 1 ORDER BY ${byDate ? "1 DESC" : "2 DESC, 1"} LIMIT ?`, [...p, LIMIT + 1]);
    const opts = c?.def.options ? (typeof c.def.options === "function" ? c.def.options(d) : c.def.options) : null;
    const label = (k) => (k == null || k === "" ? "" : c?.ref ? String(d.get(`SELECT ${labelSql(c.ref.table, "?")} n`, [k])?.n ?? k) : opts?.find((o) => o.value === k)?.label ?? String(k));
    return { rows: rows.slice(0, LIMIT).map((r) => ({ key: r.k == null ? "" : String(r.k), label: label(r.k), values: ms.map((_, i) => r[`m${i}`]) })), more: rows.length > LIMIT };
}
/** The tables whose records point to this one. */
export const relatedOf = (d, t) => links(d).filter((l) => l.to === t && Object.hasOwn(TABLES, l.table) && shape(d, l.table).by.has(l.col))
    .map((l) => ({ table: l.table, label: TABLES[l.table].label, column: l.col, columnLabel: shape(d, l.table).by.get(l.col).label }));
export function relatedCounts(d, s, key) {
    if (s.pk.length !== 1)
        return [];
    return relatedOf(d, s.t).map((r) => ({ ...r, count: d.get(`SELECT COUNT(*) n FROM ${q(r.table)} WHERE ${q(r.column)} = ?`, [key]).n })).filter((r) => r.count > 0);
}
/* ---------------- changing ---------------- */
/** A typed value as the column keeps it; what cannot be is refused with the column's name. */
export function coerce(d, c, v) {
    const empty = v == null || (typeof v === "string" && v.trim() === "");
    if (empty) {
        if (c.required || !c.nullable)
            throw bad(`${c.label} cannot be empty`);
        return null;
    }
    if (typeof v === "object" || (typeof v === "boolean" && c.type !== "bool"))
        throw bad(`${c.label} is not valid`);
    switch (c.type) {
        case "bool": {
            const b = v === true || v === 1 || v === "1" ? 1 : v === false || v === 0 || v === "0" ? 0 : null;
            if (b == null)
                throw bad(`${c.label}: choose yes or no`);
            return b;
        }
        case "number":
        case "int": {
            // read as everywhere else a number is typed (lib/num.ts): 0,5 and Arabic digits; "1,000" is not guessed at
            const n = parseNum(v);
            if (!Number.isFinite(n))
                throw bad(`${c.label}: enter a number`);
            if (c.type === "int" && !Number.isInteger(n))
                throw bad(`${c.label}: enter a whole number`);
            if (c.def.min != null && n < c.def.min)
                throw bad(`${c.label} must be at least ${Number(c.def.min.toPrecision(3))}`);
            if (c.def.max != null && n > c.def.max)
                throw bad(`${c.label} must be at most ${c.def.max}`);
            return c.type === "int" ? n : Number(n.toFixed(6));
        }
        case "date": {
            const s = asciiDigits(String(v).trim());
            if (!zDate.safeParse(s).success)
                throw bad(`${c.label}: enter a real date`);
            return s;
        }
        case "datetime": {
            const s = asciiDigits(String(v).trim());
            if (!zDateTime.safeParse(s).success)
                throw bad(`${c.label}: enter a date and time`);
            return s;
        }
        case "time": {
            const m = /^(\d{1,2}):(\d{2})$/.exec(asciiDigits(String(v).trim()));
            if (!m || +m[1] > 23 || +m[2] > 59)
                throw bad(`${c.label}: enter a time (00:00 to 23:59)`);
            return `${m[1].padStart(2, "0")}:${m[2]}`;
        }
        case "enum": {
            const list = typeof c.def.options === "function" ? c.def.options(d) : c.def.options ?? [];
            const o = list.find((x) => String(x.value) === String(v));
            if (!o)
                throw bad(`${c.label}: choose one of the list`);
            return o.value;
        }
        case "ref": {
            const r = c.ref.table, pk = refPk(r);
            const x = d.get(`SELECT ${q(pk)} k FROM ${q(r)} WHERE ${q(pk)} = ?`, [v]);
            if (!x)
                throw bad(`${c.label}: choose one of the list`);
            return x.k;
        }
        default: {
            const s = String(v).replace(/\u0000/g, "").trim(), max = c.def.maxLen ?? (c.type === "long" ? 4000 : 500);
            if (s.length > max)
                throw bad(`${c.label} is too long (at most ${max} characters)`);
            return s;
        }
    }
}
export const same = (a, b) => {
    const e = (x) => (x == null || x === "" ? null : x);
    const x = e(a), y = e(b);
    if (x == null || y == null)
        return x === y;
    if (typeof x === "number" || typeof y === "number")
        return Math.abs(Number(x) - Number(y)) < 1e-6;
    return x === y;
};
const show = (d, c, v) => {
    if (v == null)
        return undefined;
    if (c.ref)
        return String(d.get(`SELECT ${labelSql(c.ref.table, "?")} n`, [v])?.n ?? v);
    const list = c.def.options ? (typeof c.def.options === "function" ? c.def.options(d) : c.def.options) : null;
    return list?.find((o) => o.value === v)?.label;
};
/** A table's name in the audit log: one that can name a patient says so, which keeps its lines out of the owner's log. */
const entityOf = (s) => (s.def.patients ? `patient-table:${s.t}` : `table:${s.t}`);
export function record(req, d, s, x) {
    const id = d.run(`INSERT INTO table_edits(at, user_id, remote, tbl, record, name, action, changes, undo, reason, batch, undo_of) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, [nowIso(), req.ctx.userId, req.ctx.remote ? 1 : 0, s.t, x.key, x.name.slice(0, 300), x.action, JSON.stringify(x.changes), x.undo === undefined ? null : JSON.stringify(x.undo),
        x.reason ?? null, x.batch ?? null, x.undoOf ?? null]).lastId;
    if (!x.quiet)
        audit(req, `tables.${x.undoOf ? "undo" : x.action}`, entityOf(s), x.key, { table: s.def.label, name: x.name,
            changes: x.changes.slice(0, 40).map((c) => ({ field: c.label, from: c.bl ?? c.b, to: c.al ?? c.a })), ...(x.reason ? { reason: x.reason } : {}) });
    return Number(id);
}
export function auditBatch(req, s, action, details) {
    audit(req, `tables.${action}`, entityOf(s), null, { table: s.def.label, ...details });
}
/** What the database itself refuses, in words. */
function friendly(e) {
    const m = String(e?.message ?? "");
    if (/UNIQUE|PRIMARY KEY/.test(m))
        throw new HttpError(409, "Another record already has this: two cannot be the same here", { code: "duplicate" });
    if (/CHECK constraint/.test(m))
        throw bad("This value is not allowed here");
    if (/NOT NULL/.test(m))
        throw bad("A needed field is empty");
    if (/FOREIGN KEY/.test(m))
        throw new HttpError(409, "Other records use this one", { code: "in_use" });
    throw e;
}
/** Changes some columns of one row. `was`: what the screen showed; a value changed by someone else meanwhile is not overwritten. */
export function changeRow(req, d, s, key, set, was, how) {
    return d.tx(() => {
        if (s.def.mode === "read")
            throw new HttpError(403, s.def.note ?? "This table is not changed here", { code: "read_only" });
        const before = rawRow(d, s, key), next = { ...before }, warnings = [];
        const cols = Object.keys(set).map((k) => colOf(s, k));
        for (const c of cols)
            if (!c.editable)
                throw new HttpError(403, `${c.label}: ${c.why ?? "not changed here"}`, { code: "not_editable" });
        const moved = Object.keys(was).filter((k) => s.by.has(k) && !same(before[k], was[k]));
        if (moved.length)
            throw new HttpError(409, "Someone changed this record meanwhile: check what it says now", { code: "changed", now: Object.fromEntries(moved.map((k) => [k, before[k]])) });
        for (const c of cols)
            next[c.name] = coerce(d, c, set[c.name]);
        const changed = new Set(cols.map((c) => c.name).filter((k) => !same(before[k], next[k])));
        if (!changed.size)
            return { edit: null, warnings, name: nameOf(d, s, key), changes: [] };
        const cx = { d, before, after: next, changed, undo: how.undoOf != null, warn: (t) => warnings.push(t) };
        s.def.check?.(cx);
        const changes = cols.filter((c) => changed.has(c.name)).map((c) => {
            const bl = show(d, c, before[c.name]), al = show(d, c, next[c.name]);
            return { col: c.name, label: c.label, b: before[c.name], a: next[c.name], ...(bl !== undefined ? { bl } : {}), ...(al !== undefined ? { al } : {}) };
        });
        const direct = [...changed].filter((k) => !(s.t === "batches" && k === "qty"));
        try {
            if (s.t === "batches" && changed.has("qty")) {
                // stock never changes without its line in the stock record (core rule): the same adjustment as on the Stock screen
                const reason = (how.reason ?? "").trim();
                if (reason.length < 3)
                    throw new HttpError(400, "Say why the quantity changes: it goes into the stock record", { code: "reason" });
                const less = Number(next.qty) < Number(before.qty);
                adjust(d, Number(before.id), Number(next.qty), Number(before.qty), reason, req.ctx.userId, less ? "other" : null);
            }
            if (direct.length)
                d.run(`UPDATE ${q(s.t)} AS t SET ${direct.map((k) => `${q(k)} = ?`).join(", ")}${s.all.has("updated_at") ? ", updated_at = ?" : ""} WHERE ${keySql(s, key)[0]}`, [...direct.map((k) => next[k]), ...(s.all.has("updated_at") ? [nowIso()] : []), ...keySql(s, key)[1]]);
            s.def.after?.(cx);
        }
        catch (e) {
            friendly(e);
        }
        const name = nameOf(d, s, key);
        const edit = record(req, d, s, { key, name, action: "update", changes, ...how });
        return { edit, warnings, name, changes };
    });
}
/** A new record. */
export function addRow(req, d, s, set, how) {
    if (!s.def.add || s.def.mode === "read")
        throw new HttpError(403, s.def.note ?? "Records are not added here", { code: "read_only" });
    return d.tx(() => {
        const row = {}, warnings = [];
        for (const k of Object.keys(set))
            if (!colOf(s, k).addable)
                throw new HttpError(403, `${colOf(s, k).label}: ${colOf(s, k).why ?? "not set here"}`, { code: "not_editable" });
        for (const c of s.cols)
            if (c.addable) {
                const given = set[c.name] !== undefined && set[c.name] !== null && set[c.name] !== "";
                if (given || (c.required && c.dflt == null))
                    row[c.name] = coerce(d, c, set[c.name]);
            }
        if (s.t === "items")
            Object.assign(row, { id: allocateItemNo().id, item_no: allocateItemNo().itemNo });
        const now = nowIso();
        for (const [k, v] of [["created_at", now], ["updated_at", now], ["created_by", req.ctx.userId]])
            if (s.all.has(k))
                row[k] = v;
        // what the table fills in by itself is known to the checks too
        const after = { ...Object.fromEntries(s.cols.map((c) => [c.name, c.dflt == null ? null : /^-?[\d.]+$/.test(c.dflt) ? Number(c.dflt) : c.dflt.replace(/^'|'$/g, "")])), ...row };
        const changed = new Set(Object.keys(row));
        const cx = { d, before: null, after, changed, undo: false, warn: (t) => warnings.push(t) };
        s.def.check?.(cx);
        for (const k of Object.keys(row))
            row[k] = after[k];
        try {
            const r = d.run(`INSERT INTO ${q(s.t)}(${Object.keys(row).map(q).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`, Object.values(row));
            if (s.pk.length === 1 && row[s.pk[0]] == null)
                row[s.pk[0]] = after[s.pk[0]] = Number(r.lastId);
            s.def.after?.(cx);
        }
        catch (e) {
            friendly(e);
        }
        const key = keyOf(s, row), name = nameOf(d, s, key);
        const changes = s.cols.filter((c) => c.addable && row[c.name] != null).map((c) => { const al = show(d, c, row[c.name]); return { col: c.name, label: c.label, b: null, a: row[c.name], ...(al !== undefined ? { al } : {}) }; });
        return { key, name, warnings, edit: record(req, d, s, { key, name, action: "insert", changes, ...how }) };
    });
}
/** Where a record is used (what stops it being deleted): not its own parts, which go with it. */
export function usesOf(d, s, key) {
    const out = [];
    const n = (table, column, sql, p) => { const count = d.get(sql, p).n; if (count)
        out.push({ table, label: Object.hasOwn(TABLES, table) ? TABLES[table].label : "Other records", column, count }); };
    if (s.pk.length === 1)
        for (const l of links(d))
            if (l.to === s.t && l.onDelete !== "CASCADE")
                n(l.table, l.col, `SELECT COUNT(*) n FROM ${q(l.table)} WHERE ${q(l.col)} = ?`, [key]);
    if (s.t === "departments" || s.t === "items")
        n("his_maps", "target", "SELECT COUNT(*) n FROM his_maps WHERE kind = ? AND target = ?", [s.t === "items" ? "item" : "department", key]);
    if (s.t === "patient_statuses")
        n("patients", "status", "SELECT COUNT(*) n FROM patients WHERE status = (SELECT name FROM patient_statuses WHERE id = ?)", [key]);
    return out;
}
/** The rows a delete takes with it (a template's lines), deepest last. */
function partsOf(d, t, row) {
    return links(d).filter((l) => l.to === t && l.onDelete === "CASCADE" && row[l.toCol] != null)
        .flatMap((l) => d.all(`SELECT * FROM ${q(l.table)} WHERE ${q(l.col)} = ?`, [row[l.toCol]]).flatMap((r) => [{ t: l.table, row: r }, ...partsOf(d, l.table, r)]));
}
export function deleteRow(req, d, s, key, how) {
    if (!s.def.delete || s.def.mode === "read")
        throw new HttpError(403, s.def.note ?? "Records are not deleted here", { code: "read_only" });
    return d.tx(() => {
        const row = rawRow(d, s, key), name = nameOf(d, s, key), uses = usesOf(d, s, key);
        if (uses.length)
            throw new HttpError(409, `${name} is used by other records, so it cannot be deleted`, { code: "in_use", key, name, uses });
        const rows = [{ t: s.t, row }, ...partsOf(d, s.t, row)];
        try {
            d.run(`DELETE FROM ${q(s.t)} AS t WHERE ${keySql(s, key)[0]}`, keySql(s, key)[1]);
        }
        catch (e) {
            friendly(e);
        }
        if (s.t === "patient_allergies")
            s.def.after?.({ d, before: row, after: row, changed: new Set(), undo: false, warn: () => undefined });
        const changes = s.cols.filter((c) => row[c.name] != null && c.name !== "id").map((c) => { const bl = show(d, c, row[c.name]); return { col: c.name, label: c.label, b: row[c.name], a: null, ...(bl !== undefined ? { bl } : {}) }; });
        return record(req, d, s, { key, name, action: "delete", changes, undo: { rows }, ...how });
    });
}
/** Two records that are one: everything that points to `from` points to `into`, and `from` goes. */
export function mergeRows(req, d, s, from, into, how) {
    if (!s.def.merge)
        throw new HttpError(403, "These records are not merged here", { code: "read_only" });
    if (from === into)
        throw bad("Choose two different records");
    return d.tx(() => {
        const a = rawRow(d, s, from), b = rawRow(d, s, into), name = nameOf(d, s, from), intoName = nameOf(d, s, into);
        const change = { col: s.pk[0], label: "Merged into", b: from, a: into, bl: name, al: intoName };
        if (s.t === "batches")
            return mergeBatches(req, d, s, a, b, change, how);
        const moved = [];
        for (const l of links(d))
            if (l.to === s.t) {
                const pk = pkOf(d, l.table);
                const keys = d.all(`SELECT ${pk.map(q).join(", ")} FROM ${q(l.table)} WHERE ${q(l.col)} = ?`, [from]).map((r) => pk.map((c) => String(r[c])).join(SEP));
                if (!keys.length)
                    continue;
                try {
                    d.run(`UPDATE ${q(l.table)} SET ${q(l.col)} = ? WHERE ${q(l.col)} = ?`, [b[s.pk[0]], a[s.pk[0]]]);
                }
                catch (e) {
                    friendly(e);
                }
                moved.push({ t: l.table, col: l.col, keys });
            }
        let maps = [];
        if (s.t === "departments") {
            maps = d.all("SELECT code FROM his_maps WHERE kind = 'department' AND target = ?", [from]).map((r) => r.code);
            d.run("UPDATE his_maps SET target = ? WHERE kind = 'department' AND target = ?", [into, from]);
        }
        d.run(`DELETE FROM ${q(s.t)} WHERE ${q(s.pk[0])} = ?`, [from]);
        const edit = record(req, d, s, { key: from, name, action: "merge", changes: [change], undo: { rows: [{ t: s.t, row: a }], into, moved, maps }, ...how });
        return { edit, moved: moved.map((m) => ({ label: Object.hasOwn(TABLES, m.t) ? TABLES[m.t].label : "Other records", count: m.keys.length })) };
    });
}
/** Two batches: the quantity moves, with a line in the stock record on each side; the emptied batch stays, for its history. */
function mergeBatches(req, d, s, a, b, change, how) {
    if (a.item_id !== b.item_id || a.location_id !== b.location_id)
        throw bad("Only two batches of the same item in the same pharmacy can be merged");
    if (a.is_placeholder || b.is_placeholder)
        throw bad("Temporary stock is not corrected by hand: use the temporary stock tab in Stock");
    const hold = (r) => d.get("SELECT 1 FROM batch_holds WHERE active = 1 AND item_id = ? AND batch_no = ? COLLATE NOCASE AND (location_id IS NULL OR location_id = ?)", [r.item_id, r.batch_no, r.location_id]);
    if (hold(a) || hold(b))
        throw bad("One of these batches is on hold or recalled: release the hold first");
    const qty = Number(a.qty), reason = (how.reason ?? "").trim();
    if (reason.length < 3)
        throw new HttpError(400, "Say why: it goes into the stock record", { code: "reason" });
    if (!(qty > 0))
        throw bad("The batch to merge is empty: there is nothing to move");
    shift(req, d, a, b, qty, reason);
    return { edit: record(req, d, s, { key: String(a.id), name: String(a.batch_no), action: "merge", changes: [change], undo: { qty, from: a.id, into: b.id }, ...how }), moved: [{ label: "Quantity", count: qty }] };
}
function shift(req, d, a, b, qty, reason) {
    move(d, Number(a.id), "adjust", -qty, req.ctx.userId, `${reason} (to batch ${b.batch_no})`, undefined, null, "other");
    move(d, Number(b.id), "adjust", qty, req.ctx.userId, `${reason} (from batch ${a.batch_no})`);
}
const EDIT_SELECT = `SELECT e.*, u.display_name AS "user", w.display_name AS "undoneBy", CASE WHEN e.batch IS NOT NULL THEN (SELECT COUNT(*) FROM table_edits x WHERE x.batch = e.batch) END AS size
  FROM table_edits e LEFT JOIN users u ON u.id = e.user_id LEFT JOIN users w ON w.id = e.undone_by`;
/** A stopped order goes on again by an undo only soon after: later its safety checks are out of date. */
const ORDER_UNDO_HOURS = 24;
const undoable = (e) => !e.undone_at && e.undo_of == null && !(e.action === "renumber" && JSON.parse(e.undo ?? "{}").merged);
export const editView = (e) => ({ id: e.id, at: e.at, user: e.user ?? "", remote: !!e.remote, table: e.tbl, tableLabel: TABLES[e.tbl]?.label ?? e.tbl, key: e.record, name: e.name, action: e.action,
    changes: JSON.parse(e.changes).map((c) => ({ col: c.col, label: c.label, before: c.bl ?? c.b, after: c.al ?? c.a })), reason: e.reason, batch: e.batch, batchSize: e.size,
    undo: e.undo_of != null, undone: e.undone_at ? { at: e.undone_at, user: e.undoneBy ?? "" } : null, undoable: undoable(e) });
export function history(d, f, page, size = 50) {
    const w = [], p = [];
    if (f.table) {
        w.push("e.tbl = ?");
        p.push(f.table);
    }
    if (f.key) {
        w.push("e.record = ?");
        p.push(f.key);
    }
    if (f.closed.length) {
        w.push(`e.tbl NOT IN (${f.closed.map(() => "?").join(",")})`);
        p.push(...f.closed);
    }
    const where = w.length ? `WHERE ${w.join(" AND ")}` : "";
    return { total: d.get(`SELECT COUNT(*) n FROM table_edits e ${where}`, p).n, page, pageSize: size,
        rows: d.all(`${EDIT_SELECT} ${where} ORDER BY e.id DESC LIMIT ? OFFSET ?`, [...p, size, (page - 1) * size]).map(editView) };
}
export const editsOf = (d, what) => d.all(`${EDIT_SELECT} WHERE ${what.batch ? "e.batch = ?" : "e.id = ?"} ORDER BY e.id DESC`, [what.batch ?? what.edit ?? 0]);
const since = () => new HttpError(409, "It was changed again since: undo the later change first, or correct it by hand", { code: "changed_since" });
/** Puts back what the changes did, last first, all or none. */
export function undo(req, d, edits, renumber) {
    const open = edits.filter((e) => !e.undone_at);
    if (!edits.length)
        throw notFound("Change");
    if (!open.length)
        throw new HttpError(409, "This was undone already", { code: "undone" });
    if (open.some((e) => !undoable(e)))
        throw new HttpError(409, "This change cannot be undone here", { code: "not_undoable" });
    return d.tx(() => {
        for (const e of open) {
            const s = shape(d, e.tbl), changes = JSON.parse(e.changes), u = JSON.parse(e.undo ?? "{}");
            const how = { reason: "Undone", undoOf: e.id, quiet: open.length > 1 };
            if (e.action === "update") {
                if (e.tbl === "medication_orders" && changes.some((c) => c.col === "status" && c.b === "active") && Date.parse(nowIso()) - Date.parse(e.at) > ORDER_UNDO_HOURS * 3600_000)
                    throw new HttpError(409, "The order was stopped more than a day ago: make it active in Ward dispensing, where its safety checks run", { code: "not_undoable" });
                try {
                    changeRow(req, d, s, e.record, Object.fromEntries(changes.map((c) => [c.col, c.b])), Object.fromEntries(changes.map((c) => [c.col, c.a])), how);
                }
                catch (x) {
                    if (x instanceof HttpError && (x.details?.code === "changed" || x.status === 404))
                        throw since();
                    throw x;
                }
            }
            else if (e.action === "insert") {
                const now = d.get(`SELECT * FROM ${q(s.t)} t WHERE ${keySql(s, e.record)[0]}`, keySql(s, e.record)[1]);
                if (!now || changes.some((c) => !same(now[c.col], c.a)))
                    throw since();
                deleteRow(req, d, s, e.record, how);
            }
            else if (e.action === "delete") {
                putBack(d, u.rows);
                if (s.t === "patient_allergies")
                    s.def.after?.({ d, before: null, after: u.rows[0].row, changed: new Set(), undo: true, warn: () => undefined });
                record(req, d, s, { key: e.record, name: e.name, action: "insert", changes: changes.map((c) => ({ col: c.col, label: c.label, b: null, a: c.b, ...(c.bl !== undefined ? { al: c.bl } : {}) })), ...how });
            }
            else if (e.action === "merge" && e.tbl === "batches") {
                const a = rawRow(d, s, String(u.from)), b = rawRow(d, s, String(u.into));
                if (Number(b.qty) < u.qty)
                    throw since();
                shift(req, d, b, a, u.qty, "Merge undone");
                record(req, d, s, { key: e.record, name: e.name, action: "merge", changes: changes.map(flip), ...how });
            }
            else if (e.action === "merge") {
                putBack(d, u.rows);
                for (const m of u.moved) {
                    const pk = pkOf(d, m.t);
                    for (const k of m.keys)
                        d.run(`UPDATE ${q(m.t)} SET ${q(m.col)} = ? WHERE ${q(m.col)} = ? AND ${pk.map((c) => `${q(c)} = ?`).join(" AND ")}`, [e.record, u.into, ...(pk.length === 1 ? [k] : k.split(SEP))]);
                }
                for (const code of (u.maps ?? []))
                    d.run("UPDATE his_maps SET target = ? WHERE kind = 'department' AND code = ? AND target = ?", [e.record, code, u.into]);
                record(req, d, s, { key: e.record, name: e.name, action: "merge", changes: changes.map(flip), ...how });
            }
            else if (e.action === "renumber")
                renumber(e, how);
            d.run("UPDATE table_edits SET undone_at = ?, undone_by = ? WHERE id = ?", [nowIso(), req.ctx.userId, e.id]);
        }
        if (open.length > 1)
            auditBatch(req, shape(d, open[0].tbl), "undo", { count: open.length });
        return open.length;
    });
}
const flip = (c) => ({ col: c.col, label: c.label, b: c.a, a: c.b, ...(c.al !== undefined ? { bl: c.al } : {}), ...(c.bl !== undefined ? { al: c.bl } : {}) });
function putBack(d, rows) {
    try {
        for (const { t, row } of rows) {
            const have = new Set(d.all(`PRAGMA table_info(${q(t)})`).map((c) => c.name)), cols = Object.keys(row).filter((k) => have.has(k));
            d.run(`INSERT INTO ${q(t)}(${cols.map(q).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`, cols.map((k) => row[k]));
        }
    }
    catch (e) {
        if (/UNIQUE|PRIMARY|FOREIGN/.test(String(e.message)))
            throw since();
        throw e;
    }
}
export const patientTables = () => Object.keys(TABLES).filter((t) => TABLES[t].patients);
export { GROUPS, PATIENT_TABLES, fold };
