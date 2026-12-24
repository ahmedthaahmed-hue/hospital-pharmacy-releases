// (1.70) The online backup: the main server uploads one of its backups a day to storage outside the hospital (Backblaze
// B2, or any S3-compatible storage: Cloudflare R2, Oracle Cloud, Wasabi, Amazon S3), so a fire, a theft or ransomware
// that takes the server and the disks beside it does not take the data. docs/PLATFORM.md → The online backup.
//
// - What goes up is the backup file as it is: encrypted with this database's key (NETWORK.md → Encryption). The storage
//   holds data nobody can read without the recovery key, which never goes with it.
// - Each hospital has its own folder, by machine code: <prefix>/<machine code>/pharmacy_<time>.sqlite.
// - After each upload the object is asked for again (its size and SHA-256 must be the file's); once a week the newest
//   copy is downloaded and opened with the key, as a restore would (checkBackupFile).
// - Never over the space: before each upload it makes room. The storage's size (10 GB: Backblaze B2's free space),
//   less what other hospitals in the same bucket use and a margin, is this hospital's room; copies are kept by worth —
//   the newest of each of the last 30 days, then the newest of each of the last 12 months — and the least worth go
//   first (the oldest), so the new backup always fits. Bigger backups keep fewer days, smaller ones more: the screen
//   says how many fit. The key must be allowed to delete. (1.71) Old copies are deleted by version, so their space is
//   freed at once, also on a bucket that keeps versions.
// - (1.71) Against ransomware: on a bucket with Object Lock, the first copy of each day is locked (COMPLIANCE mode) for
//   up to `lockDays` days — nobody can delete or change it before then, not with the key the server holds and not with
//   the account's master key. Whoever takes the server can hide copies (a delete marker) but not remove them: the copies
//   stay, listed as hidden, and the screen and System health say someone deleted them. The lock is shortened to what the
//   room holds (locked copies cannot make room), so the storage still never fills.
// - The key's secret is kept in the database (schema_meta, like the assistant's API key): never shown again, never sent
//   to a pharmacy PC, never readable from the owner's remote access (admin.backups is REMOTE_NEVER).
import { serverReplaced } from "../../platform/reign.js";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { featureOn } from "../../core/feature-gate.js";
import { settingStr } from "../../core/settings.js";
import { db } from "../../db/index.js";
import { audit } from "../../lib/http.js";
import { fileMd5, fileSha256, getStream, getToFile, head, list, listVersions, lockEnabled, normaliseEndpoint, putFile, regionOf, remove, S3Error } from "../../lib/s3.js";
import { nowIso, toLocalIso } from "../../lib/time.js";
import { displayCode, machineCodeOrNull } from "../../platform/licence.js";
import { appVersion } from "../../platform/version.js";
import { BACKUP_RE, backupDir, newestBackup } from "./backup.js";
import { checkBackupFileAsync } from "./backup-check.js";
const DAY = 86_400_000;
/** One upload a day: a backup made 22 hours or more after the last good upload goes up. */
const UPLOAD_EVERY_MS = 22 * 3600_000;
/** The newest online copy is downloaded and opened once a week. */
const TEST_EVERY_MS = 7 * DAY;
const META = (k) => db().get("SELECT value FROM schema_meta WHERE key = ?", [k])?.value ?? null;
const SET = (k, v) => v == null
    ? db().run("DELETE FROM schema_meta WHERE key = ?", [k])
    : db().run("INSERT INTO schema_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [k, v]);
export function offsiteSettings() {
    try {
        const v = JSON.parse(META("offsite_backup") ?? "null");
        return v && v.endpoint && v.bucket && v.keyId ? v : null;
    }
    catch {
        return null;
    }
}
export const secretSet = () => !!META("offsite_backup_secret");
export const secretHint = () => { const s = META("offsite_backup_secret"); return s ? `…${s.slice(-4)}` : null; };
/** The storage to use, or null when it is not set up (or the feature is off). */
export function storage() {
    const s = offsiteSettings(), secret = META("offsite_backup_secret");
    if (!s || !secret)
        return null;
    return { endpoint: s.endpoint, region: s.region || regionOf(s.endpoint), bucket: s.bucket, keyId: s.keyId, secret };
}
export const offsiteOn = () => featureOn("offsite_backup") && !!storage();
/**
 * This installation's folder in the storage: its machine code (the same on its licence and in the owner's Control) —
 * the one it had when the online backup was set up (1.71: `folderCode`), so a main server moved to a new PC keeps
 * adding to, and making room in, the same folder.
 */
export function folder(s = offsiteSettings()) {
    const code = s?.folderCode || (machineCodeOrNull() ? displayCode(machineCodeOrNull()) : null);
    const prefix = (s?.prefix ?? "hospital-pharmacy").replace(/^\/+|\/+$/g, "");
    return `${prefix ? prefix + "/" : ""}${code ?? "no-machine-code"}/`;
}
/** (1.71) Writes down the folder's machine code once (an online backup set up before 1.71 had none written). */
export function pinFolder() {
    const s = offsiteSettings(), code = machineCodeOrNull();
    if (s && !s.folderCode && code)
        SET("offsite_backup", JSON.stringify({ ...s, folderCode: displayCode(code) }));
}
/** Saves where to upload. A secret left empty keeps the one saved before. */
export function saveOffsite(o) {
    const endpoint = normaliseEndpoint(o.endpoint);
    const before = offsiteSettings(), code = machineCodeOrNull();
    const s = {
        endpoint, region: o.region?.trim() || regionOf(endpoint), bucket: o.bucket.trim(), prefix: (o.prefix ?? "hospital-pharmacy").trim().replace(/^\/+|\/+$/g, ""),
        keyId: o.keyId.trim(), keepDays: Math.min(365, Math.max(1, Math.floor(o.keepDays ?? 30))), keepMonths: Math.min(120, Math.max(0, Math.floor(o.keepMonths ?? 12))),
        limitGb: Math.min(100_000, Math.max(0.001, Number(o.limitGb ?? 10) || 10)),
        lockDays: Math.min(365, Math.max(0, Math.floor(o.lockDays ?? before?.lockDays ?? 30))),
        ...(before?.folderCode || code ? { folderCode: before?.folderCode || displayCode(code) } : {}),
    };
    SET("offsite_backup", JSON.stringify(s));
    if (o.secret?.trim())
        SET("offsite_backup_secret", o.secret.trim());
    return s;
}
export function clearOffsite() { SET("offsite_backup", null); SET("offsite_backup_secret", null); }
/**
 * Tries the storage with these settings (before they are saved): lists this hospital's folder and puts a small test
 * file. Says in plain words what is wrong.
 */
export async function testStorage(c, prefix, lockDays = 30) {
    const before = offsiteSettings();
    const dir = folder({ endpoint: c.endpoint, region: c.region, bucket: c.bucket, prefix, keyId: c.keyId, keepDays: 30, keepMonths: 12, limitGb: 10, folderCode: before?.folderCode });
    try {
        const copies = (await list(c, dir)).filter((o) => BACKUP_RE.test(basename(o.key))).length;
        // (1.71) with Object Lock on the bucket, the test file is locked for a day: the key must be allowed to lock
        const lock = lockDays > 0 && await lockEnabled(c);
        const tmp = mkdtempSync(join(tmpdir(), "hps-offsite-"));
        try {
            const f = join(tmp, "connection-test.txt");
            (await import("node:fs")).writeFileSync(f, `Hospital Pharmacy online backup: connection test ${nowIso()}\n`);
            try {
                await putFile(c, `${dir}connection-test.txt`, { path: f, size: statSync(f).size, sha256: await fileSha256(f) }, {}, lock ? { lockUntil: new Date(Date.now() + DAY) } : {});
            }
            catch (e) {
                if (lock && e instanceof S3Error && (e.status === 403 || e.status === 400))
                    throw new Error(LOCK_REFUSED);
                throw e;
            }
        }
        finally {
            rmSync(tmp, { recursive: true, force: true });
        }
        return { ok: true, copies, lock };
    }
    catch (e) {
        return { ok: false, error: e.message };
    }
}
const LOCK_REFUSED = "The storage did not let this key lock a copy: make a new application key after turning Object Lock on (Backblaze: Read and Write, for this bucket)";
function record(kind, o) {
    const id = db().run("INSERT INTO offsite_backups(at, kind, object_key, size, ok, error, ms, detail) VALUES (?,?,?,?,?,?,?,?)", [nowIso(), kind, o.key ?? null, o.size ?? null, o.ok ? 1 : 0, o.error ?? null, o.ms, JSON.stringify(o.detail ?? {})]).lastId;
    db().run("DELETE FROM offsite_backups WHERE id NOT IN (SELECT id FROM offsite_backups ORDER BY id DESC LIMIT 1000)");
    return rowOf(db().get("SELECT * FROM offsite_backups WHERE id = ?", [id]));
}
const rowOf = (r) => ({ id: r.id, at: r.at, kind: r.kind, key: r.object_key, size: r.size, ok: !!r.ok, error: r.error, ms: r.ms,
    detail: (() => { try {
        return JSON.parse(r.detail || "{}");
    }
    catch {
        return {};
    } })() });
export const recentOffsite = (limit = 20) => db().all("SELECT * FROM offsite_backups ORDER BY id DESC LIMIT ?", [limit]).map(rowOf);
const lastGood = (kind) => {
    const r = db().get("SELECT * FROM offsite_backups WHERE kind = ? AND ok = 1 ORDER BY id DESC LIMIT 1", [kind]);
    return r ? rowOf(r) : null;
};
const lastOf = (kind) => {
    const r = db().get("SELECT * FROM offsite_backups WHERE kind = ? ORDER BY id DESC LIMIT 1", [kind]);
    return r ? rowOf(r) : null;
};
/**
 * (1.71) Every version of the backups under a folder, newest first: on a storage that keeps no versions (or does not
 * know the call), the objects as they are. `markers`: the delete markers among them (someone hid a copy).
 */
async function versionsIn(c, root) {
    try {
        const all = await listVersions(c, root);
        const copies = all.filter((v) => !v.deleteMarker && BACKUP_RE.test(basename(v.key))).map((v) => ({
            id: `${v.key}#${v.versionId}`, key: v.key, versionId: v.versionId || null, name: basename(v.key), size: v.size, at: v.lastModified, latest: v.latest
        }));
        const markers = all.filter((v) => v.deleteMarker && BACKUP_RE.test(basename(v.key))).map((v) => ({ key: v.key, at: v.lastModified }));
        return { copies, markers, versioned: true };
    }
    catch (e) {
        if (!(e instanceof S3Error) || ![400, 405, 501].includes(e.status))
            throw e;
        const copies = (await list(c, root)).filter((o) => BACKUP_RE.test(basename(o.key))).map((o) => ({
            id: o.key, key: o.key, versionId: null, name: basename(o.key), size: o.size, at: o.lastModified, latest: true
        }));
        return { copies, markers: [], versioned: false };
    }
}
/**
 * (1.71) Copies hidden by someone else: the server deletes old copies by version (never leaving a marker), so a delete
 * marker on a backup made since then was left by another hand — whoever holds the key, or took the server.
 */
function hiddenBySomeone(markers) {
    const since = META("offsite_versioned_since");
    const theirs = markers.filter((m) => !since || m.at > since);
    return theirs.length ? { count: theirs.length, at: theirs.map((m) => m.at).sort().at(-1) } : null;
}
/** Uploads one backup file and asks for it again: its size and SHA-256 must be the file's, and its lock in place. */
export async function uploadBackup(file, by) {
    const c = storage();
    if (!c)
        throw new Error("The online backup is not set up");
    pinFolder();
    if (!META("offsite_versioned_since"))
        SET("offsite_versioned_since", new Date().toISOString());
    const started = Date.now();
    const key = `${folder()}${basename(file)}`;
    try {
        const size = statSync(file).size, sha256 = await fileSha256(file), md5 = await fileMd5(file);
        // room first, so the storage never fills: the copies of least worth go before the new one comes
        const room = await makeRoom(size);
        const lockUntil = room.lockDays > 0 && !room.lockedToday ? new Date(Date.now() + room.lockDays * DAY) : null;
        let versionId;
        try {
            ({ versionId } = await putFile(c, key, { path: file, size, sha256, md5 }, {
                sha256, version: appVersion(), made: toLocalIso(statSync(file).mtime),
                // ASCII only in metadata: the hospital's (Arabic) name is sent percent-encoded
                hospital: encodeURIComponent(settingStr("hospital.name") || "").slice(0, 400),
            }, lockUntil ? { lockUntil } : {}));
        }
        catch (e) {
            if (lockUntil && e instanceof S3Error && (e.status === 403 || e.status === 400))
                throw new Error(LOCK_REFUSED);
            throw e;
        }
        const there = await head(c, key, versionId);
        let error = null;
        if (!there || there.size !== size || (there.meta.sha256 ?? sha256) !== sha256)
            error = "The online copy is not the same as the backup";
        else if (lockUntil && !(there.lockUntil && Date.parse(there.lockUntil) >= lockUntil.getTime() - 120_000))
            error = "The online copy was not locked: check Object Lock on the bucket";
        return record("upload", { key, size, ok: !error, ms: Date.now() - started, error,
            detail: { by, sha256, versionId, removed: room.removed, daysThatFit: room.daysThatFit, room: room.room, lockAvailable: room.lockAvailable,
                lockDays: lockUntil ? room.lockDays : null, lockUntil: lockUntil ? (there?.lockUntil ?? lockUntil.toISOString()) : null,
                lockedThrough: room.lockedThrough, hidden: room.hidden } });
    }
    catch (e) {
        return record("upload", { key, ok: false, ms: Date.now() - started, error: e.message, detail: { by } });
    }
}
/** This hospital's copies in the storage (or every hospital's in the bucket's prefix), newest first; hidden ones too. */
export async function onlineCopies(all = false) {
    const c = storage(), s = offsiteSettings();
    if (!c || !s)
        return [];
    const mineDir = folder(s);
    const root = all ? (s.prefix ? s.prefix + "/" : "") : mineDir;
    const { copies } = await versionsIn(c, root);
    return copies.map((o) => {
        const rest = o.key.slice(root.length).split("/");
        return { key: o.key, name: o.name, machine: all ? (rest.length > 1 ? rest[0] : "") : mineDir.split("/").slice(-2)[0], mine: o.key.startsWith(mineDir),
            size: o.size, at: o.at, versionId: o.versionId, hidden: !o.latest };
    }).sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : a.hidden === b.hidden ? 0 : a.hidden ? 1 : -1));
}
/** The backup's own time, from its name (pharmacy_2026-12-11_020000.sqlite). */
const nameDay = (name) => { const m = BACKUP_RE.exec(name); return m ? { day: `${m[1]}-${m[2]}-${m[3]}`, month: `${m[1]}-${m[2]}` } : null; };
/**
 * Which copies to keep, best first: the newest of each of the last `keepDays` days (newest day first), then the newest
 * of each of the last `keepMonths` months that is not already kept (newest month first). Every other copy has no place
 * (a second version of the same name, too).
 */
