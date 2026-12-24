// System health (release 1.8): one page that says whether the system is well, for the admin who looks after it —
// each line green, amber or red with what to do. The database, disk space, backups (made, checked, copied), pharmacy
// PCs and their sync, updates, the licence, the clock, HTTPS and two-step sign-in for administrators.
import { statfsSync, statSync } from "node:fs";
import { engineStatus } from "../../platform/window-engine.js";
import { appIconStatus } from "../../platform/app-icon.js";
import { settingStr } from "../../core/settings.js";
import { featureOn } from "../../core/feature-gate.js";
import { relayContact, relayUrl } from "../../platform/phone.js";
import { labelFontStatus } from "../../platform/label-font.js";
import { dirname, resolve } from "node:path";
import { db } from "../../db/index.js";
import { nowIso, toLocalIso } from "../../lib/time.js";
import { nodeConfig } from "../../platform/node-config.js";
import { appVersion } from "../../platform/version.js";
import { updateStatus } from "../../platform/updater.js";
import { licenceStatus, overCapNodes, pharmacyPcLimit } from "../../platform/licence.js";
import { supportLine } from "../../platform/support.js";
/** (1.74) What to do about pharmacy PCs over the licence's number. */
const overCapHint = (max) => `The licence allows ${max} pharmacy PC${max === 1 ? "" : "s"}: the newest connected over that are read only. Turn off a PC you no longer use (Admin → Network), or ask the system's owner for a licence with more PCs.`;
import { accessOf } from "../../auth/access.js";
import { backupDir, intervalMs, newestBackup } from "./backup.js";
import { checkBackupFileAsync, copyDir, dirExists, recentChecks } from "./backup-check.js";
import { offsiteStatus } from "./offsite.js";
import { settingBool } from "../../core/settings.js";
import { tlsInfo } from "../../platform/tls-state.js";
import { recentClockBack } from "../../platform/pc-clock.js";
import { standbyHealth } from "./health-standby.js";
const GB = 1024 ** 3;
const fmtBytes = (n) => (n >= GB ? `${(n / GB).toFixed(1)} GB` : `${Math.round(n / 1024 ** 2)} MB`);
const hoursAgo = (iso) => (Date.now() - new Date(iso).getTime()) / 3600_000;
function freeSpace(p) { try {
    const s = statfsSync(p);
    return s.bavail * s.bsize;
}
catch {
    return null;
} }
/**
 * (1.74) The clock, and whether it is behind work already recorded. A server whose clock went back (a flat CMOS battery,
 * a wrong hand setting) judges expiry by it, so it dispenses expired stock without a word, times doses and backups
 * wrongly and lets sessions run on. Nothing else showed it: the clock line only checked the time zone.
 */
