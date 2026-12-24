// Server-side online backups (replaces legacy ModBackUP.HourlyBackupAndReplace).
// Deliberate changes vs legacy (FEATURES.md §2.17, bug §5.32):
//  - one process (the server) backs up, not every open workstation;
//  - `VACUUM INTO` writes a consistent snapshot of the live DB (legacy file-copied a live multi-user .accdb);
//  - folder comes from settings (backup.dir, relative to the server cwd), not hardcoded C:\ / D:\;
//  - results go to audit_log ('backup.auto' / 'admin.backup.create') instead of a text file on a workstation;
//  - no "C:\Upgrade\DataBE.accdb" staging copy (undocumented purpose, not needed with a server DB).
import { featureOn } from "../../core/feature-gate.js";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, statfsSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { db } from "../../db/index.js";
import { audit } from "../../lib/http.js";
import { toLocalIso } from "../../lib/time.js";
import { checkAndCopy } from "./backup-check.js";
import { afterBackup } from "./offsite.js";
import { writeBackupFile } from "./backup-file.js";
import { runWorker } from "../../platform/workers.js";
import { rememberTerm } from "../../platform/licence.js";
/** A backup's name: .hpsbak since 1.74 (packed: compressed and encrypted, backup-pack.ts), .sqlite before (still read). */
export const BACKUP_RE = /^pharmacy_(\d{4})-(\d{2})-(\d{2})_(\d{2})(\d{2})(\d{2})(?:-\d+)?\.(?:sqlite|hpsbak)$/;
const HOUR = 3_600_000;
function setting(key, fallback) {
    return db().get("SELECT value FROM settings WHERE key=?", [key])?.value || fallback;
}
export function backupDir() {
    return resolve(process.cwd(), setting("backup.dir", "backups"));
}
export function keepDays() {
    const n = Number(setting("backup.keep_days", "30"));
    return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 30;
}
/** Time encoded in a backup file name (local wall clock). */
function nameTime(name) {
    const m = BACKUP_RE.exec(name);
    return m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : null;
}
/** Backups in the configured folder, newest first. Missing folder → []. */
export function listBackups(dir = backupDir()) {
    if (!existsSync(dir))
        return [];
    const out = [];
    const real = realUseSince();
    for (const name of readdirSync(dir)) {
        const t = nameTime(name);
        if (!t)
            continue;
        try {
            const st = statSync(join(dir, name));
            if (st.isFile())
                out.push({ name, size: st.size, at: toLocalIso(t), ...(real && toLocalIso(t) < real ? { demo: true } : {}) });
        }
        catch { /* vanished between readdir and stat */ }
    }
    return out.sort((a, b) => (a.name < b.name ? 1 : -1));
}
/** (1.75) When this server left the demo (platform/real-use.ts), or null. */
function realUseSince() {
    try {
        return JSON.parse(db().get("SELECT value FROM schema_meta WHERE key = 'real_use'")?.value ?? "null")?.at ?? null;
    }
    catch {
        return null;
    }
}
/** The newest backup of this hospital's own work. */
export const newestBackup = () => listBackups().find((b) => !b.demo);
/** Every backup of the last this many hours is kept; older ones, one a day (1.74). */
export const KEEP_ALL_HOURS = 48;
/**
 * Which backups to delete (1.74): every one of the last 48 hours stays, then only the newest of each day, up to
 * keep_days; the newest backup always stays. Before 1.74 every hourly backup was kept for 30 days: 720 whole copies
 * of the database, about 1 TB for five years of a 300-bed hospital, so the disk (the database's own, by default)
 * filled up within days and the hospital stopped. `names` are backup file names (BACKUP_RE).
 */
export function backupsToPrune(names, days, now = new Date()) {
    const cutoff = now.getTime() - days * 24 * HOUR, recent = now.getTime() - KEEP_ALL_HOURS * HOUR;
    const sorted = names.filter((n) => nameTime(n)).sort().reverse(); // newest first (names sort by time)
    const days_ = new Set();
    return sorted.filter((n, i) => {
        const t = nameTime(n).getTime();
        if (i === 0) {
            days_.add(n.slice(9, 19));
            return false;
        }
        if (t < cutoff)
            return true;
        if (t >= recent) {
            days_.add(n.slice(9, 19));
            return false;
        }
        const day = n.slice(9, 19); // pharmacy_YYYY-MM-DD…
        if (days_.has(day))
            return true;
        days_.add(day);
        return false;
    });
}
/** Delete the backups backupsToPrune names. Only touches files matching our naming pattern. */
export function pruneBackups(dir = backupDir(), days = keepDays(), now = new Date()) {
    const removed = [];
    for (const name of backupsToPrune(listBackups(dir).map((b) => b.name), days, now)) {
        try {
            unlinkSync(join(dir, name));
            removed.push(name);
        }
        catch { /* locked/permission: try again next hour */ }
    }
    return removed;
}
/** Room a backup needs: about the database's size, plus 1 GB left free for the database itself to keep working. */
export const RESERVE = 1024 ** 3;
const freeSpace = (p) => { try {
    const s = statfsSync(p);
    return s.bavail * s.bsize;
}
catch {
    return null;
} };
const fmtGB = (n) => `${(n / 1024 ** 3).toFixed(1)} GB`;
/**
 * Makes room for a backup of `need` bytes (1.74): when the disk is short, the oldest backups go first (the newest three
 * always stay); when it is still short, no backup is written. A backup that filled the disk would leave the database
 * no room to save work: every pharmacy would stop. Returns the names deleted; throws when there is not room.
 */
