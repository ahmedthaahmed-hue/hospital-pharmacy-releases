import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { keyPragma } from "./keys.js";
import { copyView, dropCopyView, tablesOf } from "./copy-view.js";
/** The request and answer's format: both sides must speak the same one (/api/sync/state says the main server's). */
export const DELTA_FORMAT = 1;
/** More changed rows, or bytes of them, than this: a full copy is as quick, and does not hold the PC's screens. */
export const MAX_ROWS = 20_000;
export const MAX_BYTES = 24 * 1024 * 1024;
/** A full copy at least this often, whatever the checksums say. */
export const FULL_COPY_EVERY_MS = 24 * 60 * 60_000;
/** The changes cannot be sent, or not be trusted: the PC takes a full copy instead. */
export class FullCopy extends Error {
    reason;
    fullCopy = true;
    constructor(reason) {
        super(`A full copy is needed: ${reason}`);
        this.reason = reason;
    }
}
/** A pharmacy PC's own tables, never compared: its queue, its sign-ins, its record of presses and of refused work. */
export const LOCAL_TABLES = ["outbox", "sent_ops", "sync_failures", "id_aliases", "sessions", "press_ids"];
/** Its own lines of schema_meta: which copy it holds, when it last took a whole one, whether its node.json is sealed. */
export const LOCAL_META = ["snapshot_revision", "snapshot_full_at", "node_secrets_sealed"];
const LOCAL_RULES = new Map([["schema_meta", { keep: `key NOT IN (${LOCAL_META.map((k) => `'${k}'`).join(",")})` }]]);
const q = (name) => `"${name.replace(/"/g, '""')}"`;
function shapesOf(c) {
    return tablesOf(c).filter((t) => !LOCAL_TABLES.includes(t)).map((name) => {
        const info = c.pragma(`table_xinfo(${q(name)})`).filter((x) => x.hidden === 0);
        return { name, cols: info.map((x) => ({ name: x.name, blob: /BLOB/i.test(x.type) || !x.type })),
            pk: info.filter((x) => x.pk > 0).sort((a, b) => a.pk - b.pk).map((x) => x.name) };
    });
}
const valueOf = (col, rule) => (rule?.set?.[col] ? `(${rule.set[col]})` : q(col));
const keepOf = (rule) => (rule?.keep !== undefined ? `(${rule.keep}) IS TRUE` : "1");
/** The rows of (lo, hi]; undefined: no limit on that side. A table without a primary key is one range. */
function within(s, lo, hi) {
    const k = s.pk.length ? q(s.pk[0]) : null, parts = [], args = [];
    if (k && lo !== undefined) {
        parts.push(`${k} > ?`);
        args.push(lo);
    }
    if (k && hi !== undefined) {
        parts.push(`${k} <= ?`);
        args.push(hi);
    }
    return { where: parts.join(" AND ") || "1", args };
}
/** Every value with its type (5 and 5.0 and '5' differ), in a fixed order. */
const rowJson = (s, rule) => `json_array(${s.cols.map((x) => {
    const v = valueOf(x.name, rule);
    return x.blob ? `CASE WHEN typeof(${v}) = 'blob' THEN 'blob:' || hex(${v}) ELSE ${v} END` : v;
}).join(", ")})`;
const digest = (b) => createHash("sha256").update(b).digest().subarray(0, 16);
/** Checksums of ranges of one table, read through its rule. */
function hasher(c, s, rule) {
    const stmts = new Map();
    const order = (s.pk.length ? s.pk : s.cols.map((x) => x.name)).map(q).join(", ");
    return (lo, hi) => {
        const w = within(s, lo, hi);
        let st = stmts.get(w.where);
        if (!st)
            stmts.set(w.where, st = c.prepare(`SELECT COUNT(*), CAST(json_group_array(${rowJson(s, rule)} ORDER BY ${order}) AS BLOB) FROM main.${q(s.name)} WHERE ${w.where} AND ${keepOf(rule)}`).raw());
        const [n, j] = st.get(...w.args);
        return { n, bytes: j.length, hash: digest(j) };
    };
}
/** The tables, indexes and triggers, word for word: both sides must have the same. */
export function schemaOf(c) {
    const all = c.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").raw().all();
    return digest(Buffer.from(JSON.stringify(all))).toString("hex");
}
/** Which life of the main server's database this is: a restore (generation.ts) or a move to a new PC starts another. */
export function originOf(c) {
    return JSON.stringify(c.prepare("SELECT key, value FROM schema_meta WHERE key IN ('db_generation', 'moved_at') ORDER BY key").raw().all());
}
/** A key that is NULL is in no range (SQLite allows one in a text primary key): such a table is never compared. */
function noNullKeys(c, s) {
    if (s.pk.length && c.prepare(`SELECT 1 FROM main.${q(s.name)} WHERE ${q(s.pk[0])} IS NULL LIMIT 1`).get())
        throw new FullCopy(`a row without a key in ${s.name}`);
}
/**
 * How many rows a range holds: about 8 KB of them where work happens (the newest rows of a table numbered in order,
 * all of a small table), so that one changed row does not send much; more in the old part of a big table, so that
 * there are never more than about 600 ranges to a table.
 */
