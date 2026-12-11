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
//   says how many fit. The key must be allowed to delete; the bucket must keep only the last version of a file
//   (Backblaze's lifecycle setting), or a deleted copy would still take room.
// - The key's secret is kept in the database (schema_meta, like the assistant's API key): never shown again, never sent
//   to a pharmacy PC, never readable from the owner's remote access (admin.backups is REMOTE_NEVER).
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { featureOn } from "../../core/feature-gate.js";
import { settingStr } from "../../core/settings.js";
import { db } from "../../db/index.js";
import { audit } from "../../lib/http.js";
import { fileSha256, getStream, getToFile, head, list, normaliseEndpoint, putFile, regionOf, remove, S3Error } from "../../lib/s3.js";
import { nowIso, toLocalIso } from "../../lib/time.js";
import { displayCode, machineCodeOrNull } from "../../platform/licence.js";
import { appVersion } from "../../platform/version.js";
import { BACKUP_RE, backupDir, listBackups } from "./backup.js";
import { checkBackupFile } from "./backup-check.js";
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
/** This installation's folder in the storage (its machine code: the same on its licence and in the owner's Control). */
export function folder(s = offsiteSettings()) {
    const code = machineCodeOrNull();
    const prefix = (s?.prefix ?? "hospital-pharmacy").replace(/^\/+|\/+$/g, "");
    return `${prefix ? prefix + "/" : ""}${code ? displayCode(code) : "no-machine-code"}/`;
}
/** Saves where to upload. A secret left empty keeps the one saved before. */
export function saveOffsite(o) {
    const endpoint = normaliseEndpoint(o.endpoint);
    const s = {
        endpoint, region: o.region?.trim() || regionOf(endpoint), bucket: o.bucket.trim(), prefix: (o.prefix ?? "hospital-pharmacy").trim().replace(/^\/+|\/+$/g, ""),
        keyId: o.keyId.trim(), keepDays: Math.min(365, Math.max(1, Math.floor(o.keepDays ?? 30))), keepMonths: Math.min(120, Math.max(0, Math.floor(o.keepMonths ?? 12))),
        limitGb: Math.min(100_000, Math.max(0.001, Number(o.limitGb ?? 10) || 10)),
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
export async function testStorage(c, prefix) {
    const dir = folder({ endpoint: c.endpoint, region: c.region, bucket: c.bucket, prefix, keyId: c.keyId, keepDays: 30, keepMonths: 12, limitGb: 10 });
    try {
        const copies = (await list(c, dir)).filter((o) => BACKUP_RE.test(basename(o.key))).length;
        const tmp = mkdtempSync(join(tmpdir(), "hps-offsite-"));
        try {
            const f = join(tmp, "connection-test.txt");
            (await import("node:fs")).writeFileSync(f, `Hospital Pharmacy online backup: connection test ${nowIso()}\n`);
            await putFile(c, `${dir}connection-test.txt`, { path: f, size: statSync(f).size, sha256: await fileSha256(f) });
        }
        finally {
            rmSync(tmp, { recursive: true, force: true });
        }
        return { ok: true, copies };
    }
    catch (e) {
        return { ok: false, error: e.message };
    }
}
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
/** Uploads one backup file and asks for it again: its size and SHA-256 must be the file's. */
export async function uploadBackup(file, by) {
    const c = storage();
    if (!c)
        throw new Error("The online backup is not set up");
    const started = Date.now();
    const key = `${folder()}${basename(file)}`;
    try {
        const size = statSync(file).size, sha256 = await fileSha256(file);
        // room first, so the storage never fills: the copies of least worth go before the new one comes
        const room = await makeRoom(size);
        await putFile(c, key, { path: file, size, sha256 }, {
            sha256, version: appVersion(), made: toLocalIso(statSync(file).mtime),
            // ASCII only in metadata: the hospital's (Arabic) name is sent percent-encoded
            hospital: encodeURIComponent(settingStr("hospital.name") || "").slice(0, 400),
        });
        const there = await head(c, key);
        const ok = !!there && there.size === size && (there.meta.sha256 ?? sha256) === sha256;
        return record("upload", { key, size, ok, ms: Date.now() - started, error: ok ? null : "The online copy is not the same as the backup",
            detail: { by, sha256, removed: room.removed, daysThatFit: room.daysThatFit, room: room.room } });
    }
    catch (e) {
        return record("upload", { key, ok: false, ms: Date.now() - started, error: e.message, detail: { by } });
    }
}
/** This hospital's copies in the storage (or every hospital's in the bucket's prefix), newest first. */
export async function onlineCopies(all = false) {
    const c = storage(), s = offsiteSettings();
    if (!c || !s)
        return [];
    const mineDir = folder(s);
    const root = all ? (s.prefix ? s.prefix + "/" : "") : mineDir;
    return (await list(c, root)).filter((o) => BACKUP_RE.test(basename(o.key))).map((o) => {
        const rest = o.key.slice(root.length).split("/");
        return { key: o.key, name: basename(o.key), machine: all ? (rest.length > 1 ? rest[0] : "") : mineDir.split("/").slice(-2)[0], mine: o.key.startsWith(mineDir),
            size: o.size, at: o.lastModified };
    }).sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0));
}
/** The backup's own time, from its name (pharmacy_2026-12-11_020000.sqlite). */
const nameDay = (name) => { const m = BACKUP_RE.exec(name); return m ? { day: `${m[1]}-${m[2]}-${m[3]}`, month: `${m[1]}-${m[2]}` } : null; };
/**
 * Which copies to keep, best first: the newest of each of the last `keepDays` days (newest day first), then the newest
 * of each of the last `keepMonths` months that is not already kept (newest month first). Every other copy has no place.
 */
