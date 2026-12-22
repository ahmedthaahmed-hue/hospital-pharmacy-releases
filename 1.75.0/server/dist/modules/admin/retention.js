// (1.74) Retention on the main server (docs/PLATFORM.md → Retention). Five years of a hospital's work reached 1.45 GB,
// about 3.6 GB with real daily-run payloads, with nothing ever let go. Once a night, while nobody works:
//   - daily-run labels: a run keeps its labels (the data of every label it printed, ~170 KB a run, for a reprint) for
//     retention.run_labels_days (90); its summary (what it gave each patient) stays for ever;
//   - the audit log: rows older than retention.audit_years (2) go to a compressed, encrypted archive in the backups
//     folder, a file a month (audit-YYYY-MM.hpsarchive), readable from Admin → Audit → Open an archive. Rows about a
//     patient stay in the database: a patient's stays and the safety checks read them;
//   - an occasional VACUUM (below).
// Never touched: dispensing, stock movements, the controlled register and any other clinical record.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statfsSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { db } from "../../db/index.js";
import { settingNum } from "../../core/settings.js";
import { addDays, toLocalIso } from "../../lib/time.js";
import { backupDir } from "./backup.js";
import { nodeConfig } from "../../platform/node-config.js";
import { quietForMs } from "../../platform/updater.js";
import { runWorker } from "../../platform/workers.js";
const yieldNow = () => new Promise((r) => setImmediate(r));
const meta = (d, key) => d.get("SELECT value FROM schema_meta WHERE key = ?", [key])?.value ?? null;
const setMeta = (d, key, value) => d.untracked(() => d.run("INSERT OR REPLACE INTO schema_meta(key, value) VALUES (?, ?)", [key, value]));
/* ---------------- daily-run labels ---------------- */
/**
 * Drops the labels of daily runs older than `days`, keeping their summary: a run's labels after that are reprinted
 * from Ward dispensing instead. Runs are taken from where the last pruning stopped (schema_meta), a hundred at a time,
 * so the main server keeps answering in between. Returns how many runs lost their labels.
 */
export async function pruneRunLabels(d = db(), days = settingNum("retention.run_labels_days") || 90, now = new Date()) {
    const cutoff = toLocalIso(addDays(now, -days));
    let from = meta(d, "retention:run_labels_until") ?? "";
    let n = 0;
    for (;;) {
        const ids = d.all(`SELECT id, at FROM dispense_runs WHERE at >= ? AND at < ? AND labels IS NOT NULL AND json_extract(labels, '$.pruned') IS NULL
       ORDER BY at LIMIT 100`, [from, cutoff]);
        if (!ids.length)
            break;
        d.untracked(() => d.tx(() => {
            for (const r of ids)
                d.run(`UPDATE dispense_runs SET labels = json_object('kind', COALESCE(json_extract(labels, '$.kind'), 'medication'),
        'items', json('[]'), 'pruned', json('true')) WHERE id = ?`, [r.id]);
        }));
        n += ids.length;
        from = ids[ids.length - 1].at;
        setMeta(d, "retention:run_labels_until", from);
        await yieldNow();
    }
    return n;
}
/* ---------------- the audit log's archive ---------------- */
export const ARCHIVE_RE = /^audit-(\d{4})-(\d{2})\.hpsarchive$/;
const MAGIC_ENC = Buffer.from("HPSAUD1\n"), MAGIC_PLAIN = Buffer.from("HPSAUD0\n");
export const archiveDir = () => join(backupDir(), "audit-archive");
/** The archive's key, from the database key: the archive opens where the database does (or with its recovery key). */
const archiveKey = (dbKey) => createHash("sha256").update(`hps-audit-archive\0${dbKey}`).digest();
/** gzip of one JSON line a row, AES-256-GCM with the archive key (no key: a database without one, development). */
export function sealArchive(rows, dbKey) {
    const gz = gzipSync(Buffer.from(rows.map((r) => JSON.stringify(r)).join("\n"), "utf8"), { level: 9 });
    if (!dbKey)
        return Buffer.concat([MAGIC_PLAIN, gz]);
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", archiveKey(dbKey), iv);
    const body = Buffer.concat([c.update(gz), c.final()]);
    return Buffer.concat([MAGIC_ENC, iv, c.getAuthTag(), body]);
}
export function openArchive(buf, dbKey) {
    let gz;
    if (buf.subarray(0, 8).equals(MAGIC_PLAIN))
        gz = buf.subarray(8);
    else if (buf.subarray(0, 8).equals(MAGIC_ENC)) {
        if (!dbKey)
            throw new Error("This archive is encrypted: open it on the server that wrote it");
        const dc = createDecipheriv("aes-256-gcm", archiveKey(dbKey), buf.subarray(8, 20));
        dc.setAuthTag(buf.subarray(20, 36));
        try {
            gz = Buffer.concat([dc.update(buf.subarray(36)), dc.final()]);
        }
        catch {
            throw new Error("This archive does not open with this database's key (it was written by another server, or is damaged)");
        }
    }
    else
        throw new Error("Not an audit archive");
    const text = gunzipSync(gz).toString("utf8");
    return text ? text.split("\n").map((l) => JSON.parse(l)) : [];
}
/**
 * Moves the audit log's rows older than `years` (whole months before the cutoff) into the month's archive file, then
 * deletes them here: the file is written whole (merged with what an interrupted run left in it, by id) and renamed into
 * place before a single row goes. Rows about a patient stay. Returns the months and rows archived.
 */
