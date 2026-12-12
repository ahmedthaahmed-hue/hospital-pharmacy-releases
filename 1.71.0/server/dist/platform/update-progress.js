// How far an update being installed on this PC has got (release 1.19), and which update was installed last. Every
// screen shows it — the sign-in, setup and locked screens too — through the public GET /api/local/update-progress:
// a bar that cannot be closed while the files download, are checked and staged, and the app restarts into them, then
// "Updated to …" once the new version answers. Nothing here can stop an update; it only reports it.
//
// Phases and their share of the bar: preparing (0–2 %), downloading the signed package (2–80 %), staging the checked
// files (80–95 %), restarting (95 %, then 100 % once the new version is up, shown by the screens). The time left
// (release 1.21) comes from how fast the bar has moved so far, plus the restart.
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { nowIso } from "../lib/time.js";
import { appVersion, compareVersions } from "./version.js";
import { dataPath } from "./paths.js";
const SHARE = { preparing: [0, 2], downloading: [2, 80], staging: [80, 95], restarting: [95, 95] };
/** How long restarting into the new version takes, about (the screens count it down themselves once it restarts). */
export const RESTART_SECONDS = 20;
let current = null;
let startedMs = 0;
let failure = null;
function percentOf(p) {
    const [a, b] = SHARE[p.phase];
    const part = p.bytesTotal > 0 ? p.bytes / p.bytesTotal : p.filesTotal > 0 ? p.files / p.filesTotal : 0;
    return Math.round((a + (b - a) * Math.min(1, part)) * 10) / 10;
}
const set = (patch) => {
    if (!current)
        return;
    current = { ...current, ...patch };
    current.percent = percentOf(current);
};
/** An update to `to` starts here (it cannot be stopped once started; it either restarts into it or fails). */
export function beginUpdate(to, opts) {
    failure = null;
    startedMs = Date.now();
    current = { from: appVersion(), to, phase: "preparing", percent: 0, files: 0, filesTotal: 0, bytes: 0, bytesTotal: 0, ...opts, startedAt: nowIso(), etaSeconds: null };
}
/** A phase starts: how many files and bytes it has to go through. */
export function updatePhase(phase, filesTotal, bytesTotal, version) {
    if (!current || (version && version !== current.to))
        return;
    set({ phase, files: 0, filesTotal, bytes: 0, bytesTotal });
}
/** One more file of the phase is done (`version`: only for the update in progress — a PC's download is shared). */
export function updateFileDone(bytes, version) {
    if (!current || (version && version !== current.to))
        return;
    set({ files: current.files + 1, bytes: current.bytes + bytes });
}
/** (1.64) Where the update comes from after all (a pharmacy PC whose main server has no package: the internet). */
export function updateSource(source) { set({ source }); }
/** Staged: the app restarts into the new version a moment from now. */
export function updateRestarting() { set({ phase: "restarting", files: 0, filesTotal: 0, bytes: 0, bytesTotal: 0 }); }
/** It could not be installed: the app keeps running the version it has. */
export function updateFailed(message) {
    if (current) {
        failure = { to: current.to, message, at: nowIso() };
        noteOutcome({ to: current.to, from: current.from, result: "failed", why: message, at: failure.at });
    }
    current = null;
}
/* ---------------- the update installed last (kept in a file of this PC, not in the database copy) ---------------- */
const RUNNING = () => dataPath("running-version.json");
const LAST = () => dataPath("last-update.json");
function readJson(file) {
    // (a byte-order mark, which Windows PowerShell writes, is not JSON)
    try {
        return existsSync(file) ? JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")) : null;
    }
    catch {
        return null;
    }
}
/**
 * At start-up: a newer version than the one this PC ran last means an update was just installed — remembered with
 * its time, so the screens can say "Updated to …".
 */