function rangeSizes(c, s, keep) {
    const n = c.prepare(`SELECT COUNT(*) FROM main.${q(s.name)}`).pluck().get();
    const k = q(s.pk[0]);
    const avg = c.prepare(`SELECT AVG(LENGTH(j)) FROM (SELECT ${rowJson(s)} AS j FROM main.${q(s.name)} WHERE ${keep} ORDER BY ${k} DESC LIMIT 50)`).pluck().get();
    const fine = Math.min(64, Math.max(1, Math.round(8192 / Math.max(avg ?? 1, 1))));
    const coarse = Math.max(fine, Math.ceil(n / 512));
    const newest = c.prepare(`SELECT ${k} FROM main.${q(s.name)} WHERE ${keep} ORDER BY ${k} DESC LIMIT 1 OFFSET ?`).pluck().get(64 * fine);
    return { coarse, fine, fineFrom: typeof newest === "number" ? newest : undefined };
}
/** Pharmacy PC: its copy as ranges and checksums (read in one transaction, so that it is one moment's). */
export function describeCopy(c) {
    c.exec("BEGIN");
    try {
        const tables = {};
        for (const s of shapesOf(c)) {
            const rule = LOCAL_RULES.get(s.name), hash = hasher(c, s, rule), b = [], h = [];
            noNullKeys(c, s);
            let lo;
            if (s.pk.length) {
                const k = q(s.pk[0]), keep = keepOf(rule), size = rangeSizes(c, s, keep);
                const first = c.prepare(`SELECT ${k} FROM main.${q(s.name)} WHERE ${keep} ORDER BY ${k} LIMIT 1 OFFSET ?`).pluck();
                const next = c.prepare(`SELECT ${k} FROM main.${q(s.name)} WHERE ${k} > ? AND ${keep} ORDER BY ${k} LIMIT 1 OFFSET ?`).pluck();
                for (;;) {
                    const rows = size.fineFrom !== undefined && typeof lo === "number" && lo >= size.fineFrom ? size.fine : size.coarse;
                    const hi = (lo === undefined ? first.get(rows - 1) : next.get(lo, rows - 1));
                    if (hi === undefined)
                        break;
                    b.push(hi);
                    h.push(hash(lo, hi).hash);
                    lo = hi;
                }
            }
            h.push(hash(lo, undefined).hash); // the rest, and whatever the main server has beyond it
            tables[s.name] = { b, h: Buffer.concat(h).toString("base64") };
        }
        return { schema: schemaOf(c), origin: originOf(c), tables };
    }
    finally {
        c.exec("ROLLBACK");
    }
}
/* ---------------- the request, sealed ---------------- */
/**
 * The checksums say something about what they are of (a guesser could try a value), and a PC without a pinned
 * certificate talks plain HTTP: the request is encrypted and authenticated with a key made from the PC's sync key,
 * which only the two of them hold. The answer is an SQLite file under the sync key itself, exactly as the full copy is,
 * and carries the request's nonce back, so that an older answer cannot be played again.
 */
