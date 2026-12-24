// The standby server (release 1.76), the standby PC's side: keeping the full copy of the main server (standby.ts).
//
//   <data>/standby/copy-<id>.sqlite   the main server's whole database, encrypted with the main server's own key
//   <data>/standby/copy.json          when it was made and checked; and, sealed with a key from this PC's db.key, the key
//                                     that opens it, the certificate, the id and the licence (standby.ts StandbyManifest)
//
// A new copy is downloaded beside the one in place, checked (it is the file that was sent, it opens, no page is damaged)
// and only then takes its place, so a download that breaks off never leaves this PC with nothing. The copy goes as soon
// as the main server says this PC is not its standby, or no longer one of its PCs.
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { db } from "../db/index.js";
import { toLocalIso } from "../lib/time.js";
import { nodeConfig, updateNodeConfig } from "./node-config.js";
import { dataPath } from "./paths.js";
import { appVersion } from "./version.js";
import { appPort } from "./first-run.js";
import { runWorker } from "./workers.js";
import { machineCodeOrNull } from "./licence.js";
import { hubFetch } from "./pharmacy-agent.js";
import { openManifest, staleCopy } from "./standby.js";
const dir = () => dataPath("standby");
const infoFile = () => join(dir(), "copy.json");
function info() {
    try {
        return JSON.parse(readFileSync(infoFile(), "utf8"));
    }
    catch {
        return null;
    }
}
function writeInfo(i) {
    const tmp = `${infoFile()}.tmp`;
    writeFileSync(tmp, JSON.stringify(i), { mode: 0o600, flush: true });
    renameSync(tmp, infoFile());
}
const copyFileOf = (id) => join(dir(), `copy-${id}.sqlite`);
/** The copy in place with what opens it, or null (none, or sealed for another connection of this PC). */
export function openCopy() {
    const i = info(), key = db().key;
    if (!i || !key || !/^[0-9a-f-]{36}$/.test(i.id) || !existsSync(copyFileOf(i.id)))
        return null;
    const manifest = openManifest(i.sealed, key, nodeConfig().nodeUuid);
    return manifest && manifest.id === i.id ? { file: copyFileOf(i.id), manifest, asOf: i.asOf, checkedAt: i.checkedAt } : null;
}
export function dropCopy() { rmSync(dir(), { recursive: true, force: true }); }
let chosen = null, busy = false, error = null;
let last = { at: 0, ms: 0, failed: false };
/** For this PC's own screens (never what is in the copy). Null: this PC is not the standby and holds no copy. */
export function copyStatus() {
    if (nodeConfig().role !== "pharmacy")
        return null;
    const i = info();
    if (!i && !chosen)
        return null;
    return { asOf: i?.asOf ?? null, checkedAt: i?.checkedAt ?? null, size: i?.size ?? null, stale: staleCopy(i?.asOf), error };
}
/** Three minutes between two looks, ten times as long as the last copy took on a big database, a quarter of an hour at most. */
export function copyDue(l, now, every = Number(process.env.HPS_STANDBY_EVERY_S ?? 180) * 1000) {
    return !l.at || now - l.at >= (l.failed ? every : Math.min(Math.max(every, 10 * l.ms), Math.max(every, 15 * 60_000)));
}
/** Each round with the main server (pharmacy-agent.ts): what it says of this PC, and a fresh copy when one is due. */
export async function keepCopy(serverUrl, token, state) {
    const url = typeof state?.standbyUrl === "string" ? state.standbyUrl : undefined;
    if (typeof state?.standby === "boolean" && nodeConfig().standbyUrl !== url)
        updateNodeConfig({ standbyUrl: url });
    if (typeof state?.standby !== "boolean")
        return; // (a main server from before 1.76)
    chosen = state.standby;
    if (!chosen) {
        if (existsSync(dir())) {
            dropCopy();
            console.info("[standby] this PC is not the standby server: the copy is deleted");
        }
        error = null;
        last = { at: 0, ms: 0, failed: false };
        return;
    }
    if (busy || !copyDue(last, Date.now()))
        return;
    busy = true;
    const t0 = Date.now();
    try {
        const have = openCopy();
        const r = await hubFetch(serverUrl, "/api/sync/standby/prepare", { method: "POST", token, timeoutMs: 15 * 60_000,
            body: { have: have ? info().revision : null, version: appVersion(), port: appPort(), machineCode: machineCodeOrNull() } });
        if (r.unchanged) {
            writeInfo({ ...info(), asOf: String(r.asOf) });
            error = null;
            last = { at: Date.now(), ms: 0, failed: false };
            return;
        }
        if (r.wait === "version") {
            error = "Waiting for this PC to update to the main server's version";
            last = { at: Date.now(), ms: 0, failed: false };
            return;
        }
        await take(serverUrl, token, r);
        error = null;
        last = { at: Date.now(), ms: Date.now() - t0, failed: false };
    }
    catch (e) {
        error = String(e?.message ?? e).slice(0, 300);
        last = { at: Date.now(), ms: 0, failed: true };
        await hubFetch(serverUrl, "/api/sync/standby/report", { method: "POST", token, body: { ok: false, error } }).catch(() => { });
    }
    finally {
        busy = false;
    }
}
async function take(serverUrl, token, r) {
    const m = db().key ? openManifest(String(r.sealed), db().key, nodeConfig().nodeUuid) : null;
    if (!m || m.id !== r.id)
        throw new Error("The copy was not made for this PC: connect this PC again");
    mkdirSync(dir(), { recursive: true });
    // what a stop in the middle left behind
    const keep = info()?.id;
    for (const f of readdirSync(dir()))
        if (f !== "copy.json" && !(keep && f === `copy-${keep}.sqlite`))
            rmSync(join(dir(), f), { force: true });
    // (room for this copy, and for the one a take-over makes of it)
    let free = Infinity;
    try {
        const s = statfsSync(dir());
        free = s.bavail * s.bsize;
    }
    catch { /* not known: the download says */ }
    if (free < 2 * m.size + 500 * 1024 * 1024)
        throw new Error("This PC's disk does not have enough free space for the copy of the main server");
    const file = copyFileOf(m.id);
    try {
        await hubFetch(serverUrl, `/api/sync/standby/copy/${m.id}`, { method: "GET", raw: true, token, toFile: file, timeoutMs: 60 * 60_000 });
        await runWorker(import.meta.url, "standby-worker", { op: "check", file, key: m.dbKey, sha256: m.sha256 });
    }
    catch (e) {
        rmSync(file, { force: true });
        throw e;
    }
    if (chosen === false) {
        dropCopy();
        return;
    } // (no longer the standby since it began)
    writeInfo({ id: m.id, asOf: m.asOf, checkedAt: toLocalIso(new Date()), size: m.size, revision: m.revision, sealed: String(r.sealed) });
    if (keep)
        rmSync(copyFileOf(keep), { force: true });
    await hubFetch(serverUrl, "/api/sync/standby/report", { method: "POST", token, body: { ok: true, id: m.id, error: null } });
}
/** The main server says this PC is turned off or no longer one of its PCs: it keeps no copy of the hospital. */
export function notOurPc() { if (existsSync(dir())) {
    dropCopy();
    chosen = false;
    console.info("[standby] this PC was turned off or removed on the main server: the copy is deleted");
} }
/** (tests) */
export function resetCopyState() { chosen = null; busy = false; error = null; last = { at: 0, ms: 0, failed: false }; }