export function noteStartedVersion(now = nowIso()) {
    const before = readJson(RUNNING())?.version;
    const v = appVersion();
    try {
        if (before && before !== v && compareVersions(v, before) > 0) {
            writeFileSync(LAST(), JSON.stringify({ from: before, to: v, at: now }));
            noteOutcome({ to: v, from: before, result: "installed", why: null, at: now });
        }
        if (before !== v)
            writeFileSync(RUNNING(), JSON.stringify({ version: v, since: now }));
    }
    catch { /* a read-only data folder: nothing to show */ }
}
/**
 * (1.64) At start-up: an update the launcher could not put in place, or one that never started and was taken back out
 * (deploy/launch.ps1 writes update-failed.json): the screens say so, as for any update that failed here.
 */
export function noteLauncherFailure() {
    const f = readJson(dataPath("update-failed.json"));
    if (f) {
        failure = { to: String(f.to ?? ""), message: launcherMessage(f), at: typeof f.at === "string" ? f.at : nowIso() };
        noteOutcome({ to: failure.to, from: appVersion(), result: f.complete === false ? "rollback_incomplete" : "rolled_back", why: failure.message, at: failure.at });
    }
    try {
        rmSync(dataPath("update-failed.json"), { force: true });
    }
    catch { /* shown this time anyway */ }
}
/** What the screens say about an update the launcher took back out (kind "swap": it could not be put in place; "start": it never started). */
export function launcherMessage(f) {
    const to = String(f.to ?? "").slice(0, 40), detail = String(f.detail ?? "").slice(0, 300);
    if (f.complete === false)
        return `The update to ${to} did not take, and going back was not complete (${detail}). Reinstall this PC with its installer: the data folder is kept.`;
    return f.kind === "start"
        ? `Version ${to} did not start, so this PC went back to the version it had, with its data as it was (${detail}).`
        : `The update to ${to} could not be put in place, so this PC went back to the version it had (${detail}).`;
}
/**
 * (1.64) This version answers: written once the server listens, so the launcher knows a version it just put in place
 * works (and keeps it). From then on going back would lose work done in it, so the database copies the launcher kept
 * for that (rollback-…/db) are dropped.
 */
export function noteServing() {
    try {
        writeFileSync(dataPath("serving.json"), JSON.stringify({ version: appVersion(), at: nowIso(), pid: process.pid }));
        for (const d of readdirSync(dataPath()))
            if (d.startsWith("rollback-"))
                rmSync(join(dataPath(d), "db"), { recursive: true, force: true });
    }
    catch { /* a read-only data folder */ }
}
const OUTCOME = () => dataPath("update-outcome.json");
function noteOutcome(o) {
    try {
        writeFileSync(OUTCOME(), JSON.stringify({ ...o, to: o.to.slice(0, 40), why: o.why ? o.why.slice(0, 300) : null }));
    }
    catch { /* a read-only data folder */ }
}
export function lastOutcome() {
    const o = readJson(OUTCOME());
    return o && typeof o.to === "string" && typeof o.at === "string" && ["installed", "failed", "rolled_back", "rollback_incomplete"].includes(o.result) ? o : null;
}
export function lastUpdate() {
    const l = readJson(LAST());
    return l && l.to === appVersion() && typeof l.from === "string" && typeof l.at === "string" ? l : null;
}
/** About how long is left: the rest of the bar (to 95 %) at the pace so far, then the restart. */
function etaOf(p, now) {
    if (p.phase === "restarting")
        return RESTART_SECONDS;
    const elapsed = (now - startedMs) / 1000;
    if (p.percent < 3 || elapsed < 2)
        return null;
    return Math.max(1, Math.round((elapsed * Math.max(0, 95 - p.percent)) / p.percent + RESTART_SECONDS));
}
/** What the screens show (public). */
export function updateProgressReport(now = Date.now()) {
    return { version: appVersion(), progress: current && { ...current, etaSeconds: etaOf(current, now) }, failure, lastUpdate: lastUpdate() };
}
/** Tests: start from nothing. */
export function resetUpdateProgress() { current = null; failure = null; }
