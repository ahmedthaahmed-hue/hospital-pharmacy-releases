// The machine licence: the app runs only on machines its owner licensed.
//
// A licence is a small document signed with the owner's release key (the same key that signs updates and the off
// switch, tools/release/sign-release.mjs `licence`). It names the machines it is for — by a code derived from the
// operating system's machine id, which lives outside the app folder, so copying the install (or a backup) to another
// computer does not carry it — and how many pharmacy PCs the hospital may connect.
//
//   main server   needs a licence naming its machine code. Without one it works for a 14-day grace period (so an
//                 update that brings licensing never stops a running hospital), then locks with a "licence required"
//                 screen showing its code. The licence is fetched from the releases repo (licences/<code>.licence) or
//                 uploaded on that screen / in Admin -> Updates. The licence also caps how many pharmacy PCs connect.
//   pharmacy PC   is licensed through its main server: every heartbeat confirms it. A PC that has not been confirmed
//                 for the licence's offline allowance (30 days by default) locks until it reaches its server again.
//
// Only compiled installs enforce it (development and tests run from source; tests opt in with HPS_LICENCE=enforce).
// Honest limit: code on a machine someone else controls can be patched; the data stays encrypted with a key sealed to
// the machine (keys.ts), which is the real protection for the data.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { hostname, networkInterfaces, platform } from "node:os";
import { fileURLToPath } from "node:url";
import { sep, win32 } from "node:path";
import { db } from "../db/index.js";
import { nowIso, toLocalIso, toLocalDate, parseLocal } from "../lib/time.js";
import { nodeConfig, updateNodeConfig, secretsDropped } from "./node-config.js";
import { dataPath } from "./paths.js";
import { releasesBase, verifySignature } from "./releases.js";
export const GRACE_DAYS = 14;
export const DEFAULT_OFFLINE_DAYS = 30;
const DAY = 86_400_000;
/** Running compiled code (an installed release) rather than from source. */
const compiled = () => fileURLToPath(import.meta.url).includes(`${sep}dist${sep}`);
/** Whether this install enforces the licence: compiled code (an installed release), or HPS_LICENCE=enforce. */
export function licenceEnforced() {
    if (process.env.HPS_LICENCE === "enforce")
        return true;
    return compiled();
}
const WIN_KEY = "HKLM\\SOFTWARE\\Microsoft\\Cryptography";
function winTools() {
    const sys = win32.join(process.env.SystemRoot ?? process.env.windir ?? "C:\\Windows", "System32");
    const fromReg = (out) => /MachineGuid\s+REG_SZ\s+([0-9A-Fa-f-]{8,})/.exec(out)?.[1]?.toLowerCase() ?? null;
    return [
        // The 64-bit view: the id is not under WOW6432Node, where a 32-bit process would look by default.
        [win32.join(sys, "reg.exe"), ["query", WIN_KEY, "/v", "MachineGuid", "/reg:64"], fromReg],
        [win32.join(sys, "reg.exe"), ["query", WIN_KEY, "/v", "MachineGuid"], fromReg],
        // reg.exe can be blocked by policy ("prevent access to registry editing tools"); .NET reads the same value.
        [win32.join(sys, "WindowsPowerShell", "v1.0", "powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command",
                "[Microsoft.Win32.RegistryKey]::OpenBaseKey('LocalMachine','Registry64').OpenSubKey('SOFTWARE\\Microsoft\\Cryptography').GetValue('MachineGuid')"],
            (out) => /^\s*([0-9A-Fa-f-]{8,})\s*$/.exec(out)?.[1]?.toLowerCase() ?? null],
    ];
}
const macTools = () => [["/usr/sbin/ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"], (out) => /IOPlatformUUID"\s*=\s*"([^"]+)"/.exec(out)?.[1] ?? null]];
/** How the operating system's machine id is read (tests replace it). */
export const machineIdSource = {
    /** Whether this system always has a machine id, so failing to read it is a hiccup rather than "there is none". */
    expected: () => process.platform === "win32" || process.platform === "darwin",
    read() {
        if (process.platform === "linux") {
            for (const f of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
                try {
                    const v = readFileSync(f, "utf8").trim();
                    if (v)
                        return v;
                }
                catch { /* the next file */ }
            }
            return null;
        }
        const tools = process.platform === "win32" ? winTools() : process.platform === "darwin" ? macTools() : [];
        for (const [cmd, args, parse] of tools) {
            try {
                const id = parse(execFileSync(cmd, args, { encoding: "utf8", windowsHide: true, timeout: 8000, stdio: ["ignore", "pipe", "ignore"] }));
                if (id)
                    return id;
            }
            catch { /* the next way */ }
        }
        return null;
    },
};
let code = null;
let retry = null;
const hashCode = (basis) => createHash("sha256").update(`hps-licence-v1|${basis}`).digest("hex").slice(0, 32);
/**
 * This machine's licence code (32 hex characters), or null while the operating system's machine id cannot be read
 * (Windows/macOS: it is read again every minute in the background rather than guessed). HPS_MACHINE_CODE pins the
 * code for tests — only where the licence is not enforced by default (running from source), never in an install.
 */
export function machineCodeOrNull() {
    const o = process.env.HPS_MACHINE_CODE && !compiled() ? normaliseCode(process.env.HPS_MACHINE_CODE) : "";
    if (o)
        return o;
    if (code)
        return code;
    const id = machineIdSource.read();
    if (id)
        return (code = hashCode(`id|${platform()}|${id}`));
    if (!machineIdSource.expected()) {
        // No machine id on this system at all (some Linux installs): the host name and network cards instead.
        const macs = Object.values(networkInterfaces()).flat().filter((n) => n && !n.internal && n.mac && n.mac !== "00:00:00:00:00:00")
            .map((n) => n.mac.toLowerCase()).sort().join(",");
        return (code = hashCode(`host|${platform()}|${hostname()}|${macs}`));
    }
    if (!retry) {
        retry = setTimeout(() => { retry = null; machineCodeOrNull(); }, 60_000);
        retry.unref?.();
    }
    return null;
}
/** This machine's licence code; throws when it cannot be read right now. */
export function machineCode() {
    const c = machineCodeOrNull();
    if (!c)
        throw new Error("This computer's code cannot be read right now — wait a minute and try again, or restart the computer");
    return c;
}
/** Tests only: forget the code read so far. */
export function resetMachineCode() { code = null; if (retry)
    clearTimeout(retry); retry = null; }
/** For reading out or typing: 8 groups of 4. */
export const displayCode = (c = machineCode()) => c.toUpperCase().match(/.{1,4}/g).join("-");
export const normaliseCode = (s) => s.toLowerCase().replace(/[^0-9a-f]/g, "");
/* ---------------- the licence file ---------------- */
const licenceFile = () => dataPath("licence.licence");
/** (1.71) The installed licence file as it is (a move file carries it to the new PC), or null. */
export function installedLicenceText() {
    try {
        return existsSync(licenceFile()) ? readFileSync(licenceFile(), "utf8") : null;
    }
    catch {
        return null;
    }
}
/**
 * Parse and verify a licence file ({ payload, sig }); throws a clear message when it is not usable here. forCode null
 * (this machine's code cannot be read right now) checks everything but the machine.
 */
export function verifyLicenceFile(text, forCode = machineCode()) {
    let env;
    try {
        env = JSON.parse(text);
    }
    catch {
        throw new Error("This is not a licence file");
    }
    if (typeof env?.payload !== "string" || typeof env?.sig !== "string")
        throw new Error("This is not a licence file");
    if (!verifySignature(env.payload, env.sig.trim()))
        throw new Error("This licence is not signed by the system's owner");
    let l;
    try {
        l = JSON.parse(env.payload);
    }
    catch {
        throw new Error("This licence is damaged");
    }
    if (l?.typ !== "hps-licence" || (l.v !== 1 && l.v !== 2) || !Array.isArray(l.machines)
        || (l.v === 2 && (typeof l.expires !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(l.expires))))
        throw new Error("This licence is for a different product or version");
    if (l.v === 1)
        delete l.expires;
    // A licence stops at the end of its last day, with no days after it: a field `graceDays` (signed by a development
    // build of 1.74) is dropped, so it gives none.
    delete l.graceDays;
    if (forCode !== null && !l.machines.map((m) => normaliseCode(String(m))).includes(forCode))
        throw new Error(`This licence is for another computer (this one is ${displayCode(forCode)})`);
    return { licence: l, text };
}
let cache = null;
/**
 * The installed licence for this machine, or null (missing, unsigned, or for another computer). While this machine's
 * code cannot be read (a hiccup reading the Windows machine id) an installed owner-signed licence is trusted, so a
 * licensed hospital does not lock over it; it is checked against the machine again once the code can be read.
 */
export function installedLicence() {
    const f = licenceFile();
    if (!existsSync(f))
        return null;
    try {
        const st = statSync(f);
        const mc = machineCodeOrNull();
        const stamp = `${st.mtimeMs}:${st.size}:${mc}`;
        if (cache && cache.stamp === stamp)
            return cache.licence;
        let licence = null;
        try {
            licence = verifyLicenceFile(readFileSync(f, "utf8"), mc).licence;
        }
        catch {
            licence = null;
        }
        cache = { stamp, licence };
        return licence;
    }
    catch {
        return null;
    }
}
/** Install a licence file on this main server (verified first). */
export function installLicence(text) {
    if (nodeConfig().role === "pharmacy")
        throw new Error("A pharmacy PC is licensed through its main server; install the licence there");
    refuseOldServers(text);
    const { licence } = verifyLicenceFile(text);
    mkdirSync(dataPath(), { recursive: true });
    const tmp = `${licenceFile()}.tmp`;
    writeFileSync(tmp, text, { mode: 0o600 });
    renameSync(tmp, licenceFile());
    cache = null;
    try {
        resetClockHigh(licence);
    }
    catch { /* kept as it was */ }
    rememberTerm();
    try {
        db().run("INSERT INTO audit_log(at, action, entity, details) VALUES (?,?,?,?)", [nowIso(), "system.licence.install", "system", JSON.stringify({ hospital: licence.hospital ?? null, pharmacyPcs: licence.pharmacyPcs ?? null })]);
    }
    catch { /* audit best-effort */ }
    return licence;
}
let lastFetchAt = 0;
/** Fetch this machine's licence from the releases repo (licences/<code>.licence) and install it. */
export async function fetchLicence(force = false) {
    if (!force && Date.now() - lastFetchAt < 30_000)
        throw new Error("Checked a moment ago — try again in half a minute");
    // (only Check online counts towards its half minute: the server's own check at start-up, 1.45, used to make the
    // first press say "Checked a moment ago" and hide whether that check had already installed the licence)
    if (!force)
        lastFetchAt = Date.now();
    return installLicence(await downloadLicence());
}
/** This machine's licence as published in the releases repo (licences/<code>.licence), not yet checked or installed. */
async function downloadLicence(forCode = machineCode()) {
    const c = new AbortController();
    const t = setTimeout(() => c.abort(), 15000);
    try {
        const r = await fetch(`${releasesBase()}/licences/${forCode}.licence`, { signal: c.signal, cache: "no-store" });
        if (r.status === 404)
            throw new Error(`No licence has been published for this computer yet (${displayCode()}) — send this code to the system's owner`);
        if (!r.ok)
            throw new Error(`Could not reach the licence server (${r.status})`);
        return await r.text();
    }
    catch (e) {
        if (e?.name === "AbortError")
            throw new Error("Could not reach the licence server (timed out)");
        // fetch's own network failure says only "fetch failed"
        if (e instanceof TypeError)
            throw new Error("Could not reach the licence server — check this computer's internet connection, or upload the licence file");
        throw e;
    }
    finally {
        clearTimeout(t);
    }
}
/**
 * (1.74) The main server's own look for its licence (start-up and every 30 minutes, services.ts). Without a working
 * licence (grace period, ended, none) it takes whatever the owner published, as before. Licensed, it now looks too, so
 * a renewal or more pharmacy PCs published before the end are taken at once: before, a renewal waited until the old
 * licence had ended (the hospital locked at midnight until the next look) and more PCs until someone pressed Check
 * online. Then only a licence issued after the installed one is taken (never an older one of this machine served in
 * its place), and the same file is not installed (and audited) again.
 */
export async function refreshLicence() {
    const s = licenceStatus().state;
    if (s === "not_required")
        return "kept";
    const have = installedLicence();
    if (s !== "licensed" && !have) {
        await fetchLicence(true);
        return "installed";
    }
    const text = await downloadLicence();
    // (1.74) the same file again (an ended licence, looked for every 30 minutes) is not installed and audited again
    // each time
    if (!have || text.trim() === (installedLicenceText() ?? "").trim())
        return "kept";
    const { licence } = verifyLicenceFile(text);
    if (s === "licensed" && !newerIssue(licence, have))
        return "kept";
    installLicence(text);
    return "installed";
}
const issued = (l) => { const t = l.issuedAt ? Date.parse(l.issuedAt) : NaN; return Number.isFinite(t) ? t : null; };
/** Whether `next` was issued after `have` (one without a date of issue is never taken over one in place). */
export function newerIssue(next, have) {
    const n = issued(next), h = issued(have);
    return n !== null && (h === null || n > h);
}
/* ---------------- state ---------------- */
const META = (k) => db().get("SELECT value FROM schema_meta WHERE key = ?", [k])?.value;
const realNowIso = () => toLocalIso(new Date()); // not nowIso(): a request replayed from a pharmacy PC runs at an old time
const parseOr = (s, fallback) => {
    try {
        const t = s ? parseLocal(s.slice(0, 19)).getTime() : NaN;
        return Number.isFinite(t) ? t : fallback;
    }
    catch {
        return fallback;
    }
};
/**
 * When this main server first ran on this machine without a licence (the start of its grace period). Kept per machine
 * code in the database: a database restored onto a replacement server (old one broken) gets that machine its own grace
 * period instead of locking at once, while the same machine never gets a second one.
 */
/**
 * The latest time this server has seen (ms): now, or later if the clock was set back since. Kept in the database,
 * written when it moves on by more than an hour, so a licence's end date cannot be put off by turning the clock back.
 *
 * (1.74) A time is kept only once the clock has run on steadily from it for half an hour, measured against the
 * process's own monotonic clock (which nobody can set). Before, one look at a wrong time (a PC set to 2030 by mistake
 * for a minute) was kept for ever: it ended a licence with an end date for good. Such a jump
 * now counts only while it lasts. Setting the clock back still gains nothing: the true time was kept as it went by.
 * (The mark kept by an earlier version is put right by the next licence the owner issues: installLicence.)
 */
const STEADY_MS = 30 * 60_000, STEADY_SLACK_MS = 2 * 60_000;
let clockCandidate = null;
function clockHigh() {
    const now = Date.now(), mono = performance.now();
    const seen = parseOr(META(CLOCK_HIGH), 0);
    if (now > seen + 3_600_000) {
        const c = clockCandidate;
        const steady = !!c && Math.abs((now - c.wall) - (mono - c.mono)) <= STEADY_SLACK_MS;
        if (c && steady && mono - c.mono >= STEADY_MS) {
            db().untracked(() => db().run("INSERT OR REPLACE INTO schema_meta(key, value) VALUES (?, ?)", [CLOCK_HIGH, realNowIso()]));
            clockCandidate = null;
        }
        else if (!steady)
            clockCandidate = { wall: now, mono };
    }
    return Math.max(now, seen);
}
const CLOCK_HIGH = "licence_clock_high", CLOCK_RESET = "licence_clock_reset_issued";
/** (tests) forget the time waiting to be kept */
export function resetClockCandidate() { clockCandidate = null; }
/**
 * (1.74) A licence the owner issued after any before it (its signed issuedAt) brings a mark that ran ahead back to the
 * later of now and that date. Only a newer issue does it, once: reinstalling an old licence file cannot reset it, so
 * the mark cannot be lowered to stretch a licence; a hospital whose mark ran ahead asks the owner for a fresh licence.
 */
function resetClockHigh(l) {
    const t = issued(l);
    if (t === null)
        return;
    const done = Number(META(CLOCK_RESET) ?? 0);
    if (Number.isFinite(done) && t <= done)
        return;
    const to = Math.max(Date.now(), t);
    db().untracked(() => db().tx(() => {
        if (parseOr(META(CLOCK_HIGH), 0) > to)
            db().run("INSERT OR REPLACE INTO schema_meta(key, value) VALUES (?, ?)", [CLOCK_HIGH, toLocalIso(new Date(to))]);
        db().run("INSERT OR REPLACE INTO schema_meta(key, value) VALUES (?, ?)", [CLOCK_RESET, String(t)]);
    }));
}
function graceSince(mc) {
    const key = `licence_grace_since:${mc ?? "unreadable"}`;
    const v = META(key);
    if (v)
        return new Date(parseOr(v, Date.now()));
    const now = realNowIso();
    db().untracked(() => db().run("INSERT OR IGNORE INTO schema_meta(key, value) VALUES (?, ?)", [key, now]));
    return parseLocal(now);
}
const graceEndKey = (mc) => `licence_grace_end:${mc ?? "unreadable"}`;
/**
 * (1.76) The last moment a PC that takes over from this main server (its standby, takeover.ts, or a move: server-move.ts) may work without a licence
 * of its own: the end of this server's licence or of its grace period. The hospital gets 14 days to have the licence moved
 * to the new PC, never days its licence did not have. Null: no such end.
 */
export function graceCeiling() {
    const s = licenceStatus();
    if (s.state === "licensed")
        return s.expires ? `${s.expires}T23:59:59` : null;
    return s.state === "grace" ? s.graceUntil : s.state === "unlicensed" ? realNowIso() : null;
}
/** (1.76) A standby took over here, or a server was moved here: its grace period ends then at the latest. */
export function limitGrace(end) {
    const key = graceEndKey(machineCodeOrNull());
    if (end)
        db().untracked(() => db().run("INSERT OR REPLACE INTO schema_meta(key, value) VALUES (?, ?)", [key, end]));
    else
        db().untracked(() => db().run("DELETE FROM schema_meta WHERE key = ?", [key]));
}
/* ---------------- (1.78) a backup restored onto another computer ---------------- */
// A move and a take-over carry the end of the old server's licence with them (graceCeiling). A backup did not, so a
// restore onto a new PC gave it 14 days even when the licence had ended. The main server now keeps that end in its own
// database (`licence_term`, so every backup holds it), and a PC that opens the database of another machine follows it.
//
// A backup is older than a move file, though: the licence may have been renewed after it was made. So
//   - an end still ahead holds at once, as after a move;
//   - an end that had passed when the backup was made holds at once;
//   - an end that passed between the backup and the restore does not lock anyone until the owner's published licence
//     for the old server shows that it was not renewed (looked for at once, then every 30 minutes);
//   - a renewal found there, or its file uploaded here, puts the end off, whichever of these it was.
const TERM = "licence_term", TERM_CHECK = "licence_term_check";
const readTerm = (key) => {
    try {
        const t = JSON.parse(META(key) ?? "null");
        return t && typeof t.machine === "string" && (t.end === null || typeof t.end === "string") ? t : null;
    }
    catch {
        return null;
    }
};
const keep = (key, value) => db().untracked(() => value === null
    ? db().run("DELETE FROM schema_meta WHERE key = ?", [key])
    : db().run("INSERT OR REPLACE INTO schema_meta(key, value) VALUES (?, ?)", [key, value]));
const endOfDay = (day) => `${day}T23:59:59`;
/** Keeps this main server's machine and the end of its licence (or grace period) in the database, for its backups. */
export function rememberTerm() {
    try {
        if (!licenceEnforced() || nodeConfig().role !== "server")
            return;
        const machine = machineCodeOrNull();
        if (!machine)
            return;
        const s = licenceStatus();
        const t = { machine, end: s.expires ? endOfDay(s.expires) : s.graceUntil, issuedAt: installedLicence()?.issuedAt ?? null, ended: s.state === "unlicensed" };
        const v = JSON.stringify(t);
        if (META(TERM) !== v)
            keep(TERM, v);
    }
    catch (e) {
        console.warn(`[licence] its end could not be kept for the backups: ${e?.message ?? e}`);
    }
}
/**
 * At a main server's start and after a restore: when the database is another machine's (a backup restored here, or a
 * file put here by hand), this PC follows the end that machine's licence had. After a move or a take-over there is
 * nothing to do: they said the end themselves (limitGrace) and kept this machine's own.
 */
export function followTerm() {
    try {
        if (!licenceEnforced() || nodeConfig().role !== "server")
            return;
        const mc = machineCodeOrNull(), t = readTerm(TERM);
        if (!mc)
            return;
        if (t && t.machine !== mc) {
            const passed = t.end != null && parseOr(t.end, Infinity) <= Date.now();
            limitGrace(passed && !t.ended ? null : t.end);
            keep(TERM_CHECK, t.end ? JSON.stringify(t) : null);
        }
        rememberTerm();
    }
    catch (e) {
        console.warn(`[licence] the restored database's licence could not be read: ${e?.message ?? e}`);
    }
}
/** The old server's licence, as the owner signed it, says until when it really ran: a renewal, or that there was none. */
function settleTerm(text) {
    const t = readTerm(TERM_CHECK);
    if (!t)
        return undefined;
    const { licence } = verifyLicenceFile(text, t.machine);
    const known = t.issuedAt ? Date.parse(t.issuedAt) : NaN, at = issued(licence);
    // (one issued before the licence the backup knew of says nothing about what came after it)
    if (Number.isFinite(known) && (at === null || at < known))
        return undefined;
    const end = licence.expires ? endOfDay(licence.expires) : null;
    limitGrace(end);
    keep(TERM_CHECK, end ? JSON.stringify({ ...t, end, issuedAt: licence.issuedAt ?? t.issuedAt, ended: false }) : null);
    rememberTerm();
    return end;
}
/** Looks for the old server's licence in the releases repo (after a restore, then every 30 minutes; services.ts). */
export async function checkOldServersLicence() {
    if (nodeConfig().role !== "server" || !readTerm(TERM_CHECK))
        return;
    if (installedLicence()) {
        keep(TERM_CHECK, null);
        return;
    } // this PC has its own now
    settleTerm(await downloadLicence(readTerm(TERM_CHECK).machine));
}
/** An uploaded licence that names the server this one was restored from: not installed here, but its end counts. */
function refuseOldServers(text) {
    const mc = machineCodeOrNull();
    if (!mc || !readTerm(TERM_CHECK))
        return;
    try {
        verifyLicenceFile(text, mc);
        return;
    }
    catch { /* not this PC's: the old server's? */ }
    let end;
    try {
        end = settleTerm(text);
    }
    catch {
        return;
    } // (neither: installLicence says why)
    if (end === undefined)
        return;
    throw new Error(end
        ? `This is the old main server's licence, so it was not installed here. It shows that this server may work until its own licence arrives, up to ${end.slice(0, 10)}. Ask the system's owner for a licence for this computer's code: ${displayCode(mc)}.`
        : `This is the old main server's licence, so it was not installed here. It shows that this server may work until its own licence arrives. Ask the system's owner for a licence for this computer's code: ${displayCode(mc)}.`);
}
export function licenceStatus() {
    const role = nodeConfig().role;
    const mc = machineCodeOrNull();
    const base = { machineCode: mc ? displayCode(mc) : "", hospital: null, pharmacyPcs: null, offlineDays: DEFAULT_OFFLINE_DAYS, graceUntil: null, message: null, expires: null };
    if (!licenceEnforced() || role === "unset")
        return { ...base, state: "not_required", required: false };
    if (role === "pharmacy") {
        const c = nodeConfig();
        const days = c.licenceOfflineDays ?? DEFAULT_OFFLINE_DAYS;
        // The allowance runs from the main server's last confirmation. A PC that has none yet (set up, or updated, before
        // licensing) starts it now; so does one whose confirmation lies in the future (a clock that was wrong, or an edited
        // node.json), which would otherwise never run out.
        let lastMs = parseOr(c.licenceConfirmedAt, NaN);
        // (Not when this PC's sealed node.json was changed or deleted, 1.37: that would hand out a new allowance each time.)
        if (!Number.isFinite(lastMs) && secretsDropped())
            lastMs = 0;
        else if (!Number.isFinite(lastMs) || lastMs > Date.now() + 3_600_000) {
            lastMs = Date.now();
            updateNodeConfig({ licenceConfirmedAt: realNowIso() });
        }
        const stale = Date.now() - lastMs > days * DAY;
        return { ...base, offlineDays: days, required: true, state: stale ? "unlicensed" : "licensed",
            message: stale ? `This PC has not reached its main server for more than ${days} days. Connect it to the hospital network so the main server can confirm its licence.` : null };
    }
    const l = installedLicence();
    if (l) {
        const lic = { ...base, required: true, hospital: l.hospital ?? null, pharmacyPcs: l.pharmacyPcs ?? null, offlineDays: l.offlineDays ?? DEFAULT_OFFLINE_DAYS, expires: l.expires ?? null };
        // A licence with an end date (1.44, e.g. a demo for a month) stops after its last day. No 14-day grace period then:
        // that would be a free fortnight more. Measured against the latest time this server has seen, so turning the clock
        // back does not stretch it; a renewed licence is fetched like a missing one (services.ts).
        const today = toLocalDate(new Date(clockHigh()));
        if (l.expires && today > l.expires) {
            return { ...lic, state: "unlicensed",
                message: `This computer's licence ended on ${l.expires}. Ask the system's owner to renew it${mc ? `; this computer's code is ${displayCode(mc)}` : ""}.` };
        }
        return { ...lic, state: "licensed" };
    }
    // (1.76) on a standby that took over, a PC the server was moved to, or (1.78) one its backup was restored on: never past the last day of the licence (or the grace period) of the server it replaced
    const until = new Date(Math.min(graceSince(mc).getTime() + GRACE_DAYS * DAY, parseOr(META(graceEndKey(mc)), Infinity)));
    // (1.73) against the latest time this server has seen, as a licence's end date is: turning the clock back kept a
    // server with no licence in its grace period for ever
    const inGrace = clockHigh() < until.getTime();
    return { ...base, required: true, state: inGrace ? "grace" : "unlicensed", graceUntil: toLocalIso(until),
        message: inGrace ? null : mc ? `This computer needs a licence from the system's owner. Send them this computer's code: ${displayCode(mc)}.`
            : "This computer's code cannot be read right now, so its licence cannot be checked. Restart the computer; if this stays, contact the system's owner." };
}
/**
 * (1.74) Days left on a licence that ends (0 on its last day), or null: it does not end, or none is in place. The
 * hospital is told from 14 days before (System health): until then only the owner's Control saw the end coming.
 */
export function licenceDaysLeft(l, today = toLocalDate(new Date())) {
    if (l.state !== "licensed" || !l.expires)
        return null;
    return Math.round((Date.parse(`${l.expires}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / DAY);
}
/**
 * (1.74) The pharmacy PCs over the licence's cap: when more are active than it allows (a licence renewed for fewer PCs),
 * the newest ones over it (the last added to the network; connecting one again does not move it) are read only (hub.ts heartbeat), and Admin → Network and System
 * health name them. Empty when there is no cap or the PCs fit.
 */
export function overCapNodes() {
    const max = pharmacyPcLimit();
    if (max == null)
        return [];
    const active = db().all(`SELECT n.id, n.name, l.name pharmacy, n.registered_at registeredAt FROM nodes n LEFT JOIN locations l ON l.id = n.location_id
      WHERE n.status = 'active' ORDER BY n.id`);
    return active.slice(max);
}
/** Main server: how many pharmacy PCs the licence allows (null = no limit, e.g. during the grace period). */
export function pharmacyPcLimit() {
    if (!licenceEnforced())
        return null;
    const n = installedLicence()?.pharmacyPcs;
    return typeof n === "number" && n >= 0 ? n : null;
}
/** Pharmacy PC: the main server confirmed this PC's licence (heartbeat). Written at most hourly. */
export function confirmFromServer(offlineDays) {
    const c = nodeConfig();
    const last = parseOr(c.licenceConfirmedAt, 0);
    const days = typeof offlineDays === "number" && offlineDays > 0 ? offlineDays : DEFAULT_OFFLINE_DAYS;
    // abs: a confirmation stamped by a clock that ran ahead is replaced once the clock is right again
    if (Math.abs(Date.now() - last) > 3_600_000 || c.licenceOfflineDays !== days)
        updateNodeConfig({ licenceConfirmedAt: realNowIso(), licenceOfflineDays: days });
}