const requestKey = (syncKey) => Buffer.from(hkdfSync("sha256", Buffer.from(syncKey, "hex"), Buffer.alloc(0), "hps changes request 1", 32));
export function sealRequest(syncKey, r) {
    const iv = randomBytes(12), e = createCipheriv("aes-256-gcm", requestKey(syncKey), iv);
    const body = Buffer.concat([e.update(JSON.stringify(r), "utf8"), e.final()]);
    return Buffer.concat([iv, e.getAuthTag(), body]);
}
export function openRequest(syncKey, b) {
    const buf = Buffer.from(b.buffer, b.byteOffset, b.byteLength);
    if (buf.length < 29)
        throw new Error("Not a request for changes");
    const d = createDecipheriv("aes-256-gcm", requestKey(syncKey), buf.subarray(0, 12), { authTagLength: 16 });
    d.setAuthTag(buf.subarray(12, 28));
    return JSON.parse(Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString("utf8"));
}
/**
 * Writes into `out` the ranges of the PC's copy that differ from what a full copy made now would hold, with their rows.
 * `c` reads the live database, in one transaction. Throws FullCopy when the PC needs a full copy.
 */
export function buildDelta(c, plan, app, r, out, max = { rows: MAX_ROWS, bytes: MAX_BYTES }) {
    if (r.format !== DELTA_FORMAT)
        throw new FullCopy("another format");
    if (r.app !== app)
        throw new FullCopy(`this server runs ${app}, the PC ${r.app}`);
    if (typeof r.nonce !== "string" || !/^[0-9a-f]{32}$/.test(r.nonce))
        throw new FullCopy("a request without its number");
    rmSync(out, { force: true });
    c.exec(`ATTACH '${out.replace(/'/g, "''")}' AS hps_out KEY ${keyPragma(plan.syncKey)}`);
    let done = false;
    try {
        // (a scratch file: thrown away unless it is finished)
        c.pragma("hps_out.journal_mode = OFF");
        c.pragma("hps_out.synchronous = OFF");
        c.exec("BEGIN");
        if (schemaOf(c) !== r.schema)
            throw new FullCopy("another database schema");
        if (originOf(c) !== r.origin)
            throw new FullCopy("the main server's database was restored or moved");
        const shapes = shapesOf(c), view = copyView(c, plan);
        if (Object.keys(r.tables ?? {}).length !== shapes.length)
            throw new FullCopy("other tables");
        c.exec("CREATE TABLE hps_out.hps_meta(json TEXT); CREATE TABLE hps_out.hps_ranges(t TEXT, lo, hi, hash BLOB)");
        const note = c.prepare("INSERT INTO hps_out.hps_ranges(t, lo, hi, hash) VALUES (?,?,?,?)");
        const sum = { rows: 0, ranges: 0, bytes: 0 };
        for (const s of shapes) {
            const have = Object.hasOwn(r.tables, s.name) ? r.tables[s.name] : undefined;
            if (!have || !Array.isArray(have.b) || typeof have.h !== "string")
                throw new FullCopy(`no checksums of ${s.name}`);
            const sums = Buffer.from(have.h, "base64");
            if (sums.length !== 16 * (have.b.length + 1) || !have.b.every((k) => typeof k === "string" || Number.isSafeInteger(k)) || (!s.pk.length && have.b.length))
                throw new FullCopy(`the checksums of ${s.name} make no sense`);
            noNullKeys(c, s);
            const local = LOCAL_RULES.get(s.name), own = view.get(s.name);
            const rule = { set: own?.set, keep: [keepOf(own), keepOf(local)].join(" AND ") };
            const hash = hasher(c, s, rule);
            let made = false;
            for (let i = 0; i <= have.b.length; i++) {
                const lo = have.b[i - 1], hi = have.b[i], now = hash(lo, hi);
                if (now.hash.equals(sums.subarray(16 * i, 16 * i + 16)))
                    continue;
                sum.rows += now.n;
                sum.bytes += now.bytes;
                sum.ranges++;
                if (sum.rows > max.rows || sum.bytes > max.bytes)
                    throw new FullCopy("too much has changed");
                if (!made) {
                    c.exec(`CREATE TABLE hps_out.${q(`r_${s.name}`)}(${s.cols.map((_, j) => `c${j}`).join(", ")})`);
                    made = true;
                }
                const w = within(s, lo, hi);
                c.prepare(`INSERT INTO hps_out.${q(`r_${s.name}`)} SELECT ${s.cols.map((x) => valueOf(x.name, rule)).join(", ")} FROM main.${q(s.name)} WHERE ${w.where} AND ${keepOf(rule)}`).run(...w.args);
                note.run(s.name, lo ?? null, hi ?? null, now.hash);
            }
        }
        c.prepare("INSERT INTO hps_out.hps_meta(json) VALUES (?)").run(JSON.stringify({ format: DELTA_FORMAT, nonce: r.nonce, rows: sum.rows, ranges: sum.ranges }));
        dropCopyView(c);
        c.exec("COMMIT");
        done = true;
        return sum;
    }
    finally {
        if (!done && c.inTransaction)
            c.exec("ROLLBACK");
        c.exec("DETACH hps_out");
        if (!done)
            rmSync(out, { force: true });
    }
}
/* ---------------- pharmacy PC: putting them in ---------------- */
/**
 * Puts the changes into this PC's copy, in one transaction: power lost at any point leaves the copy as it was or as it
 * should be. Each range is emptied and filled with the main server's rows, then read back and compared with the main
 * server's checksum of it; the ranges not sent were equal already. `more` runs in the same transaction, at its end.
 * Throws, with nothing changed, when anything is not as it should be.
 */