export async function archiveAudit(d = db(), years = settingNum("retention.audit_years") || 2, now = new Date(), dir = archiveDir()) {
    const cut = new Date(now.getFullYear() - years, now.getMonth(), 1);
    const cutoff = toLocalIso(cut).slice(0, 10);
    const out = { months: 0, rows: 0 };
    for (;;) {
        const first = d.get("SELECT MIN(at) at FROM audit_log WHERE at < ? AND (entity IS NULL OR entity <> 'patient')", [cutoff])?.at;
        if (!first)
            break;
        const month = first.slice(0, 7), y = Number(month.slice(0, 4)), m = Number(month.slice(5, 7));
        const next = `${m === 12 ? y + 1 : y}-${String(m === 12 ? 1 : m + 1).padStart(2, "0")}-01`;
        const rows = d.all(`SELECT id, at, user_id, location_id, action, entity, entity_id, details FROM audit_log
      WHERE at >= ? AND at < ? AND (entity IS NULL OR entity <> 'patient') ORDER BY id`, [`${month}-01`, next]);
        mkdirSync(dir, { recursive: true });
        const file = join(dir, `audit-${month}.hpsarchive`);
        const had = existsSync(file) ? openArchive(readFileSync(file), d.key) : [];
        const byId = new Map(had.map((r) => [r.id, r]));
        for (const r of rows)
            byId.set(r.id, r);
        const tmp = `${file}.tmp`;
        writeFileSync(tmp, sealArchive([...byId.values()].sort((a, b) => a.id - b.id), d.key));
        renameSync(tmp, file);
        // (in slices: a month of a big hospital is tens of thousands of rows)
        for (let i = 0; i < rows.length; i += 2000) {
            const ids = rows.slice(i, i + 2000).map((r) => r.id);
            d.untracked(() => d.run(`DELETE FROM audit_log WHERE id IN (${ids.map(() => "?").join(",")})`, ids));
            await yieldNow();
        }
        out.months++;
        out.rows += rows.length;
    }
    if (out.rows)
        d.run("INSERT INTO audit_log(at, action, entity, details) VALUES (?,?,?,?)", [toLocalIso(now), "admin.audit.archive", "audit_log", JSON.stringify({ ...out, before: cutoff, dir })]);
    return out;
}
export function listArchives(dir = archiveDir()) {
    if (!existsSync(dir))
        return [];
    return readdirSync(dir).filter((n) => ARCHIVE_RE.test(n)).sort().reverse()
        .map((name) => ({ name, month: name.slice(6, 13), size: statSync(join(dir, name)).size }));
}
/** One archive's rows, newest first, with an optional search in its words. */
export function readArchive(name, opts, dir = archiveDir(), key = db().key) {
    if (!ARCHIVE_RE.test(name))
        throw new Error("Not an audit archive");
    let rows = openArchive(readFileSync(join(dir, name)), key).reverse();
    if (opts.q) {
        const q = opts.q.toLowerCase();
        rows = rows.filter((r) => [r.action, r.entity_id, r.details].some((v) => v?.toLowerCase().includes(q)));
    }
    return { total: rows.length, rows: rows.slice((opts.page - 1) * opts.pageSize, opts.page * opts.pageSize) };
}
/* ---------------- VACUUM ---------------- */
/**
 * Whether to VACUUM now. Deleting rows leaves free pages inside the file; SQLite reuses them for new rows, so the file
 * stops growing but does not shrink. That costs little: backups and the pharmacy PCs' copies are written with VACUUM
 * INTO, which leaves free pages out. So a full VACUUM runs only when it is worth it — at least a quarter of the file
 * and 256 MB free, as after the first archive of years of the audit log — and only at night with nobody working: it
 * rewrites the whole file (through the WAL, so it needs about the database's size free on the disk) and holds back
 * every write meanwhile, tens of seconds on a few GB. It runs in a worker, so the server keeps answering reads.
 * Incremental vacuum was not chosen: it needs auto_vacuum set, which itself takes a full VACUUM on every existing
 * database, and it moves pages to the end of the file one by one, leaving the tables scattered, so reads get slower.
 */