export function clockItem(d, now) {
    const value = `${toLocalIso(now).replace("T", " ")} (${Intl.DateTimeFormat().resolvedOptions().timeZone})`;
    const newest = d.get("SELECT MAX(at) AS at FROM audit_log")?.at;
    if (newest && newest > toLocalIso(new Date(now.getTime() + 10 * 60_000)))
        return { key: "clock", group: "System", label: "Clock and time zone", level: "danger",
            value: `${value}: behind work already recorded at ${newest.replace("T", " ").slice(0, 16)}`,
            hint: "Set this computer's date and time right: expiry dates, dose times and backups follow it. If the clock was ahead earlier and is right now, this clears by itself then" };
    return { key: "clock", group: "System", label: "Clock and time zone", level: process.env.TZ && process.env.TZ !== "Africa/Cairo" ? "warn" : "ok", value };
}
export async function healthReport() {
    const d = db();
    const role = nodeConfig().role;
    const items = [];
    const add = (i) => items.push(i);
    // ---- the app
    add({ key: "version", group: "System", label: "Version", level: "info", value: `${appVersion()} (${role === "pharmacy" ? "pharmacy PC" : "main server"}), running ${Math.round(process.uptime() / 3600)} h` });
    const rss = process.memoryUsage().rss;
    add({ key: "memory", group: "System", label: "Memory used", level: rss > 1.5 * GB ? "warn" : "ok", value: fmtBytes(rss), hint: rss > 1.5 * GB ? "Restart the app at a quiet time" : undefined });
    add(clockItem(d, new Date()));
    // ---- database and disk
    if (d.file !== ":memory:") {
        const file = resolve(process.cwd(), d.file);
        const size = (p) => { try {
            return statSync(p).size;
        }
        catch {
            return 0;
        } };
        add({ key: "db", group: "Database", label: "Database size", level: "ok", value: `${fmtBytes(size(file))} (+ ${fmtBytes(size(`${file}-wal`))} log)` });
        const free = freeSpace(dirname(file));
        if (free != null)
            add({ key: "disk", group: "Database", label: "Free space on the data disk", level: free < 2 * GB ? "danger" : free < 10 * GB ? "warn" : "ok",
                value: fmtBytes(free), hint: free < 10 * GB ? "Free some space: the database and its backups grow every day" : undefined });
    }
    const integrity = d.get("SELECT value FROM schema_meta WHERE key = 'health.integrity'")?.value;
    if (integrity) {
        const j = JSON.parse(integrity);
        add({ key: "integrity", group: "Database", label: "Database check", level: j.result === "ok" ? "ok" : "danger", value: `${j.result === "ok" ? "No damage found" : j.result.slice(0, 120)} (${j.at.replace("T", " ").slice(0, 16)})`,
            hint: j.result === "ok" ? undefined : `Restore the newest checked backup (Admin → Backups) and ${supportLine()}` });
    }
    else
        add({ key: "integrity", group: "Database", label: "Database check", level: "info", value: "Not checked yet — press Check the database" });
    // ---- backups (main server)
    if (role !== "pharmacy" && d.file !== ":memory:") {
        const last = newestBackup();
        const every = intervalMs() / 3600_000;
        add({ key: "backup", group: "Backups", label: "Newest backup", level: !last ? "danger" : hoursAgo(last.at) > every * 3 ? "danger" : hoursAgo(last.at) > every * 1.5 ? "warn" : "ok",
            value: last ? `${last.at.replace("T", " ").slice(0, 16)} (${fmtBytes(last.size)})` : "None", hint: !last ? "Make a backup now in Admin → Backups" : undefined });
        const free = freeSpace(backupDir());
        if (free != null)
            add({ key: "backup_disk", group: "Backups", label: "Free space for backups", level: free < 2 * GB ? "danger" : free < 5 * GB ? "warn" : "ok", value: fmtBytes(free) });
        const check = recentChecks(1)[0];
        add({ key: "backup_check", group: "Backups", label: "Last backup check", level: !check ? "warn" : check.ok ? "ok" : "danger",
            value: check ? `${check.ok ? "Opened and checked" : check.error ?? "Failed"} — ${check.file} (${check.at.replace("T", " ").slice(0, 16)})` : "No backup checked yet",
            hint: check && !check.ok ? "Look at Admin → Backups: a backup that cannot be opened would not restore" : undefined });
        const cdir = copyDir();
        if (!cdir)
            add({ key: "backup_copy", group: "Backups", label: "Copy to a second place", level: "warn", value: "Not set", hint: "Set a USB disk or a shared folder on another PC in Settings → Backups: a backup on the same disk is lost with it" });
        else {
            const lastCopy = d.get("SELECT at, copy_ok, error FROM backup_checks WHERE copied_to IS NOT NULL OR (copy_ok IS NULL AND error LIKE 'Could not copy%') ORDER BY id DESC LIMIT 1");
            const there = await dirExists(cdir);
            add({ key: "backup_copy", group: "Backups", label: "Copy to a second place", level: !there ? "danger" : lastCopy && !lastCopy.copy_ok ? "danger" : "ok",
                value: `${cdir}${there ? "" : " — not reachable"}${lastCopy ? ` · last copy ${lastCopy.copy_ok ? "OK" : "failed"} ${String(lastCopy.at).replace("T", " ").slice(0, 16)}` : ""}`,
                hint: !there ? "Plug in the backup disk, or check the shared folder and its permissions" : undefined });
        }
        const test = d.get("SELECT at, ok, file FROM backup_checks WHERE kind = 'restore_test' ORDER BY id DESC LIMIT 1");
        add({ key: "restore_test", group: "Backups", label: "Last restore test", level: !test ? "warn" : !test.ok ? "danger" : hoursAgo(test.at) > 24 * 31 ? "warn" : "ok",
            value: test ? `${test.ok ? "Passed" : "Failed"} — ${test.file} (${String(test.at).slice(0, 10)})` : "Never", hint: !test || hoursAgo(test.at) > 24 * 31 ? "Test a restore once a month (Admin → Backups)" : undefined });
        // (1.70) the online backup (offsite.ts): a copy outside the building, for a fire, a theft or ransomware
        if (featureOn("offsite_backup")) {
            const o = offsiteStatus();
            if (!o.set)
                add({ key: "offsite", group: "Backups", label: "Online backup", level: "warn", value: "Not set up",
                    hint: "Set up the online storage in Admin → Backups → Online backup: every backup here is lost with the building" });
            else {
                const age = o.lastUpload ? hoursAgo(o.lastUpload.at) : null;
                const failing = o.lastTry && !o.lastTry.ok;
                add({ key: "offsite", group: "Backups", label: "Online backup", level: age == null ? "danger" : age > 72 ? "danger" : age > 30 ? "warn" : "ok",
                    value: `${o.lastUpload ? `Last ${o.lastUpload.at.replace("T", " ").slice(0, 16)}${o.lastUpload.size ? ` (${fmtBytes(o.lastUpload.size)})` : ""}` : "Nothing uploaded yet"}`
                        + `${o.daysThatFit != null ? ` · room for about ${o.daysThatFit} days` : ""}${failing ? ` · last try failed: ${o.lastTry.error ?? ""}` : ""}`,
                    hint: age == null || age > 30 ? "Look at Admin → Backups → Online backup (no internet, or the key or bucket changed?)" : undefined });
                // (1.71) the protection against ransomware: copies locked so nobody can delete them
                if (o.lastUpload)
                    add({ key: "offsite_lock", group: "Backups", label: "Online copies locked", level: o.lockedUntil ? "ok" : o.lockWanted ? "warn" : "ok",
                        value: o.lockedUntil ? `Until ${o.lockedUntil.slice(0, 10)}${o.lockDays ? ` (each day's copy for ${o.lockDays} days)` : ""}`
                            : o.lockAvailable === false && o.lockWanted ? "No: the bucket has no Object Lock" : o.lockWanted ? "No copy locked now" : "Turned off",
                        hint: !o.lockedUntil && o.lockWanted ? "Turn on Object Lock on the bucket (Backblaze: the bucket's settings → Object Lock), then make a new key: ransomware could delete unlocked copies" : undefined });
                if (o.hidden)
                    add({ key: "offsite_hidden", group: "Backups", label: "Online copies deleted", level: "danger",
                        value: `${o.hidden.count} deleted by someone else, last ${o.hidden.at.replace("T", " ").slice(0, 16)} (UTC)`,
                        hint: "The server does not delete copies this way: someone with the key did — check this PC for ransomware and change the key. Locked copies are only hidden: Admin → Backups → Online backup lists them" });
                if (o.lastTest)
                    add({ key: "offsite_test", group: "Backups", label: "Online copy opened", level: o.lastTest.ok ? (hoursAgo(o.lastTest.at) > 24 * 14 ? "warn" : "ok") : "danger",
                        value: `${o.lastTest.ok ? "Downloaded and opened" : o.lastTest.error ?? "Failed"} (${o.lastTest.at.slice(0, 10)})` });
            }
        }
    }
    // ---- (1.76) the standby server, on the main server and on the standby PC
    for (const i of standbyHealth())
        add(i);
    // ---- pharmacy PCs (main server)
    if (role === "server") {
        const nodes = d.all("SELECT id, name, status, last_seen_at, pending_ops, failed_ops, version, offline_since, tls, clock_back FROM nodes ORDER BY name");
        // (1.74) more PCs active than the licence allows: the newest over it are read only (licence.ts overCapNodes)
        const over = new Set(overCapNodes().map((o) => o.id));
        const max = pharmacyPcLimit();
        for (const n of nodes) {
            if (n.status !== "active")
                continue;
            const ago = n.last_seen_at ? hoursAgo(n.last_seen_at) * 60 : Infinity;
            const capped = over.has(n.id);
            const back = recentClockBack(n.clock_back); // (1.75) platform/pc-clock.ts
            const level = capped || ago > 60 ? "danger" : ago > 5 || n.failed_ops > 0 || back ? "warn" : "ok";
            add({ key: `node_${n.id}`, group: "Pharmacy PCs", label: n.name, level,
                value: `${capped ? "Read only: over the licence's PCs · " : ""}${ago <= 5 ? "Online" : n.last_seen_at ? `Last seen ${String(n.last_seen_at).replace("T", " ").slice(0, 16)}` : "Never connected"} · ${n.version ?? "?"}`
                    + `${n.pending_ops ? ` · ${n.pending_ops} waiting` : ""}${n.failed_ops ? ` · ${n.failed_ops} failed` : ""}${n.tls ? " · encrypted" : " · not encrypted yet"}`
                    + `${back ? ` · its clock went back from ${back.from.replace("T", " ").slice(0, 16)} to ${back.to.replace("T", " ").slice(0, 16)}` : ""}`,
                hint: capped ? overCapHint(max) : ago > 60 ? "Check the PC is on and on the network" : n.failed_ops ? "See Admin → Network → Sync problems"
                    : back ? "Set that PC's date and time right. Work done there since then may carry the wrong time: Admin → Audit log shows who was working" : undefined });
        }
        if (max != null) {
            const active = nodes.filter((n) => n.status === "active").length;
            add({ key: "licence_pcs", group: "Pharmacy PCs", label: "Pharmacy PCs the licence allows", level: over.size ? "danger" : "ok",
                value: `${active} of ${max} in use${over.size ? ` · read only: ${nodes.filter((n) => over.has(n.id)).map((n) => n.name).join(", ")}` : ""}`,
                hint: over.size ? overCapHint(max) : undefined });
        }
        if (!nodes.length)
            add({ key: "nodes", group: "Pharmacy PCs", label: "Pharmacy PCs", level: "info", value: "None connected" });
        const open = d.get("SELECT COUNT(*) n FROM sync_issues WHERE resolved_at IS NULL")?.n ?? 0;
        add({ key: "sync_issues", group: "Pharmacy PCs", label: "Sync problems", level: open ? "warn" : "ok", value: open ? `${open} not resolved` : "None", hint: open ? "Admin → Network → Sync problems" : undefined });
    }
    // ---- (1.52) ready for work: the phone relay, and the catalogue and kits filled in
    if (role === "server") {
        if (featureOn("phone_app")) {
            const url = relayUrl();
            const phones = d.get("SELECT COUNT(*) n FROM phone_devices WHERE status = 'active'")?.n ?? 0;
            add({ key: "phone_relay", group: "Phones", label: "Phone relay", level: !url ? "warn" : relayContact.ok ? "ok" : relayContact.at ? "danger" : "warn",
                value: !url ? "No relay address yet" : relayContact.ok ? `Connected (${String(relayContact.at).replace("T", " ").slice(0, 16)})`
                    : relayContact.at ? `Cannot reach it: ${relayContact.error ?? ""}`.slice(0, 160) : "Connecting…",
                hint: !url ? "The owner publishes it (docs/RELAY-SERVER.md); Admin → Updates → Check now fetches it"
                    : !relayContact.ok && relayContact.at ? "Phones cannot reach the hospital: check this PC's internet" : undefined });
            add({ key: "phones", group: "Phones", label: "Linked phones", level: "info", value: String(phones) });
        }
        const toComplete = d.get(`SELECT COUNT(*) n FROM items i WHERE i.active = 1 AND (
        COALESCE(TRIM(i.form), '') = '' OR COALESCE(TRIM(i.unit), '') = '' OR COALESCE(TRIM(i.class), '') = ''
        OR (COALESCE(TRIM(i.active_ingredient), '') = '' AND COALESCE(i.form, '') NOT IN ('مستلزمات', 'خيوط')))`)?.n ?? 0;
        add({ key: "items_to_complete", group: "Data", label: "Items missing details", level: toComplete ? "warn" : "ok",
            value: toComplete ? `${toComplete} ${toComplete === 1 ? "item" : "items"}` : "None", hint: toComplete ? "Items → Complete details" : undefined });
        const noKit = d.get(`SELECT COUNT(*) n FROM operations o WHERE o.active = 1 AND NOT EXISTS (
        SELECT 1 FROM operation_kits k JOIN operation_kit_lines l ON l.kit_id = k.id WHERE k.operation_id = o.id AND k.active = 1)`)?.n ?? 0;
        add({ key: "operations_without_kit", group: "Data", label: "Operations without a kit", level: noKit ? "warn" : "ok",
            value: noKit ? `${noKit} ${noKit === 1 ? "operation" : "operations"}` : "None", hint: noKit ? "Operations → The hospital's standard kits, or build the kit on the operation" : undefined });
    }
    // ---- (1.54) the app's own window (Windows PCs): installed by the PC itself when its installer predates it
    const w = engineStatus();
    if (w.state !== "not_windows")
        add({ key: "app_window", group: "System", label: "The app's own window",
            level: w.state === "present" ? "ok" : w.state === "failed" ? "danger" : "warn",
            value: w.state === "present" ? "Installed" : w.state === "installing" ? "Being installed…" : w.state === "failed" ? `Could not install it: ${w.error ?? ""}` : "Not installed yet",
            hint: w.state === "present" ? undefined : "This PC installs it by itself (the main server's download, or the internet); running this PC's installer again also does it" });
    // ---- (1.56) the hospital's logo as the icon of the app's shortcuts and window on this PC
    const ic = appIconStatus();
    if (ic.state !== "none" && settingStr("hospital.logo"))
        add({ key: "app_icon", group: "System", label: "The logo as this PC's app icon",
            level: ic.state === "logo" ? "ok" : ic.state === "failed" ? "danger" : "warn",
            value: ic.state === "logo" ? "Done" : ic.state === "failed" ? `Could not make it: ${ic.error ?? ""}` : "Not yet",
            hint: ic.state === "logo" ? undefined : "This PC makes it by itself within ten minutes of the logo changing, and tries again after a failure" });
    // ---- labels (1.52): without the licensed font the labels print in another, and do not match the old ones
    const font = labelFontStatus();
    add({ key: "label_font", group: "Labels", label: "Label font (Hacen Eltaroute Text)", level: font.present ? "ok" : "danger",
        value: font.present ? (font.source === "uploaded" ? "Uploaded" : "Installed on this PC") : "Missing",
        hint: font.present ? undefined : role === "pharmacy" ? "It comes from the main server once an admin uploads it there (Admin → Labels)" : "Upload it in Admin → Labels: every pharmacy PC then takes it from here" });
    // ---- updates and licence
    const u = updateStatus();
    add({ key: "update", group: "Updates and licence", label: "Updates", level: u.killed ? "danger" : u.updateAvailable ? "warn" : u.lastResult === "failed" ? "warn" : "ok",
        value: u.killed ? `Turned off: ${u.lockMessage ?? ""}` : u.updateAvailable ? `${u.latestVersion} is available` : u.lastCheckAt ? `Up to date (checked ${String(u.lastCheckAt).replace("T", " ").slice(0, 16)})` : "Not checked yet",
        hint: u.updateAvailable ? "Install it from Admin → Updates" : u.lastResult === "failed" ? `Could not reach the releases site: ${u.lastError ?? ""}` : undefined });
    const l = licenceStatus();
    if (l.required)
        add({ key: "licence", group: "Updates and licence", label: "Licence", ...licenceLine(l, nowIso().slice(0, 10)) });
    // ---- security
    const tls = tlsInfo();
    if (role === "server")
        add({ key: "https", group: "Security", label: "Encrypted network (HTTPS)", level: tls ? "ok" : "warn",
            value: tls ? `On — certificate ${tls.fingerprint.slice(0, 23)}…, valid until ${tls.validTo.slice(0, 10)}` : "Off", hint: tls ? undefined : "HTTPS is on unless the server was started with HPS_NO_TLS=1: remove that and restart the server" });
    if (role === "pharmacy")
        add({ key: "https", group: "Security", label: "Encrypted link to the main server", level: nodeConfig().serverCert ? "ok" : "warn",
            value: nodeConfig().serverCert ? "On (the main server's certificate is pinned)" : "Plain HTTP", hint: nodeConfig().serverCert ? undefined : "This PC switches at its next sync with the main server (one from release 1.8 on)" });
    const admins = d.all("SELECT id, role, role_id, totp_enabled FROM users WHERE active = 1").filter((x) => {
        const a = accessOf(x);
        return a.owner || [...a.perms].some((p) => p.startsWith("admin."));
    });
    const without = admins.filter((a) => !a.totp_enabled).length;
    add({ key: "totp", group: "Security", label: "Two-step sign-in for administrators", level: without === 0 ? "ok" : settingBool("auth.totp_admins") ? "warn" : "info",
        value: admins.length ? `${admins.length - without} of ${admins.length} use it` : "No administrators",
        hint: without ? "Each administrator turns it on from their own menu → Two-step sign-in" : undefined });
    const idle = Number(d.get("SELECT value FROM settings WHERE key = 'auth.idle_lock_minutes'")?.value ?? 15);
    add({ key: "idle", group: "Security", label: "Screen lock when idle", level: idle > 0 ? "ok" : "warn", value: idle > 0 ? `After ${idle} minutes` : "Off", hint: idle > 0 ? undefined : "Settings → Security → Lock the screen after" });
    const rank = { danger: 3, warn: 2, ok: 1, info: 0 };
    const overall = items.reduce((w, i) => (rank[i.level] > rank[w] ? i.level : w), "ok");
    return { at: nowIso(), overall, items };
}
/** A full check of the database pages (minutes on a large database): kept for the health page. */
/**
 * (1.74) Checked on a connection of its own in a worker: on the main server's thread it stopped every PC for the whole
 * check (8 s on five years of a 300-bed hospital, more as the database grows).
 */
export async function checkDatabase() {
    const d = db();
    let result;
    if (d.file === ":memory:")
        result = String(d.raw.pragma("quick_check", { simple: true }) ?? "");
    else {
        const r = await checkBackupFileAsync(resolve(process.cwd(), d.file), d.key);
        result = r.integrity || r.error || "The check gave no answer";
    }
    const at = nowIso();
    db().run("INSERT OR REPLACE INTO schema_meta(key, value) VALUES ('health.integrity', ?)", [JSON.stringify({ at, result })]);
    return { result, at };
}
/**
 * The licence's line in System health. (1.74) A licence with an end date says so for its last 30 days: the day after it,
 * every PC of the hospital stops at the licence screen (licence.ts, no grace period), and before this the line read
 * "Licensed" until that morning.
 */
export function licenceLine(l, today) {
    if (l.state === "grace")
        return { level: "warn", value: `Not licensed yet — works until ${String(l.graceUntil).slice(0, 10)}`, hint: l.message ?? undefined };
    // an ended licence (or none after the first 14 days) locks the system (updater.ts lockState)
    if (l.state !== "licensed")
        return { level: "danger", value: "Not licensed",
            hint: `${l.message ?? ""} The system stays locked until a licence is installed. Or ${supportLine()}.`.trim() };
    const to = `Licensed${l.hospital ? ` to ${l.hospital}` : ""}`;
    if (!l.expires)
        return { level: "ok", value: to };
    const left = Math.round((Date.parse(`${l.expires}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000);
    if (left > 30)
        return { level: "ok", value: `${to}, until ${l.expires}` };
    // warn in the last 30 days, red in the last 3
    return { level: left <= 3 ? "danger" : "warn", value: `${to} — its last day is ${l.expires} (${left === 0 ? "today" : left === 1 ? "1 day left" : `${left} days left`})`,
        hint: `Ask the system's owner to renew it, or ${supportLine()}. After its last day the system locks until the new licence is installed.` };
}