export function makeRoom(dir, need, free = freeSpace(dir)) {
    if (free == null || free >= need + RESERVE)
        return [];
    const removed = [];
    const old = listBackups(dir).slice(3).reverse(); // oldest first, never the newest three
    for (const b of old) {
        if (free >= need + RESERVE)
            break;
        try {
            unlinkSync(join(dir, b.name));
            removed.push(b.name);
            free += b.size;
        }
        catch { /* in use: the next one */ }
    }
    if (free < need + RESERVE)
        throw Object.assign(new Error(`Not enough free disk space for a backup: ${fmtGB(free)} free, about ${fmtGB(need + RESERVE)} needed. `
            + "Free some space or set the backup folder to a bigger disk (Settings → Backups)"), { removed });
    return removed;
}
/** One backup at a time: the hourly one and "Back up now" pressed meanwhile do not write side by side. */
let running = Promise.resolve();
/**
 * Write a consistent online snapshot with VACUUM INTO, then prune. Throws on failure. (1.74) Written in a worker thread:
 * on years of history VACUUM INTO takes seconds to minutes, and on the main server's own thread every pharmacy stopped
 * for as long, every hour.
 */
export function runBackup(now = new Date()) {
    const job = async () => {
        const d = db();
        if (d.file === ":memory:")
            throw new Error("The database is in memory — there is no file to back up");
        const started = Date.now();
        const dir = backupDir();
        mkdirSync(dir, { recursive: true });
        rememberTerm(); // (1.78) the end of the licence, for a restore onto another computer (platform/licence.ts)
        // (1.74) a packed backup is written as <name>.partial and renamed when whole: one left by a crash is removed here
        // (backups run one at a time, so none is being written now)
        for (const n of readdirSync(dir))
            if (n.endsWith(".hpsbak.partial")) {
                try {
                    rmSync(join(dir, n), { force: true });
                }
                catch { /* in use: next time */ }
            }
        const stamp = toLocalIso(now).replace("T", "_").replace(/:/g, "");
        let name = `pharmacy_${stamp}.hpsbak`;
        for (let i = 2; existsSync(join(dir, name)); i++)
            name = `pharmacy_${stamp}-${i}.hpsbak`;
        const file = join(dir, name);
        const live = (() => { try {
            return statSync(d.file).size + (existsSync(`${d.file}-wal`) ? statSync(`${d.file}-wal`).size : 0);
        }
        catch {
            return 0;
        } })();
        const roomed = makeRoom(dir, live);
        let size;
        try {
            size = await runWorker(import.meta.url, "backup-worker", { op: "write", liveFile: d.file, liveKey: d.key, target: file });
        }
        catch (e) {
            if (e.fromWorker)
                throw e;
            size = writeBackupFile(d.file, d.key, file, d.raw); // (no worker here: written on this thread, as before 1.74)
        }
        const pruned = [...roomed, ...pruneBackups(dir, keepDays(), now)];
        return { ok: true, file, name, size, ms: Date.now() - started, pruned };
    };
    const p = running.then(job, job);
    running = p.catch(() => undefined);
    return p;
}
/** Newest backup time, or null. */
export function lastBackupAt() {
    const b = newestBackup();
    return b ? nameTime(b.name) : null;
}
/** Scheduled run: never throws, always leaves a line in the audit log. */
export async function autoBackup() {
    try {
        const r = await runBackup();
        // opened again, checked and copied to the second place (modules/admin/backup-check.ts)
        let check = null;
        try {
            if (featureOn("backup_checks"))
                check = await checkAndCopy(r.file, "auto");
        }
        catch (e) {
            console.error(`[backup] check failed: ${String(e?.message ?? e)}`);
        }
        audit(null, "backup.auto", "backup", r.name, { ok: true, size: r.size, ms: r.ms, pruned: r.pruned, checked: check?.ok ?? false, copied: check?.copyOk ?? null });
        // (1.70) once a day this backup also goes online (offsite.ts); only one that was checked, when checks are on
        if (!check || check.ok)
            void afterBackup(r.file);
    }
    catch (e) {
        const msg = String(e?.message ?? e);
        console.error(`[backup] failed: ${msg}`);
        try {
            audit(null, "backup.auto", "backup", null, { ok: false, error: msg });
        }
        catch { /* DB itself unavailable */ }
    }
}
let timers = [];
/** Hours between automatic backups (setting 'backup.interval_hours', default 1). */
export function intervalMs() {
    const n = Number(setting("backup.interval_hours", "1"));
    return (Number.isFinite(n) && n >= 1 && n <= 24 ? Math.floor(n) : 1) * HOUR;
}
/**
 * Backups every 'backup.interval_hours' for the life of the process. Also runs shortly after startup when the newest
 * backup is older than that interval (or there is none). Timers are unref'd so they never keep the process alive.
 * Idempotent.
 */
export function startBackupSchedule(opts = {}) {
    stopBackupSchedule();
    try {
        if (db().file === ":memory:")
            return;
        const last = lastBackupAt();
        const every = intervalMs();
        if (!last || Date.now() - last.getTime() > every) {
            const t = setTimeout(() => void autoBackup(), opts.startupDelayMs ?? 10_000);
            t.unref();
            timers.push(t);
        }
        const iv = setInterval(() => void autoBackup(), every);
        iv.unref();
        timers.push(iv);
    }
    catch (e) {
        console.error(`[backup] schedule not started: ${String(e?.message ?? e)}`);
    }
}
/** Re-arm with the current interval — only when a schedule is already running (the server, not tests/CLI). */
export function restartBackupSchedule(startupDelayMs = 60_000) {
    if (timers.length)
        startBackupSchedule({ startupDelayMs });
}
export function stopBackupSchedule() {
    for (const t of timers)
        clearTimeout(t);
    timers = [];
}