export function vacuumWorthIt(d = db()) {
    const pageSize = Number(d.raw.pragma("page_size", { simple: true })) || 4096;
    const free = (Number(d.raw.pragma("freelist_count", { simple: true })) || 0) * pageSize;
    const size = (Number(d.raw.pragma("page_count", { simple: true })) || 0) * pageSize;
    return { free, size, worth: free >= 256 * 1024 ** 2 && free >= size / 4 };
}
/** Free space on the database's disk, or null where it cannot be read. */
function diskFree(file) {
    try {
        const s = statfsSync(dirname(resolve(file)));
        return Number(s.bavail) * Number(s.bsize);
    }
    catch {
        return null;
    }
}
export async function vacuumNow(d = db()) {
    const before = vacuumWorthIt(d);
    const room = diskFree(d.file);
    if (room !== null && room < before.size * 1.2) {
        console.warn(`[retention] VACUUM skipped: ${Math.round(room / 1024 ** 2)} MB free on the disk, about ${Math.round(before.size * 1.2 / 1024 ** 2)} MB needed`);
        return false;
    }
    const t0 = Date.now();
    await runWorker(import.meta.url, "backup-worker", { op: "vacuum", file: d.file, key: d.key });
    d.run("INSERT INTO audit_log(at, action, entity, details) VALUES (?,?,?,?)", [toLocalIso(new Date()), "admin.database.vacuum", "database",
        JSON.stringify({ freed: before.free - vacuumWorthIt(d).free, before: before.size, ms: Date.now() - t0 })]);
    return true;
}
/* ---------------- once a night ---------------- */
/** Nobody has worked for this long: retention may run. */
export const QUIET_MS = 30 * 60_000;
let running = false;
/** The night's retention, if due: 01:00–05:00, nobody working, not yet today. */
export async function nightlyRetention(now = new Date(), force = false) {
    if (running || nodeConfig().role !== "server" || db().file === ":memory:")
        return false;
    const d = db();
    const today = toLocalIso(now).slice(0, 10);
    if (!force && (now.getHours() < 1 || now.getHours() >= 5 || quietForMs() < QUIET_MS || meta(d, "retention:last_day") === today))
        return false;
    running = true;
    try {
        setMeta(d, "retention:last_day", today);
        await pruneRunLabels(d, undefined, now);
        await archiveAudit(d, undefined, now);
        if (vacuumWorthIt(d).worth && quietForMs() >= QUIET_MS)
            await vacuumNow(d);
        return true;
    }
    catch (e) {
        console.warn("[retention]", e?.message ?? e);
        return false;
    }
    finally {
        running = false;
    }
}
export function startRetentionSchedule() {
    setInterval(() => void nightlyRetention(), 15 * 60_000).unref();
}