export function byWorth(copies, keepDays, keepMonths, now = new Date()) {
    // newest name first; of one name, the current version before a hidden one
    const sorted = [...copies].sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : (a.latest === false ? 1 : 0) - (b.latest === false ? 1 : 0)));
    const dayCut = toLocalIso(new Date(now.getTime() - keepDays * DAY)).slice(0, 10);
    const m0 = new Date(now.getFullYear(), now.getMonth() - keepMonths + 1, 1);
    const monthCut = `${m0.getFullYear()}-${String(m0.getMonth() + 1).padStart(2, "0")}`;
    const days = new Set(), months = new Set(), daily = [], monthly = [];
    for (const c of sorted) {
        const t = nameDay(c.name);
        if (!t)
            continue;
        // a day kept also stands for its month
        if (t.day > dayCut && !days.has(t.day)) {
            days.add(t.day);
            months.add(t.month);
            daily.push(c);
            continue;
        }
        if (keepMonths > 0 && t.month >= monthCut && !months.has(t.month)) {
            months.add(t.month);
            monthly.push(c);
        }
    }
    // the newest copy is always the most worth, whatever the dates say (a server whose clock is far off)
    const first = sorted[0];
    const ranked = [...daily, ...monthly];
    return first && !ranked.includes(first) ? [first, ...ranked] : ranked;
}
/**
 * The plan before an upload: keep the most worth that fits in `room` together with the new backup and a margin of one
 * more copy of its size; delete the rest. A copy locked past `now` (1.71) cannot be deleted: it is kept whatever its
 * worth, and takes its room first. Returns what to delete (ids, oldest first), what stays, and how many daily copies
 * the room holds at this size.
 */