export function byWorth(copies, keepDays, keepMonths, now = new Date()) {
    const sorted = [...copies].sort((a, b) => (a.name < b.name ? 1 : -1));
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
 * more copy of its size (a copy deleted today can take room for a day while the storage forgets it); delete the rest.
 * Returns what to delete, what stays, and how many daily copies the room holds at this size.
 */
export function planRoom(copies, o) {
    const ranked = byWorth(copies, o.keepDays, o.keepMonths, o.now);
    const keep = [];
    let used = 0;
    const reserve = 2 * o.newSize;
    for (const c of ranked) {
        if (used + c.size + reserve > o.room)
            break;
        keep.push(c.key);
        used += c.size;
    }
    const kept = new Set(keep);
    return {
        remove: copies.filter((c) => !kept.has(c.key)).sort((a, b) => (a.name < b.name ? -1 : 1)).map((c) => c.key), // oldest first
        keep, used,
        fits: o.newSize + o.newSize <= o.room,
        daysThatFit: o.newSize > 0 ? Math.max(0, Math.floor(o.room / o.newSize) - 1) : null,
    };
}
/** This hospital's room in the storage: its size, less what other hospitals' folders use, less 3 %. */
async function roomFor(c, s) {
    const root = s.prefix ? s.prefix + "/" : "", mine = folder(s);
    const all = await list(c, root);
    const others = all.filter((o) => !o.key.startsWith(mine)).reduce((n, o) => n + o.size, 0);
    const mineCopies = all.filter((o) => o.key.startsWith(mine) && BACKUP_RE.test(basename(o.key))).map((o) => ({ key: o.key, name: basename(o.key), size: o.size }));
    return { room: Math.max(0, s.limitGb * 1e9 * 0.97 - others), others, mine: mineCopies };
}
/**
 * Makes room for a backup of `newSize` bytes before it goes up: deletes the copies of least worth, oldest first. A key
 * that may not delete, or a backup bigger than the whole room, stops the upload with words for the screen.
 */
export async function makeRoom(newSize) {
    const c = storage(), s = offsiteSettings();
    if (!c || !s)
        throw new Error("The online backup is not set up");
    const started = Date.now();
    const { room, mine } = await roomFor(c, s);
    const plan = planRoom(mine, { newSize, room, keepDays: s.keepDays, keepMonths: s.keepMonths });
    if (!plan.fits) {
        const gb = (n) => `${(n / 1e9).toFixed(2)} GB`;
        throw new Error(`The backup (${gb(newSize)}) does not fit in the room for it online (${gb(room)}): raise the storage size in Admin → Backups, or free space in the bucket`);
    }
    let removed = 0;
    for (const k of plan.remove) {
        try {
            await remove(c, k);
            removed++;
        }
        catch (e) {
            record("prune", { ok: false, ms: Date.now() - started, error: e.message, detail: { removed, waiting: plan.remove.length - removed, denied: e instanceof S3Error && e.status === 403 } });
            throw new Error(e instanceof S3Error && e.status === 403
                ? "The key may not delete, so old copies cannot make room: give the key delete rights (Backblaze: Read and Write)"
                : `Could not delete an old copy to make room: ${e.message}`);
        }
    }
    if (removed)
        record("prune", { ok: true, ms: Date.now() - started, detail: { removed, kept: plan.keep.length, daysThatFit: plan.daysThatFit } });
    return { removed, daysThatFit: plan.daysThatFit, room };
}
/** Downloads the newest online copy and opens it with this database's key, as a restore would. Changes nothing. */
export async function testNewest(by) {
    const c = storage();
    if (!c)
        throw new Error("The online backup is not set up");
    const started = Date.now();
    const newest = (await onlineCopies(false).catch(() => []))[0];
    if (!newest)
        return record("test", { ok: false, ms: Date.now() - started, error: "There is no online copy yet", detail: { by } });
    const tmp = mkdtempSync(join(tmpdir(), "hps-offsite-"));
    try {
        const file = join(tmp, newest.name);
        await getToFile(c, newest.key, file);
        const meta = await head(c, newest.key);
        const sha = await fileSha256(file);
        if (meta?.meta.sha256 && meta.meta.sha256 !== sha)
            return record("test", { key: newest.key, size: newest.size, ok: false, ms: Date.now() - started, error: "The downloaded copy is not the file that was uploaded", detail: { by } });
        const r = checkBackupFile(file, db().key);
        return record("test", { key: newest.key, size: newest.size, ok: r.ok, ms: Date.now() - started, error: r.error, detail: { by, counts: r.counts } });
    }
    catch (e) {
        return record("test", { key: newest.key, size: newest.size, ok: false, ms: Date.now() - started, error: e.message, detail: { by } });
    }
    finally {
        rmSync(tmp, { recursive: true, force: true });
    }
}
/** For a download through the server (Admin → Backups → Online copies): only an object of a backup's name. */
export async function openOnlineCopy(key) {
    const c = storage(), s = offsiteSettings();
    if (!c || !s)
        throw new Error("The online backup is not set up");
    const root = s.prefix ? s.prefix + "/" : "";
    if (!key.startsWith(root) || key.includes("..") || !BACKUP_RE.test(basename(key)))
        throw new Error("Not an online backup");
    return getStream(c, key);
}
let busy = false;
/**
 * After each automatic backup (backup.ts autoBackup): the first backup 22 hours after the last good upload goes up, then
 * old copies are cleaned up, and once a week the newest copy is downloaded and opened. Never throws; a failure is
 * recorded and tried again with the next hourly backup.
 */
export async function afterBackup(file) {
    if (busy || !offsiteOn())
        return;
    const good = lastGood("upload");
    if (good && Date.now() - Date.parse(good.at) < UPLOAD_EVERY_MS)
        return;
    busy = true;
    try {
        const up = await uploadBackup(file, "auto");
        audit(null, "backup.offsite", "backup", basename(file), { ok: up.ok, size: up.size, ms: up.ms, error: up.error });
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
    const b = listBackups()[0];
    if (!b)
        throw new Error("There is no backup yet: make one first");
    return uploadBackup(join(backupDir(), b.name), "manual");
}
/** What System health, Admin → Backups and the owner's Control say about it. */
export function offsiteStatus() {
    const on = featureOn("offsite_backup"), set = !!storage();
    const up = lastGood("upload"), lastTry = lastOf("upload"), test = lastOf("test"), prune = lastOf("prune");
    return {
        on, set,
        lastUpload: up ? { at: up.at, size: up.size, key: up.key } : null,
        lastTry: lastTry ? { at: lastTry.at, ok: lastTry.ok, error: lastTry.error } : null,
        lastTest: test ? { at: test.at, ok: test.ok, error: test.error } : null,
        // the key may not delete: old copies cannot make room
        deleteDenied: !!prune && !prune.ok && !!prune.detail.denied,
        // how many daily copies the room holds at the size of the last backup
        daysThatFit: up?.detail?.daysThatFit ?? null,
        roomBytes: up?.detail?.room ?? null,
    };
}
