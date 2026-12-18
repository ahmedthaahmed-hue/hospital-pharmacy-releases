// The file work of a backup — writing the copy and opening it again to check it — with nothing else from the server,
// so that it runs in a worker thread (backup-worker.ts): on years of history each takes seconds to minutes, and on the
// main server's own thread every pharmacy stopped for as long, every hour (1.74).
import Database from "better-sqlite3-multiple-ciphers";
import { rmSync, statSync } from "node:fs";
import { keyPragma } from "../../platform/keys.js";
import { fileIsPacked, inspectPacked, packBackup, unpackBackup } from "./backup-pack.js";
/** The tables counted in a check (what a restore must bring back). */
export const CHECKED_TABLES = ["patients", "medication_orders", "dispenses", "batches", "stock_movements", "items", "users"];
/**
 * Opens a backup read-only with the key, checks it and counts its main tables. Never changes the file.
 * (1.74) A packed backup (.hpsbak, backup-pack.ts) is read whole: its tag proves every byte is as written, and its rows
 * are counted. With `full` (Admin → Backups → Test a restore) it is also built into a database beside it, as a restore
 * would, and that database checked page by page, then deleted.
 */
export function checkBackupFile(file, key, full = false) {
    const started = Date.now();
    try {
        if (fileIsPacked(file))
            return checkPacked(file, key, full, started);
    }
    catch { /* not readable: the open below says why */ }
    let raw = null;
    try {
        raw = new Database(file, { readonly: true, fileMustExist: true });
        if (key)
            raw.pragma(`key = ${keyPragma(key)}`);
        const integrity = String(raw.pragma("quick_check", { simple: true }) ?? "");
        const have = new Set(raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name));
        const counts = {};
        for (const t of CHECKED_TABLES)
            if (have.has(t))
                counts[t] = raw.prepare(`SELECT COUNT(*) c FROM "${t}"`).get().c;
        const ok = integrity === "ok" && have.has("users") && (counts.users ?? 0) > 0;
        return { ok, integrity, counts, error: ok ? null : integrity !== "ok" ? `Damaged: ${integrity.slice(0, 200)}` : "It has no users: not a usable database", ms: Date.now() - started };
    }
    catch (e) {
        const msg = String(e?.message ?? e);
        return { ok: false, integrity: "", counts: {}, error: /not a database|file is encrypted/i.test(msg) ? "Cannot be opened with this database's key" : msg, ms: Date.now() - started };
    }
    finally {
        raw?.close();
    }
}
function checkPacked(file, key, full, started) {
    const fail = (error) => ({ ok: false, integrity: "", counts: {}, error, ms: Date.now() - started });
    let all;
    try {
        all = inspectPacked(file, key).counts;
    }
    catch (e) {
        return fail(String(e?.message ?? e));
    }
    const counts = {};
    for (const t of CHECKED_TABLES)
        if (t in all)
            counts[t] = all[t];
    if (!(counts.users > 0))
        return { ok: false, integrity: "ok", counts, error: "It has no users: not a usable database", ms: Date.now() - started };
    if (!full)
        return { ok: true, integrity: "ok", counts, error: null, ms: Date.now() - started };
    const built = `${file}.restore-test`;
    try {
        unpackBackup(file, key, built, key);
        const r = checkBackupFile(built, key);
        return { ...r, ms: Date.now() - started };
    }
    catch (e) {
        return fail(String(e?.message ?? e));
    }
    finally {
        for (const x of ["", "-wal", "-shm", ".unpacking"])
            rmSync(`${built}${x}`, { force: true });
    }
}
/**
 * Writes a consistent copy of the live database (same key) to `target` with VACUUM INTO, from `source` or from a
 * connection of its own. A copy that fails halfway (the disk filled up) is removed: SQLite leaves an empty file under
 * the backup's name, which the backup list, System health and the next start took for the newest backup.
 */
export function writeBackupFile(liveFile, liveKey, target, source) {
    // (a connection of its own beside the server's, as a pharmacy PC's copy is made: platform/snapshot.ts)
    const from = source ?? new Database(liveFile, { fileMustExist: true });
    try {
        if (!source && liveKey)
            from.pragma(`key = ${keyPragma(liveKey)}`);
        // (1.74) a packed backup: compressed, encrypted, a sixteenth of the size (backup-pack.ts)
        if (target.endsWith(".hpsbak"))
            return packBackup(from, liveKey, target);
        // VACUUM INTO takes an expression, so the path is bound — never concatenated into SQL.
        from.prepare("VACUUM INTO ?").run(target);
    }
    catch (e) {
        try {
            rmSync(target, { force: true });
        }
        catch { /* not a file: nothing of ours to remove */ }
        throw e;
    }
    finally {
        if (!source)
            from.close();
    }
    return statSync(target).size;
}