export function planRoom(copies, o) {
    const now = o.now ?? new Date();
    const idOf = (c) => c.id ?? c.key;
    const locked = copies.filter((c) => c.lockedUntil && Date.parse(c.lockedUntil) > now.getTime());
    const keep = locked.map(idOf);
    let used = locked.reduce((n, c) => n + c.size, 0);
    const lockedBytes = used;
    const reserve = 2 * o.newSize;
    for (const c of byWorth(copies.filter((x) => !locked.includes(x)), o.keepDays, o.keepMonths, now)) {
        if (used + c.size + reserve > o.room)
            break;
        keep.push(idOf(c));
        used += c.size;
    }
    const kept = new Set(keep);
    return {
        remove: copies.filter((c) => !kept.has(idOf(c))).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)).map(idOf), // oldest first
        keep, used, lockedBytes,
        fits: lockedBytes + o.newSize + o.newSize <= o.room,
        daysThatFit: o.newSize > 0 ? Math.max(0, Math.floor(o.room / o.newSize) - 1) : null,
    };
}
/**
 * (1.71) How many days a new copy may be locked for: at most `wanted`, and no more than the room holds — a copy is
 * locked each day, so the room must hold a copy for every locked day, today's, the next one and a margin.
 */
export const lockDaysFor = (wanted, room, newSize) => newSize > 0 ? Math.max(0, Math.min(wanted, Math.floor(room / newSize) - 3)) : wanted;
/** This hospital's room in the storage: its size, less what other hospitals' folders use (every version), less 3 %. */
async function roomFor(c, s) {
    const root = s.prefix ? s.prefix + "/" : "", mine = folder(s);
    const { copies, markers, versioned } = await versionsIn(c, root);
    // other files in other folders (not backups) take room too: counted from the plain listing
    const others = (await list(c, root)).filter((o) => !o.key.startsWith(mine) && !BACKUP_RE.test(basename(o.key))).reduce((n, o) => n + o.size, 0)
        + copies.filter((o) => !o.key.startsWith(mine)).reduce((n, o) => n + o.size, 0);
    return { room: Math.max(0, s.limitGb * 1e9 * 0.97 - others), others, mine: copies.filter((o) => o.key.startsWith(mine)),
        markers: markers.filter((m) => m.key.startsWith(mine)), versioned };
}
/**
 * Makes room for a backup of `newSize` bytes before it goes up: deletes the copies of least worth, oldest first, each
 * by its version (its space is freed at once). A locked copy is never asked to go. A key that may not delete, or a
 * backup bigger than the room left, stops the upload with words for the screen. Says how long the new copy may be
 * locked for.
 */