export function applyDelta(d, file, nonce, more) {
    const c = d.raw;
    if (!d.key)
        throw new FullCopy("this PC's database is not encrypted");
    if (c.inTransaction)
        throw new Error("The changes cannot be put in inside another transaction");
    c.exec(`ATTACH '${file.replace(/'/g, "''")}' AS hps_delta KEY ${keyPragma(d.key)}`);
    const secure = c.pragma("main.secure_delete", { simple: true });
    // The rows are the main server's as they stand: nothing is worked out from them here (no cascades; no triggers, below).
    c.pragma("foreign_keys = OFF");
    // what leaves this copy (a patient of another pharmacy now) is overwritten in the file, not only unlinked
    c.pragma("main.secure_delete = ON");
    try {
        const meta = JSON.parse(String(c.prepare("SELECT json FROM hps_delta.hps_meta").pluck().get()));
        if (meta.format !== DELTA_FORMAT || meta.nonce !== nonce)
            throw new FullCopy("the answer is not to this PC's question");
        const ranges = c.prepare("SELECT t, lo, hi, hash FROM hps_delta.hps_ranges ORDER BY rowid").all();
        const shapes = new Map(shapesOf(c).map((s) => [s.name, s]));
        if (ranges.length !== meta.ranges || ranges.some((r) => !shapes.has(r.t)))
            throw new FullCopy("the changes are not whole");
        d.tx(() => {
            const tables = new Set(ranges.map((r) => r.t));
            const triggers = c.prepare("SELECT name, tbl_name, sql FROM main.sqlite_master WHERE type = 'trigger' ORDER BY rowid").all()
                .filter((t) => tables.has(t.tbl_name));
            for (const t of triggers)
                c.exec(`DROP TRIGGER main.${q(t.name)}`);
            // everything out first, then everything in: a unique value may have moved from one range to another
            for (const r of ranges) {
                const w = within(shapes.get(r.t), r.lo ?? undefined, r.hi ?? undefined);
                c.prepare(`DELETE FROM main.${q(r.t)} WHERE ${w.where} AND ${keepOf(LOCAL_RULES.get(r.t))}`).run(...w.args);
            }
            let rows = 0;
            for (const t of tables) {
                const s = shapes.get(t);
                rows += c.prepare(`INSERT INTO main.${q(t)}(${s.cols.map((x) => q(x.name)).join(", ")}) SELECT * FROM hps_delta.${q(`r_${t}`)}`).run().changes;
            }
            if (rows !== meta.rows)
                throw new FullCopy("rows are missing from the changes");
            for (const t of tables) {
                const hash = hasher(c, shapes.get(t), LOCAL_RULES.get(t));
                for (const r of ranges)
                    if (r.t === t && !hash(r.lo ?? undefined, r.hi ?? undefined).hash.equals(r.hash))
                        throw new FullCopy(`a checksum of ${t} does not match`);
            }
            for (const t of triggers)
                c.exec(t.sql);
            more?.();
        });
        return { rows: meta.rows, ranges: meta.ranges, bytes: 0 };
    }
    finally {
        c.pragma(`main.secure_delete = ${Number(secure) || 0}`);
        c.pragma("foreign_keys = ON");
        c.exec("DETACH hps_delta");
    }
}