export async function makeRoom(newSize) {
    const c = storage(), s = offsiteSettings();
    if (!c || !s)
        throw new Error("The online backup is not set up");
    const started = Date.now();
    const { room, mine, markers } = await roomFor(c, s);
    const wanted = s.lockDays ?? 30;
    const lockAvailable = wanted > 0 && await lockEnabled(c).catch(() => false);
    if (lockAvailable) {
        // the locks of the copies that can still be locked (made within the longest lock there may be), asked one by one
        const recent = Date.now() - (Math.max(wanted, 30) + 2) * DAY;
        for (const v of mine)
            if (Date.parse(v.at) > recent)
                v.lockedUntil = (await head(c, v.key, v.versionId).catch(() => null))?.lockUntil ?? null;
    }
    const plan = planRoom(mine, { newSize, room, keepDays: s.keepDays, keepMonths: s.keepMonths });
    const gb = (n) => `${(n / 1e9).toFixed(2)} GB`;
    const lockedThrough = mine.map((v) => v.lockedUntil).filter((d) => !!d && Date.parse(d) > Date.now()).sort().at(-1) ?? null;
    if (!plan.fits) {
        throw new Error(plan.lockedBytes > 0
            ? `The backup (${gb(newSize)}) does not fit beside the locked copies (${gb(plan.lockedBytes)}, locked until ${lockedThrough?.slice(0, 10)}) in the room for it online (${gb(room)}): raise the storage size in Admin → Backups`
            : `The backup (${gb(newSize)}) does not fit in the room for it online (${gb(room)}): raise the storage size in Admin → Backups, or free space in the bucket`);
    }
    const byId = new Map(mine.map((v) => [v.id, v]));
    let removed = 0, lockedSkipped = 0;
    for (const id of plan.remove) {
        const v = byId.get(id);
        try {
            await remove(c, v.key, v.versionId);
            removed++;
        }
        catch (e) {
            // a copy locked by an earlier, longer setting: it stays, and will go once its lock ends
            if (lockAvailable && e instanceof S3Error && e.status === 403 && v.versionId && (await head(c, v.key, v.versionId).catch(() => null))?.lockUntil) {
                lockedSkipped++;
                continue;
            }
            record("prune", { ok: false, ms: Date.now() - started, error: e.message, detail: { removed, waiting: plan.remove.length - removed, denied: e instanceof S3Error && e.status === 403 } });
            throw new Error(e instanceof S3Error && e.status === 403
                ? "The key may not delete, so old copies cannot make room: give the key delete rights (Backblaze: Read and Write)"
                : `Could not delete an old copy to make room: ${e.message}`);
        }
    }
    if (removed || lockedSkipped)
        record("prune", { ok: true, ms: Date.now() - started, detail: { removed, lockedSkipped, kept: plan.keep.length, daysThatFit: plan.daysThatFit } });
    // one locked copy a day (locked copies cannot make room): none more while one put up in the last 20 hours is locked
    const lockedToday = mine.some((v) => v.lockedUntil && Date.parse(v.lockedUntil) > Date.now() && Date.now() - Date.parse(v.at) < 20 * 3600_000);
    return { removed, daysThatFit: plan.daysThatFit, room, lockAvailable, lockDays: lockAvailable ? lockDaysFor(wanted, room, newSize) : 0, lockedToday, lockedThrough,
        hidden: hiddenBySomeone(markers) };
}
/** Downloads the newest online copy and opens it with this database's key, as a restore would. Changes nothing. */
export async function testNewest(by) {
    const c = storage(), s = offsiteSettings();
    if (!c || !s)
        throw new Error("The online backup is not set up");
    const started = Date.now();
    let hidden = null;
    try {
        hidden = hiddenBySomeone((await versionsIn(c, folder(s))).markers);
    }
    catch { /* the test below says what is wrong */ }
    const newest = (await onlineCopies(false).catch(() => [])).find((x) => !x.hidden);
    if (!newest)
        return record("test", { ok: false, ms: Date.now() - started, error: hidden ? "Someone deleted the online copies: they are hidden, not gone — see Admin → Backups → Online backup" : "There is no online copy yet", detail: { by, hidden } });
    const tmp = mkdtempSync(join(tmpdir(), "hps-offsite-"));
    try {
        const file = join(tmp, newest.name);
        await getToFile(c, newest.key, file, newest.versionId);
        const meta = await head(c, newest.key, newest.versionId);
        const sha = await fileSha256(file);
        if (meta?.meta.sha256 && meta.meta.sha256 !== sha)
            return record("test", { key: newest.key, size: newest.size, ok: false, ms: Date.now() - started, error: "The downloaded copy is not the file that was uploaded", detail: { by, hidden } });
        const r = await checkBackupFileAsync(file, db().key);
        return record("test", { key: newest.key, size: newest.size, ok: r.ok, ms: Date.now() - started, error: r.error, detail: { by, counts: r.counts, lockUntil: meta?.lockUntil ?? null, hidden } });
    }
    catch (e) {
        return record("test", { key: newest.key, size: newest.size, ok: false, ms: Date.now() - started, error: e.message, detail: { by, hidden } });
    }
    finally {
        rmSync(tmp, { recursive: true, force: true });
    }
}
/** For a download through the server (Admin → Backups → Online copies): only an object of a backup's name; a hidden version too. */
export async function openOnlineCopy(key, versionId) {
    const c = storage(), s = offsiteSettings();
    if (!c || !s)
        throw new Error("The online backup is not set up");
    const root = s.prefix ? s.prefix + "/" : "";
    if (!key.startsWith(root) || key.includes("..") || !BACKUP_RE.test(basename(key)))
        throw new Error("Not an online backup");
    if (versionId != null && !/^[A-Za-z0-9._\-+=/:]{1,200}$/.test(versionId))
        throw new Error("Not an online backup");
    return getStream(c, key, versionId);
}
let busy = false;
/**
 * After each automatic backup (backup.ts autoBackup): the first backup 22 hours after the last good upload goes up, then
 * old copies are cleaned up, and once a week the newest copy is downloaded and opened. Never throws; a failure is
 * recorded and tried again with the next hourly backup.
 */
export async function afterBackup(file) {
    if (busy || !offsiteOn() || serverReplaced())
        return; // (1.76) replaced by its standby: that one's backups go up, not these
    pinFolder();
    const good = lastGood("upload");
    if (good && Date.now() - Date.parse(good.at) < UPLOAD_EVERY_MS)
        return;
    busy = true;
    try {
        const up = await uploadBackup(file, "auto");
        audit(null, "backup.offsite", "backup", basename(file), { ok: up.ok, size: up.size, ms: up.ms, error: up.error, lockUntil: up.detail.lockUntil ?? null });
        if (!up.ok)
            return;
        const tested = lastGood("test");
        if (!tested || Date.now() - Date.parse(tested.at) > TEST_EVERY_MS) {
            const t = await testNewest("auto");
            audit(null, "backup.offsite_test", "backup", t.key ? basename(t.key) : null, { ok: t.ok, error: t.error });
        }
    }
    catch (e) {
        console.error(`[backup] online backup failed: ${String(e?.message ?? e)}`);
    }
    finally {
        busy = false;
    }
}
/** Uploads the newest local backup now (Admin → Backups → Upload now). */
export async function uploadNewest() {
    const b = newestBackup();
    if (!b)
        throw new Error("There is no backup yet: make one first");
    return uploadBackup(join(backupDir(), b.name), "manual");
}
/** What System health, Admin → Backups and the owner's Control say about it. */
export function offsiteStatus() {
    const on = featureOn("offsite_backup"), set = !!storage();
    const up = lastGood("upload"), lastTry = lastOf("upload"), test = lastOf("test"), prune = lastOf("prune");
    const d = (up?.detail ?? {});
    // the latest word on copies someone hid: from the newest upload or test
    const newer = [lastTry, test].filter(Boolean).sort((a, b) => (a.id < b.id ? 1 : -1))[0];
    const hidden = (newer?.detail ?? {}).hidden ?? null;
    const lockedUntil = [d.lockUntil, d.lockedThrough].filter((x) => !!x).sort().at(-1) ?? null;
    return {
        on, set,
        lastUpload: up ? { at: up.at, size: up.size, key: up.key } : null,
        lastTry: lastTry ? { at: lastTry.at, ok: lastTry.ok, error: lastTry.error } : null,
        lastTest: test ? { at: test.at, ok: test.ok, error: test.error } : null,
        // the key may not delete: old copies cannot make room
        deleteDenied: !!prune && !prune.ok && !!prune.detail.denied,
        // how many daily copies the room holds at the size of the last backup
        daysThatFit: d.daysThatFit ?? null,
        roomBytes: d.room ?? null,
        size: up?.size ?? null,
        // (1.71) the protection against ransomware: whether the bucket locks copies, for how long, and until when the newest is safe
        lockAvailable: up ? !!d.lockAvailable : null,
        lockWanted: (offsiteSettings()?.lockDays ?? 30) > 0,
        lockDays: d.lockDays ?? null,
        lockedUntil: lockedUntil && Date.parse(lockedUntil) > Date.now() ? lockedUntil : null,
        // copies someone else deleted (hidden, kept by the lock): the sign of an attack
        hidden,
    };
}
