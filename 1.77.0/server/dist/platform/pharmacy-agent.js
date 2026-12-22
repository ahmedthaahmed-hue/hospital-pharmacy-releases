// Pharmacy PC side of the network. A pharmacy PC always serves the UI and API from its own encrypted copy of the
// database, so it keeps working when the main server or the network is down. In the background it:
//   - sends the work done here to the main server, in order (the outbox), so the hospital database stays complete;
//   - once the outbox is empty, refreshes its copy from the main server (central changes, other pharmacies): only what
//     changed (platform/delta.ts), or the whole copy when there is any doubt, and once a day;
//   - reports its state every ~15 s, and learns whether an admin has turned this PC off.
// Online vs offline only changes whether this syncing is flowing; the pharmacist's screens never stop.
import { isAnonymousReport } from "../modules/quality/anonymous.js";
import { scrubSafetyBody } from "../core/safety.js";
import { labelFontFile, saveLabelFont } from "./label-font.js";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { request as httpsRequest } from "node:https";
import { certMac, heartbeatMac, isTlsFailure, peerCertificate } from "./tls.js";
import { findMovedServer, findServers, serverAt } from "./discovery.js";
import { PIN_TRIES } from "../auth/limits.js";
import { rmSync, createWriteStream } from "node:fs";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { db, adoptDatabase, keyFileFor } from "../db/index.js";
import { nowIso, now, toLocalIso, addDays } from "../lib/time.js";
import { noticeOf } from "./owner-notice.js";
import { takeSupportContact } from "./support.js";
import { nodeConfig, updateNodeConfig, resealNodeConfig } from "./node-config.js";
import { isDemo } from "../db/demo.js";
import { appVersion, compareVersions } from "./version.js";
import { dataPath, dbFile } from "./paths.js";
import { saveKey } from "./keys.js";
import { applyRemoteLock, lockState, RESTART_DELAY_MS, releaseFileFromInternet, stageServerVersion } from "./updater.js";
import { fetchControlSigned, fetchManifestSigned } from "./releases.js";
import { namedVersions } from "./rollout.js";
import { beginUpdate, updateFailed } from "./update-progress.js";
import { reserveOfflineIds, offlineCounters, rewriteOfflineIds } from "./ids.js";
import { OFFLINE_ID_BASE } from "../db/versioned.js";
import { confirmFromServer } from "./licence.js";
import { applyDelta, DELTA_FORMAT, FULL_COPY_EVERY_MS, originOf, sealRequest } from "./delta.js";
import { runWorker } from "./workers.js";
import { noteServerReign } from "./reign.js";
import { keepCopy, notOurPc } from "./standby-copy.js";
/** (1.74) The outbox's columns of a queued write, as kept once it was sent (sent_ops). */
const SENT_COLS = "op_id, at, user_id, location_id, method, url, body, created, uuids, outcome, batches, created_at";
/** How long work sent and applied is kept, to send again after a restore of the main server. */
export const SENT_KEEP_DAYS = 7;
/**
 * (1.74) Work the main server applied: kept here for SENT_KEEP_DAYS, with the generation it was applied under
 * (platform/generation.ts). Not work that carries a password (it is not kept anywhere longer than it must be).
 */
export function keepSent(d, op, generation) {
    if (carriesPassword(op.url))
        return;
    d.run(`INSERT OR REPLACE INTO sent_ops(${SENT_COLS}, generation, sent_at) SELECT ${SENT_COLS}, ?, ? FROM outbox WHERE op_id = ?`, [generation, toLocalIso(new Date()), op.opId]);
}
export function pruneSent(d, days = SENT_KEEP_DAYS) {
    d.run("DELETE FROM sent_ops WHERE sent_at < ?", [toLocalIso(addDays(new Date(), -days))]);
}
/**
 * (1.74) The main server is on another generation than some of the work kept here was applied under: it was restored
 * to an earlier point, and that work may be gone from it. It goes back into the outbox, ahead of the work still
 * waiting there and in the order it was first sent; the main server applies what it lacks and answers the rest with
 * its first answer (the op ids). Returns how many were queued again. (Work kept while the main server said no
 * generation — before 1.74 — is left: nothing says it was lost.)
 */
export function resendAfterRestore(d, generation) {
    return d.tx(() => {
        pruneSent(d);
        const again = d.all("SELECT * FROM sent_ops WHERE generation IS NOT NULL AND generation <> ? AND op_id NOT IN (SELECT op_id FROM outbox) ORDER BY id", [generation]);
        d.run("DELETE FROM sent_ops WHERE generation IS NOT NULL AND generation <> ?", [generation]);
        if (!again.length)
            return 0;
        // the outbox's own order is by seq: the work waiting there goes back in after the work sent again
        const waiting = d.all("SELECT * FROM outbox ORDER BY seq");
        d.run("DELETE FROM outbox");
        const cols = SENT_COLS.split(",").map((c) => c.trim());
        const put = (o, extra) => d.run(`INSERT INTO outbox(${SENT_COLS}, tries, last_error) VALUES (${cols.map(() => "?").join(",")},?,?)`, [...cols.map((c) => o[c]), extra.tries, extra.last_error]);
        for (const o of again)
            put(o, { tries: 0, last_error: null });
        for (const o of waiting)
            put(o, { tries: o.tries ?? 0, last_error: o.last_error ?? null });
        console.info(`[sync] the main server was restored to an earlier point: ${again.length} piece(s) of work kept here are sent again`);
        return again.length;
    });
}
/**
 * (1.75) This PC holds the demo hospital's copy and its main server has been started for real use: the work done here on
 * the demo (waiting, kept for a restore, refused) is forgotten, and everyone signs in again: an account number of the
 * demo may be another person's one day.
 */
export function leaveDemo(d) {
    d.tx(() => { for (const t of ["outbox", "sent_ops", "sync_failures", "id_aliases", "sessions"])
        d.run(`DELETE FROM ${t}`); });
    // (the real database counts its changes from the start again: the same number must not pass for the copy held here)
    d.untracked(() => d.run("DELETE FROM schema_meta WHERE key = 'snapshot_revision'"));
    console.info("[sync] the main server left the demo: the demo work on this PC is dropped, and a fresh copy taken");
}
/** The main server has no valid licence: this PC is locked, as the main server is. */
const SERVER_UNLICENSED = "The main server has no licence, so the system is paused. An admin must install the main server's licence on the main server.";
/**
 * Writes whose body holds a password: your own password change, and an admin's new user or password reset (user
 * changes made on a pharmacy PC are refused by the main server, so they end up as rejected work, shown to admins).
 */
export const carriesPassword = (url) => /^\/api\/(auth\/password|admin\/users)(\/|[?#]|$)/.test(url);
/**
 * One request to the main server. Throws { status, error } on an error reply, or a network error. Once this PC holds
 * the main server's certificate (node.json serverCert, from a heartbeat) it talks to it over TLS and trusts only that
 * certificate (platform/tls.ts) — whatever address it has, since the certificate itself is what is checked.
 */
export async function hubFetch(serverUrl, path, o) {
    const pinned = o.plain ? undefined : nodeConfig().serverCert;
    const url = (o.plain ? serverUrl.replace(/^https:/i, "http:") : pinned ? serverUrl.replace(/^http:/i, "https:") : serverUrl).replace(/\/+$/, "") + path;
    const headers = { ...(o.bytes ? { "content-type": "application/octet-stream" } : o.body ? { "content-type": "application/json" } : {}), ...(o.token ? { "x-node-token": o.token } : {}), ...(o.ticket ? { "x-setup-ticket": o.ticket } : {}), ...(o.copy ? { "x-hps-copy": o.copy } : {}) };
    const body = o.bytes ?? (o.body ? JSON.stringify(o.body) : undefined);
    let status, buf, written = 0;
    if (pinned && url.startsWith("https:"))
        ({ status, buf, written } = await pinnedRequest(url, o.method, headers, body, pinned, o.timeoutMs ?? 15000, o.toFile));
    else {
        const c = new AbortController();
        const timer = setTimeout(() => c.abort(), o.timeoutMs ?? 15000);
        try {
            const r = await fetch(url, { method: o.method, signal: c.signal, headers, body: typeof body === "string" || !body ? body : new Uint8Array(body) });
            status = r.status;
            if (o.toFile && r.ok && r.body) {
                buf = Buffer.alloc(0);
                await pipeline(Readable.fromWeb(r.body), new Transform({ transform(ch, _e, cb) { written += ch.length; cb(null, ch); } }), createWriteStream(o.toFile));
            }
            else
                buf = Buffer.from(await r.arrayBuffer());
        }
        finally {
            clearTimeout(timer);
        }
    }
    const ok = status >= 200 && status < 300;
    if (o.toFile && ok)
        return written;
    if (o.raw) {
        if (!ok)
            throw Object.assign(new Error(`server returned ${status}`), { status });
        return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    }
    const text = buf.toString("utf8");
    const data = text ? JSON.parse(text) : {};
    if (!ok)
        throw Object.assign(new Error(data.error ?? `server returned ${status}`), { status, data });
    return data;
}
/** An HTTPS request that accepts only the given certificate (the main server's own, self-signed). */
export function pinnedRequest(url, method, headers, body, cert, timeoutMs, toFile) {
    return new Promise((resolve, reject) => {
        const q = httpsRequest(url, { method, headers, ca: cert, checkServerIdentity: () => undefined, timeout: timeoutMs }, (res) => {
            const status = res.statusCode ?? 0;
            if (toFile && status >= 200 && status < 300) {
                let written = 0;
                res.on("data", (c) => { written += c.length; });
                pipeline(res, createWriteStream(toFile)).then(() => resolve({ status, buf: Buffer.alloc(0), written }), reject);
                return;
            }
            const parts = [];
            res.on("data", (c) => parts.push(c));
            res.on("end", () => resolve({ status, buf: Buffer.concat(parts), written: 0 }));
            res.on("error", reject);
        });
        q.on("timeout", () => q.destroy(new Error("The main server did not answer in time")));
        q.on("error", reject);
        if (body)
            q.write(body);
        q.end();
    });
}
/**
 * (1.64) How long to wait between searches for a main server that cannot be reached at its address (it may simply be
 * switched off: every PC would search, so each waits longer every time, and a little more or less than the others).
 */
export const REFIND_WAITS_MS = [1, 2, 5, 10, 15, 30].map((m) => m * 60_000);
/** A failed exchange that may mean the main server is no longer at its address (nothing answers there, or something else does). */
export const lostServer = (e) => typeof e?.status !== "number" || e?.notOurServer === true || e?.status === 404 || e?.status === 495;
/** The exit code that makes the launcher swap in a staged update and relaunch (update-routes RESTART_EXIT_CODE). */
const RESTART_EXIT_CODE = 69;
/** Update automatically only after this long with no work done here, so a restart never lands mid-dispense. */
export const UPDATE_IDLE_MS = 60_000;
const UPDATE_RETRY_MS = 30 * 60_000;
/** About how much queued work one push sends (the main server takes up to 64 MB, hub.ts /replay). */
export const PUSH_BYTES = 4 * 1024 * 1024;
/** The first queued ops that fit in one push (PUSH_BYTES), always at least one. */
export function pushSlice(rows, limit = PUSH_BYTES) {
    const out = [];
    let size = 0;
    for (const o of rows) {
        size += (o.body?.length ?? 0) + (o.created?.length ?? 0) + (o.uuids?.length ?? 0) + (o.batches?.length ?? 0) + 300;
        if (out.length && size > limit)
            break;
        out.push(o);
    }
    return out;
}
let lastWriteAt = Date.now(); // wait a while after start-up too
/** Which of the main server's revisions this PC's copy is, and (a whole copy) that it was taken whole just now. */
export function markCopy(d, revision, whole) {
    const set = (k, v) => d.run("INSERT OR REPLACE INTO schema_meta(key, value) VALUES (?, ?)", [k, v]);
    set("snapshot_revision", revision);
    if (whole)
        set("snapshot_full_at", String(Date.now()));
}
/** Wrong PINs and codes counted here (the main server's rows do not have them): a refresh must not reset the count. */
const wrongCodes = (d) => d.all("SELECT id, pin_failures, totp_failures, totp_locked_until FROM users WHERE pin_failures > 0 OR totp_failures > 0 OR totp_locked_until IS NOT NULL");
function putWrongCodes(d, list) {
    for (const u of list) {
        d.run(`UPDATE users SET pin_failures = MAX(pin_failures, ?), totp_failures = MAX(totp_failures, ?), totp_locked_until = COALESCE(?, totp_locked_until) WHERE id = ?`, [u.pin_failures, u.totp_failures, u.totp_locked_until, u.id]);
        if (u.pin_failures >= PIN_TRIES)
            d.run("UPDATE users SET pin_hash = NULL WHERE id = ?", [u.id]);
    }
}
/**
 * (1.76) What a refresh by changes does with this PC's own rows, as a whole copy does (pullWhole): read now, before the
 * main server's rows come in; the returned step runs in the transaction that puts them in. (The PC's own tables stay
 * where they are: delta.ts LOCAL_TABLES.)
 */
export function keepOwn(d, revision) {
    const wrong = wrongCodes(d);
    const nodeId = nodeConfig().nodeId;
    const counters = nodeId ? offlineCounters(d, nodeId) : {};
    return () => {
        // Ids made here are never handed out again: the main server may still know them as rows it created for this PC.
        if (nodeId)
            reserveOfflineIds(d, nodeId, counters);
        putWrongCodes(d, wrong);
        // sign-ins stay, less the ones that ended and those of a user or pharmacy the main server has removed meanwhile
        d.run("DELETE FROM sessions WHERE expires_at <= ? OR user_id NOT IN (SELECT id FROM users) OR location_id NOT IN (SELECT id FROM locations)", [nowIso()]);
        // the rows made here are now under the main server's ids: screens opened before go on with the old ones for a week
        d.run("DELETE FROM id_aliases WHERE at <= ?", [toLocalIso(addDays(now(), -7))]);
        d.run("UPDATE id_aliases SET active = 1 WHERE active <> 1");
        pruneSent(d);
        markCopy(d, revision, false);
    };
}
class PharmacyAgent {
    online = false;
    disabled = false;
    lastContactAt = null;
    lastSyncAt = null;
    /** (1.35) the last fresh copy: when it was taken and how long it took (made and downloaded), for pullDue */
    lastPull = { at: 0, ms: 0 };
    /** (1.76) the last refresh: only the changes or the whole copy (and why), what it carried and how long it took */
    lastRefresh = null;
    /** a person asked for a sync (Sync now): take a fresh copy at once */
    pullAsked = false;
    offlineSince = nowIso();
    serverVersion = null;
    /** (1.74) the main server's database generation (platform/generation.ts), and how much work was sent again for it */
    serverGeneration = null;
    resent = 0;
    serverTimeSkewMs = null;
    syncing = false;
    updateError = null;
    problem = null;
    ownerConnected = null;
    ownerNotice = null;
    updateTriedAt = 0;
    /** The app was just opened here: the next heartbeat asks the main server to look for a new version now. */
    askCheck = false;
    askedServerAt = 0;
    openedAt = 0;
    updating = false;
    timer = null;
    stopped = false;
    /** Settings for the network search (tests: where to look). */
    searchOptions = {};
    /** (1.64) rounds in a row that could not reach the main server at its address, and the search for it */
    lostRounds = 0;
    refinding = false;
    refindTries = 0;
    refindAt = 0;
    start() {
        if (this.timer)
            return;
        const tick = async () => {
            if (this.stopped)
                return;
            try {
                await this.syncNow();
            }
            catch { /* reported via state */ }
            if (!this.stopped)
                this.timer = setTimeout(tick, this.online ? 15000 : 8000);
        };
        this.timer = setTimeout(tick, 1500);
    }
    stop() { this.stopped = true; if (this.timer)
        clearTimeout(this.timer); this.timer = null; }
    status() {
        const pendingOps = this.count("SELECT COUNT(*) c FROM outbox");
        const failedOps = this.count("SELECT COUNT(*) c FROM sync_failures");
        return { online: this.online, disabled: this.disabled, lastContactAt: this.lastContactAt, lastSyncAt: this.lastSyncAt,
            pendingOps, failedOps, offlineSince: this.online ? null : this.offlineSince,
            serverVersion: this.serverVersion, updateAvailable: !!this.serverVersion && compareVersions(this.serverVersion, appVersion()) > 0,
            serverTimeSkewMs: this.serverTimeSkewMs, syncing: this.syncing, updateError: this.updateError, problem: this.problem,
            findingServer: this.refinding, ownerConnected: this.online ? this.ownerConnected : null,
            // (kept while the main server is out of reach: "maintenance tonight" still holds; gone at its end time)
            ownerNotice: this.ownerNotice && this.ownerNotice.until > nowIso() ? this.ownerNotice : null };
    }
    count(sql) { try {
        return db().get(sql)?.c ?? 0;
    }
    catch {
        return 0;
    } }
    /**
     * (1.52) The labels' font: a PC without one takes the main server's (uploaded there once, Admin → Labels). Asked at
     * most every hour while it has none.
     */
    fontTriedAt = 0;
    async fetchLabelFont(serverUrl, token) {
        if (labelFontFile() || Date.now() - this.fontTriedAt < 3600_000)
            return;
        this.fontTriedAt = Date.now();
        try {
            saveLabelFont(Buffer.from(await hubFetch(serverUrl, "/api/sync/label-font", { method: "GET", raw: true, token, timeoutMs: 60_000 })));
        }
        catch { /* the main server has none yet: asked again later */ }
    }
    /** One full exchange with the main server: push the outbox, then (if clear) pull a fresh copy. */
    async syncNow(asked = false) {
        if (asked)
            this.pullAsked = true;
        const c = nodeConfig();
        if (c.role !== "pharmacy" || !c.serverUrl || !c.nodeToken)
            return this.status();
        if (this.syncing)
            return this.status();
        this.syncing = true;
        try {
            const getState = () => hubFetch(c.serverUrl, "/api/sync/state", { method: "GET", token: c.nodeToken, timeoutMs: 8000 });
            const state = await getState().catch(async (e) => {
                await this.stillOurServer(c.serverUrl, e);
                await this.recoverCert(c.serverUrl, c.nodeToken, e);
                return getState();
            });
            await this.latestServer(c.serverUrl, state?.reign);
            this.markOnline(state);
            if (this.disabled)
                return this.status(); // turned off by an admin: do not sync, the UI shows why
            // (1.76) the standby server: keeps its full copy of the main server, beside the rounds (standby-copy.ts)
            if (nodeConfig().serverCert)
                void keepCopy(c.serverUrl, c.nodeToken, state);
            // (1.75) after the main server moved to another set of pharmacies (real-use.ts), one with no match for this PC's
            if (state?.locationId === null) {
                await this.heartbeat(c.serverUrl, c.nodeToken).catch(() => { });
                this.problem = "This PC has no pharmacy on the main server. An administrator chooses it there in Admin → Network.";
                return this.status();
            }
            // (1.75) the main server left the demo: this PC's copy, and all work done on it, is the demo's
            if (state?.demo === false && isDemo(db)) {
                leaveDemo(db());
                this.lastPull = { at: 0, ms: 0 };
            }
            // (1.74) the main server was restored to an earlier point: its work kept here goes again, before anything else
            // and before its copy (which would no longer have it) replaces this PC's
            this.serverGeneration = typeof state?.generation === "string" ? state.generation : null;
            if (this.serverGeneration)
                this.resent += resendAfterRestore(db(), this.serverGeneration);
            await this.pushOutbox(c.serverUrl, c.nodeToken);
            // (1.75) an administrator gave this PC another pharmacy: from its next copy on, and once its work so far is sent
            if (typeof state?.locationId === "number" && state.locationId !== nodeConfig().locationId && this.count("SELECT COUNT(*) c FROM outbox") === 0) {
                updateNodeConfig({ locationId: state.locationId });
                this.lastPull = { at: 0, ms: 0 };
                db().untracked(() => db().run("DELETE FROM schema_meta WHERE key = 'snapshot_revision'")); // (the copy is cut to the pharmacy)
            }
            if (this.count("SELECT COUNT(*) c FROM outbox") === 0)
                await this.maybePullSnapshot(c.serverUrl, c.nodeToken, state);
            this.problem = null;
            await this.heartbeat(c.serverUrl, c.nodeToken); // (may name a problem: a verdict that was not signed)
            if (this.autoUpdateDue())
                void this.updateFromServer(true).catch(() => { });
            void this.fetchLabelFont(c.serverUrl, c.nodeToken);
            if (!nodeConfig().serverNodeUuid)
                void this.learnServerId(c.serverUrl);
            void this.carryUpdate(c.serverUrl, c.nodeToken);
        }
        catch (e) {
            if (nodeConfig().serverCert && (e?.status === 401 || e?.data?.details?.code === "node_disabled"))
                notOurPc();
            if (e?.status === 403 && e?.data?.details?.code === "node_disabled") {
                this.markOnline({ status: "disabled" });
            }
            // The main server is turned off (the owner's off switch): it answers every sync call with 423, so this is how
            // the lock reaches this PC (the heartbeat that would carry it cannot get through).
            else if (e?.status === 423 && e?.data?.code === "locked") {
                this.markOnline({});
                // (1.32) a main server that signs its verdicts still answers the heartbeat when locked: the lock is taken
                // from there, signed, not from this unsigned answer anyone between the two could have sent
                if (nodeConfig().signedVerdicts) {
                    await this.heartbeat(c.serverUrl, c.nodeToken).catch(() => { });
                    return this.status();
                }
                // The server's own licence message speaks of "this computer" and its code: say which computer it means.
                applyRemoteLock(true, e.data.reason === "unlicensed" ? SERVER_UNLICENSED : e.data.error ?? null, e.data.reason);
            }
            // (1.71) The main server is being moved to a new PC: this PC works offline, and looks for the PC that shows the
            // certificate it pinned (the new one has the same) — found, it sends its work there (findServerAgain).
            else if (e?.data?.code === "server_moving") {
                this.markOffline();
                // (1.76) or it is an old main server that came back after its standby took over
                this.problem = e.data.replaced ? "Another PC took over as the main server. This PC keeps working and looks for it on the network."
                    : "The main server is moving to a new PC. This PC keeps working and sends its work to the new main server once it runs.";
                this.noteLost();
            }
            // Still applying this PC's previous push (it gave up waiting for the answer): reachable, try again next round.
            else if (e?.status === 503 && this.online) { /* stays online */ }
            else {
                this.markOffline();
                // The main server answered but refused (this PC removed there, the address now points at another PC…): say why,
                // or the pill would only ever say Offline.
                this.problem = typeof e?.status === "number" ? String(e.message ?? `The main server answered ${e.status}`) : null;
                // (1.64) nothing answers at its address, or something else does: its address may have changed
                if (lostServer(e))
                    this.noteLost();
            }
        }
        finally {
            this.syncing = false;
        }
        return this.status();
    }
    /**
     * Pharmacy PCs follow the main server's version: when it runs a newer one, this PC updates itself from it (no
     * internet needed) once nothing has been done here for a while and all work is sent. Only when run by the launcher,
     * which swaps the files in and relaunches.
     */
    autoUpdateDue() {
        if (process.env.HPS_LAUNCHER !== "1" || this.updating || !this.status().updateAvailable)
            return false;
        if (Date.now() - this.updateTriedAt < UPDATE_RETRY_MS || Date.now() - lastWriteAt < UPDATE_IDLE_MS)
            return false;
        // (1.74) a read-only PC (over the licence's PCs) still follows its main server's version
        const lock = lockState();
        return this.count("SELECT COUNT(*) c FROM outbox") === 0 && !(lock.locked && lock.reason !== "too_old" && !lock.readOnly);
    }
    /**
     * Someone opened the app on this PC (its screens say so, at most once a minute): sync now, and have the main server
     * look for a new version at once instead of at its next regular check.
     */
    noteOpened(now = Date.now()) {
        if (now - this.openedAt < 60_000)
            return;
        this.openedAt = now;
        this.askCheck = true;
        void this.syncNow().catch(() => { });
    }
    /** A newer version waiting for a quiet minute here (the screens say it is coming), or null. */
    pendingUpdate(now = Date.now()) {
        if (process.env.HPS_LAUNCHER !== "1" || this.updating || !this.status().updateAvailable)
            return null;
        const left = UPDATE_IDLE_MS - (now - lastWriteAt);
        return left > 0 ? { to: this.serverVersion, waitSeconds: Math.ceil(left / 1000) } : null;
    }
    /**
     * Download the main server's version from it, check the owner's signature and every file, stage it and restart
     * into it. Also run by an admin from Admin → Updates on this PC.
     */
    async updateFromServer(auto = false) {
        const c = nodeConfig();
        if (c.role !== "pharmacy" || !c.serverUrl || !c.nodeToken)
            throw new Error("This PC is not connected to a main server");
        if (this.updating)
            throw new Error("An update is already being downloaded");
        this.updating = true;
        this.updateTriedAt = Date.now();
        beginUpdate(this.serverVersion ?? "the main server's version", { auto, source: "main server" });
        try {
            // (1.64) the main server's version, from the main server or, for what it cannot give, from this PC's own internet
            const server = {
                release: () => hubFetch(c.serverUrl, "/api/sync/release", { method: "GET", token: c.nodeToken, timeoutMs: 60000 }),
                file: async (path) => Buffer.from(await hubFetch(c.serverUrl, `/api/sync/release/file?path=${encodeURIComponent(path)}`, { method: "GET", raw: true, token: c.nodeToken, timeoutMs: 120000 })),
            };
            let version = this.serverVersion;
            if (!version)
                version = String((await server.release()).version);
            const r = await stageServerVersion(version, server);
            const rel = { version };
            this.updateError = null;
            if (auto)
                db().run("INSERT INTO audit_log(at, action, entity, details) VALUES (?,?,?,?)", // an admin's install is audited by the route
                [nowIso(), "system.update.apply", "system", JSON.stringify({ from: appVersion(), to: rel.version, files: r.files, source: "main server", auto: true })]);
            setTimeout(() => process.exit(RESTART_EXIT_CODE), RESTART_DELAY_MS);
            return { version: String(rel.version), files: r.files };
        }
        catch (e) {
            this.updateError = String(e?.message ?? e);
            updateFailed(this.updateError);
            throw e;
        }
        finally {
            this.updating = false;
        }
    }
    markOnline(state) {
        this.online = true;
        this.disabled = state?.status === "disabled"; // re-enabled by an admin: syncs again
        this.lastContactAt = nowIso();
        this.offlineSince = null;
        this.lostRounds = 0;
        this.refindTries = 0;
        this.refindAt = 0;
        if (state?.version)
            this.serverVersion = state.version;
        if (typeof state?.serverTime === "number")
            this.serverTimeSkewMs = state.serverTime - Date.now();
    }
    markOffline() { if (this.online)
        this.offlineSince = nowIso(); this.online = false; }
    /** Send queued work to the main server in order; drop ops the server accepts or permanently rejects. */
    async pushOutbox(serverUrl, token) {
        for (;;) {
            const all = db().all("SELECT seq, op_id AS opId, at, user_id AS userId, location_id AS locationId, method, url, body, created, uuids, outcome, batches FROM outbox ORDER BY seq LIMIT 100");
            if (!all.length)
                break;
            // At most about 4 MB at a time (always one op): with their batch lines a few days' ward runs pass any request
            // limit, and a push that is always refused would hold every later op back for good.
            const ops = pushSlice(all);
            let res;
            try {
                // A long wait: a hundred ops (a whole-ward run among them) can take a while to apply, and giving up early only
                // makes this PC send the same work again while the first copy is still being applied.
                res = await hubFetch(serverUrl, "/api/sync/replay", { method: "POST", token, timeoutMs: 180_000, copy: isDemo(db) ? "demo" : "real",
                    body: { ops: ops.map((o) => ({ opId: o.opId, at: o.at, userId: o.userId ?? 0, locationId: o.locationId ?? null, method: o.method, url: o.url,
                            body: o.body ?? null, created: o.created ? JSON.parse(o.created) : null, uuids: o.uuids ? JSON.parse(o.uuids) : null,
                            outcome: o.outcome ? JSON.parse(o.outcome) : null, ...(o.batches ? { batches: JSON.parse(o.batches) } : {}) })) } });
            }
            catch (e) {
                db().run("UPDATE outbox SET tries = tries + 1 WHERE seq <= ?", [ops[ops.length - 1].seq]);
                throw e;
            }
            let serverError = null;
            db().tx(() => {
                for (const r of res.results) {
                    const op = ops.find((o) => o.opId === r.opId);
                    if (!op)
                        continue;
                    if (r.status >= 500) {
                        serverError = r;
                        break;
                    } // retried later, in order
                    if (r.status < 300)
                        keepSent(db(), op, this.serverGeneration); // (1.74) kept 7 days
                    db().run("DELETE FROM outbox WHERE op_id = ?", [r.opId]); // applied, or will never apply
                    for (const [local, main] of r.ids ?? []) // in use after the next copy
                        db().run("INSERT OR REPLACE INTO id_aliases(local_id, main_id, active, at) VALUES (?,?,0,?)", [local, main, nowIso()]);
                    // Permanently rejected, or applied but not as it was here (less dispensed): keep for the admin/pharmacist.
                    if (r.status >= 400 || r.warning) {
                        let error = r.warning ?? null;
                        if (!error)
                            try {
                                error = JSON.parse(r.body)?.error ?? null;
                            }
                            catch { /* keep null */ }
                        // A password change, a new user or a password reset carries a password in its body: never keep or report it.
                        const body = carriesPassword(op.url) ? null : op.body;
                        db().run(`INSERT OR REPLACE INTO sync_failures(op_id, at, user_id, method, url, body, status, error, reported, failed_at)
                      VALUES (?,?,?,?,?,?,?,?,0,?)`, [op.opId, op.at, op.userId, op.method, op.url, body, r.status, error, nowIso()]);
                    }
                }
            });
            // The main server could not apply one op right now: stop here (the rest waits behind it) and try again next round.
            if (serverError) {
                const se = serverError;
                db().run("UPDATE outbox SET tries = tries + 1, last_error = ? WHERE op_id = ?", [se.body.slice(0, 500), se.opId]);
                return;
            }
            if (res.results.length < ops.length)
                break;
        }
    }
    /** Bring the local copy up to date with the main server's: only what changed where that is safe, else the whole copy. */
    async maybePullSnapshot(serverUrl, token, state) {
        const have = db().get("SELECT value FROM schema_meta WHERE key = 'snapshot_revision'")?.value;
        const want = `${state.bootId}:${state.revision}`;
        if (have === want) {
            this.lastSyncAt = nowIso();
            return;
        }
        if (!pullDue(this.lastPull, Date.now(), this.pullAsked))
            return;
        this.pullAsked = false;
        const why = this.wholeCopyBecause(have, state) ?? await this.pullChanges(serverUrl, token, want);
        if (!why)
            return;
        if (this.lastRefresh?.why !== why)
            console.info(`[sync] taking a whole copy: ${why}`);
        await this.pullWhole(serverUrl, token, want, why);
    }
    /** (1.76) Why this PC must take a whole copy without even asking for the changes; null: it may ask. */
    wholeCopyBecause(have, state) {
        if (state.changes !== DELTA_FORMAT)
            return "the main server sends whole copies only";
        if (!have)
            return "the copy held here is not this main server's, or another pharmacy's";
        if (state.version !== appVersion())
            return "the main server runs another version";
        if (!db().key)
            return "this PC's database is not encrypted";
        const at = Number(db().get("SELECT value FROM schema_meta WHERE key = 'snapshot_full_at'")?.value);
        // (a clock put back: the time of the last one says nothing)
        if (!at || Date.now() - at > FULL_COPY_EVERY_MS || at > Date.now() + 60_000)
            return "the daily whole copy";
        if (typeof state.generation === "string" && !originOf(db().raw).includes(JSON.stringify(state.generation)))
            return "the main server's database was restored";
        return null;
    }
    /**
     * (1.76) Ask the main server for only what changed, and put it in (platform/delta.ts). Returns why a whole copy is
     * needed instead, or null when this refresh is done with. Whatever goes wrong before the last step changes nothing
     * here, and the last step is one transaction.
     */
    async pullChanges(serverUrl, token, want) {
        const t0 = Date.now(), d = db(), key = d.key, nonce = randomBytes(16).toString("hex");
        const wholeInstead = (e) => {
            if (e?.fullCopy)
                return e.reason;
            console.warn("[sync] the changes could not be taken, so the whole copy is:", e?.message ?? e);
            return String(e?.message ?? e);
        };
        const tmp = dataPath(`changes-${randomUUID()}.tmp`);
        try {
            let mine, bytes;
            // read in a worker: on years of records it takes a second or two, and this PC's screens go on meanwhile
            try {
                mine = await runWorker(import.meta.url, "delta-worker", { job: "describe", file: d.file, key });
            }
            catch (e) {
                return wholeInstead(e);
            }
            if ("fullCopy" in mine)
                return mine.fullCopy;
            try {
                bytes = await hubFetch(serverUrl, "/api/sync/changes", { method: "POST", token, timeoutMs: 300_000, toFile: tmp,
                    bytes: sealRequest(key, { ...mine, format: DELTA_FORMAT, app: appVersion(), nonce }) });
            }
            catch (e) {
                if (typeof e?.status !== "number")
                    throw e; // not reached: next round
                return e.data?.details?.code === "full_copy" ? String(e.message) : wholeInstead(e);
            }
            this.lastPull = { at: Date.now(), ms: Date.now() - t0 };
            // Work done here meanwhile is not in the main server's rows, and would go with the ranges they replace: next
            // round, after it was sent. From this check to the end nothing awaits, so no request can slip in between.
            if (this.count("SELECT COUNT(*) c FROM outbox") > 0)
                return null;
            const t1 = Date.now();
            try {
                const put = applyDelta(d, tmp, nonce, keepOwn(d, want));
                this.lastRefresh = { kind: "changes", bytes, rows: put.rows, ms: Date.now() - t0, applyMs: Date.now() - t1 };
            }
            catch (e) {
                return wholeInstead(e);
            }
            this.lastSyncAt = nowIso();
            return null;
        }
        finally {
            rmSync(tmp, { force: true });
        }
    }
    /** Replace the local copy with a fresh one from the main server (keeping this PC's sign-ins). */
    async pullWhole(serverUrl, token, want, why) {
        const t0 = Date.now();
        const tmp = dataPath(`snapshot-${randomUUID()}.tmp`);
        let bytes;
        try {
            bytes = await hubFetch(serverUrl, "/api/sync/snapshot", { method: "GET", raw: true, token, timeoutMs: 300_000, toFile: tmp });
        }
        catch (e) {
            rmSync(tmp, { force: true });
            throw e;
        }
        this.lastPull = { at: Date.now(), ms: Date.now() - t0 };
        // Work done here while the copy was downloading is not in it: swapping now would lose that work (and its outbox
        // entry) for good. Leave the swap for the next round, after that work has been sent. From this check to the swap
        // nothing awaits, so no request can slip in between.
        if (this.count("SELECT COUNT(*) c FROM outbox") > 0) {
            rmSync(tmp, { force: true });
            return;
        }
        const t1 = Date.now();
        const sessions = db().all("SELECT token, user_id, location_id, created_at, expires_at, locked_at, last_seen_at FROM sessions WHERE expires_at > ?", [nowIso()]);
        const wrong = wrongCodes(db());
        const failures = db().all("SELECT * FROM sync_failures");
        // (1.74) the work sent and applied, kept for a restore of the main server (resendAfterRestore)
        pruneSent(db());
        const sent = db().all("SELECT * FROM sent_ops");
        const nodeId = nodeConfig().nodeId;
        const counters = nodeId ? offlineCounters(db(), nodeId) : {};
        // The new copy has the main server's rows (and their ids) for work made here; a screen opened before still uses the
        // ids made here for a while (an open walk-in ticket): keep answering to them for a week.
        const aliases = db().all("SELECT local_id, main_id, at FROM id_aliases WHERE at > ?", [toLocalIso(addDays(now(), -7))]);
        // The copy is encrypted with this PC's sync key, which is also this PC's database key.
        const key = db().key ?? nodeConfig().syncKey;
        if (!key) {
            rmSync(tmp, { force: true });
            throw new Error("This PC has no database key for the main server's copy; connect it again");
        }
        try {
            adoptDatabase(tmp, key, (hex) => saveKey(keyFileFor(dbFile()), hex));
        }
        finally {
            rmSync(tmp, { force: true });
        }
        // (the copy's schema_meta is the main server's: it is marked again as this PC's, whose node.json is sealed)
        try {
            resealNodeConfig();
        }
        catch (e) {
            console.warn("[sync] node.json could not be written again after the copy:", e?.message ?? e);
        }
        // Ids made here are never handed out again: the main server may still know them as rows it created for this PC.
        if (nodeId)
            reserveOfflineIds(db(), nodeId, counters);
        // Keep the pharmacist signed in and keep the record of rejected offline work across the swap.
        db().tx(() => {
            // (Not for a user or pharmacy the main server has removed meanwhile: that would break the whole swap.)
            // (and a locked screen stays locked)
            for (const s of sessions)
                db().run(`INSERT OR IGNORE INTO sessions(token, user_id, location_id, created_at, expires_at, locked_at, last_seen_at)
          SELECT ?,?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM users WHERE id = ?) AND EXISTS (SELECT 1 FROM locations WHERE id = ?)`, [s.token, s.user_id, s.location_id, s.created_at, s.expires_at, s.locked_at, s.last_seen_at, s.user_id, s.location_id]);
            putWrongCodes(db(), wrong);
            for (const f of failures)
                db().run(`INSERT OR IGNORE INTO sync_failures(op_id, at, user_id, method, url, body, status, error, reported, failed_at)
        VALUES (?,?,?,?,?,?,?,?,?,?)`, [f.op_id, f.at, f.user_id, f.method, f.url, f.body, f.status, f.error, f.reported, f.failed_at]);
            for (const a of aliases)
                db().run("INSERT OR REPLACE INTO id_aliases(local_id, main_id, active, at) VALUES (?,?,1,?)", [a.local_id, a.main_id, a.at]);
            for (const o of sent)
                db().run(`INSERT OR IGNORE INTO sent_ops(id, ${SENT_COLS}, generation, sent_at) VALUES (?, ${SENT_COLS.split(",").map(() => "?").join(",")},?,?)`, [o.id, ...SENT_COLS.split(",").map((k) => o[k.trim()]), o.generation, o.sent_at]);
            markCopy(db(), want, true);
        });
        this.lastRefresh = { kind: "full", why, bytes, ms: Date.now() - t0, applyMs: Date.now() - t1 };
        this.lastSyncAt = nowIso();
    }
    /**
     * (1.64) The pinned certificate is not what answers at the main server's address. Before anything with this PC's
     * token goes there (recoverCert sends it over plain HTTP), ask, with nothing secret, what is there now:
     *   - nothing that says it is a main server (the address now belongs to another PC: DHCP gave the main server a new
     *     one): the token stays here and the main server is looked for on the network;
     *   - a main server with another id: that may be another hospital's or a test server, or this PC's own main server
     *     reinstalled and restored from a backup (a new id and a new certificate). The main server with the pinned
     *     certificate is looked for first; only when it is found nowhere (one search done) does recoverCert ask there,
     *     taking a new certificate only if it comes vouched for with this PC's sync key, as before 1.64.
     */
    async stillOurServer(serverUrl, e) {
        const c = nodeConfig();
        if (!c.serverCert || !isTlsFailure(e))
            return;
        const there = await serverAt(serverUrl.replace(/^https:/i, "http:").replace(/\/+$/, ""), 8000);
        if (!there || (c.serverNodeUuid && there.nodeUuid !== c.serverNodeUuid && this.refindTries === 0))
            throw Object.assign(new Error("Something else now answers at the main server's address: looking for the main server on the network."), { notOurServer: true });
    }
    /**
     * (1.64) This PC's own internet for a main server that has none: at most every half hour, fetch the owner's signed
     * control file and bring it to the main server, which checks the signature itself and obeys it as if it had fetched
     * it (a newer version, the off switch). When it then asks for the newer version's package (it has no internet, and
     * not the package yet), bring that too: its signed manifest, then each file it does not already have. The main
     * server installs it as any update, and every pharmacy PC follows from it. This PC itself never goes ahead of its
     * main server. Nothing here is the hospital's: the files are the owner's public, signed package. A main server from
     * before 1.64 does not take it (404): nothing more is tried then.
     */
    carriedTriedAt = 0;
    carrying = false;
    carryWaitMs = 30 * 60_000;
    async carryUpdate(serverUrl, token) {
        if (this.carrying || Date.now() - this.carriedTriedAt < this.carryWaitMs)
            return null;
        this.carrying = true;
        this.carriedTriedAt = Date.now();
        try {
            let control;
            try {
                control = await fetchControlSigned();
            }
            catch {
                return null;
            } // no internet here either
            const r = await hubFetch(serverUrl, "/api/sync/carried/control", { method: "POST", token, timeoutMs: 30_000, body: { control: control.text, sig: control.sig } });
            const wants = typeof r?.wants === "string" ? r.wants : null;
            // (1.69) the main server's own target: everyone's latest, or a pilot or critical version the file names (rollout.ts)
            if (!wants || !namedVersions(control.control).includes(wants))
                return { wants: null, brought: 0 };
            const m = await fetchManifestSigned(wants);
            const plan = await hubFetch(serverUrl, "/api/sync/carried/manifest", { method: "POST", token, timeoutMs: 120_000, body: { version: wants, manifest: m.text, sig: m.sig } });
            const needs = Array.isArray(plan?.needs) ? plan.needs.filter((p) => typeof p === "string") : [];
            let brought = 0;
            for (const path of needs) {
                const bytes = await releaseFileFromInternet(wants, path);
                await hubFetch(serverUrl, `/api/sync/carried/file?version=${encodeURIComponent(wants)}&path=${encodeURIComponent(path)}`, { method: "PUT", token, bytes, timeoutMs: 10 * 60_000 });
                brought++;
            }
            if (needs.length)
                console.log(`[sync] brought version ${wants} to the main server (${brought} files from this PC's internet)`);
            return { wants, brought };
        }
        catch (e) {
            if (e?.status !== 404)
                console.warn(`[sync] could not bring the update to the main server: ${String(e?.message ?? e)}`);
            return null;
        }
        finally {
            this.carrying = false;
        }
    }
    /** (1.64) The main server's id, for a PC connected before it was kept: asked over the pinned link, kept once. */
    learningId = false;
    async learnServerId(serverUrl) {
        if (this.learningId)
            return;
        this.learningId = true;
        try {
            const i = await hubFetch(serverUrl, "/api/system/info", { method: "GET", timeoutMs: 8000 });
            if (typeof i?.nodeUuid === "string" && i.role === "server" && nodeConfig().serverUrl === serverUrl && !nodeConfig().serverNodeUuid)
                updateNodeConfig({ serverNodeUuid: i.nodeUuid });
        }
        catch { /* asked again next round */ }
        finally {
            this.learningId = false;
        }
    }
    /**
     * (1.64) The main server could not be reached at its address twice in a row: look for it on the network (beside the
     * regular rounds, which go on trying the old address), then wait longer each time it is not found.
     */
    noteLost(now = Date.now()) {
        this.lostRounds++;
        void this.tryStandby();
        if (this.lostRounds < 2 || this.refinding || now < this.refindAt || this.stopped)
            return;
        const c = nodeConfig();
        // without a pinned certificate nothing could prove another address is the same main server: no moving by itself
        if (c.role !== "pharmacy" || !c.serverUrl || !c.serverCert)
            return;
        this.refinding = true;
        void this.findServerAgain(c.serverUrl, c.serverCert).catch(() => { }).finally(() => {
            this.refinding = false;
            const wait = REFIND_WAITS_MS[Math.min(this.refindTries++, REFIND_WAITS_MS.length - 1)];
            this.refindAt = Date.now() + Math.round(wait * (0.8 + Math.random() * 0.4));
        });
    }
    /** (1.76) The main server this PC reached is an old one: a standby took over (reign.ts). It is told so, and left. */
    async latestServer(serverUrl, reign) {
        const r = noteServerReign(reign);
        if (r.current)
            return;
        await hubFetch(serverUrl, "/api/sync/replaced", { method: "POST", body: { reign: r.known }, timeoutMs: 8000 }).catch(() => { });
        throw Object.assign(new Error("This is the old main server"), { status: 503, data: { code: "server_moving", replaced: true } });
    }
    /**
     * (1.76) The standby PC's address is known: asked each round the main server does not answer, so every PC follows it
     * within seconds of its taking over, without a search of the network. Only the main server's own certificate counts.
     */
    async tryStandby() {
        const c = nodeConfig();
        if (!c.standbyUrl || !c.serverUrl || !c.serverCert || c.standbyUrl === c.serverUrl)
            return;
        await this.findServerAgain(c.serverUrl, c.serverCert, async (o) => {
            const s = await serverAt(c.standbyUrl.replace(/^https:/i, "http:"));
            return { servers: s && await o.accept(s) ? [s] : [], searched: { networks: [], addresses: 1 } };
        }).catch(() => { });
    }
    /** Where the main server is now (the very certificate this PC pinned): this PC follows it there. */
    async findServerAgain(serverUrl, pinnedCert, find) {
        const url = await findMovedServer({ serverUrl, pinnedCert, certAt: (u) => peerCertificate(u),
            find: find ?? ((o) => findServers({ ...o, ...this.searchOptions })) });
        if (!url || url.replace(/\/+$/, "").toLowerCase() === serverUrl.replace(/\/+$/, "").toLowerCase())
            return null;
        if (nodeConfig().serverUrl !== serverUrl)
            return null; // set up again meanwhile
        console.log(`[sync] the main server has moved: now at ${url} (was ${serverUrl})`);
        updateNodeConfig({ serverUrl: url });
        this.lostRounds = 0;
        this.refindTries = 0;
        this.refindAt = 0;
        this.problem = null;
        void this.syncNow().catch(() => { });
        return url;
    }
    /**
     * The pinned certificate no longer matches (the main server made a new one, e.g. after a reinstall from backup): ask
     * over plain HTTP, saying nothing but counts, and take a new certificate only if it comes vouched for with this PC's
     * sync key; nothing else from that answer is trusted. Throws (with a clear message) when there is none to take.
     */
    async recoverCert(serverUrl, token, e) {
        if (!nodeConfig().serverCert || !isTlsFailure(e))
            throw e;
        // (1.73) never the token itself over plain HTTP: whoever holds the old address would take it (hub.ts /cert)
        const r = await hubFetch(serverUrl, "/api/sync/cert", { method: "POST", plain: true, timeoutMs: 8000,
            body: { node: createHash("sha256").update(token).digest("hex") } });
        if (!this.takeCert(serverUrl, r))
            throw Object.assign(new Error("The main server's certificate does not match the one this PC trusts. Set this PC up again (Setup) to trust the new one."), { status: 495 });
    }
    /** The main server's certificate from a heartbeat answer, when it is new and vouched for with this PC's sync key. */
    takeCert(serverUrl, r) {
        if (typeof r?.tlsCert !== "string" || !r.tlsCert.includes("BEGIN CERTIFICATE") || r.tlsCert === nodeConfig().serverCert
            || !db().key || typeof r.tlsMac !== "string" || r.tlsMac !== certMac(db().key, r.tlsCert))
            return false;
        // (1.64) a new certificate: a reinstalled main server has a new id too, learnt again at the next sync
        updateNodeConfig({ serverCert: r.tlsCert, serverUrl: serverUrl.replace(/^http:/i, "https:"), serverNodeUuid: undefined });
        return true;
    }
    async heartbeat(serverUrl, token) {
        const issues = db().all("SELECT op_id AS opId, at, user_id AS userId, method, url, body, status, error FROM sync_failures WHERE reported = 0 LIMIT 200");
        const nonce = randomBytes(16).toString("hex");
        const r = await hubFetch(serverUrl, "/api/sync/heartbeat", { method: "POST", token, body: { nonce, readOnlyLocks: true,
                version: appVersion(), pendingOps: this.count("SELECT COUNT(*) c FROM outbox"), failedOps: this.count("SELECT COUNT(*) c FROM sync_failures"),
                offlineSince: this.offlineSince, lastSyncAt: this.lastSyncAt, issues, ...(this.askCheck ? { checkUpdates: true } : {}),
                failures: db().all("SELECT op_id FROM sync_failures WHERE reported = 1 ORDER BY failed_at LIMIT 2000").map((f) => f.op_id),
                chatSeen: db().get("SELECT last_seen AS s FROM chat_presence WHERE location_id = ?", [nodeConfig().locationId ?? -1])?.s ?? null,
            } });
        this.askCheck = false;
        if (issues.length)
            db().run(`UPDATE sync_failures SET reported = 1 WHERE op_id IN (${issues.map(() => "?").join(",")})`, issues.map((i) => i.opId));
        // Resolved by an admin on the main server: no longer this PC's problem (otherwise "failed" would show here forever).
        if (Array.isArray(r?.resolved))
            db().tx(() => { for (const opId of r.resolved)
                db().run("DELETE FROM sync_failures WHERE op_id = ?", [String(opId)]); });
        if (r?.serverVersion)
            this.serverVersion = r.serverVersion;
        const oc = r?.ownerConnected;
        this.ownerConnected = oc && typeof oc.since === "string" ? { since: oc.since.slice(0, 19), role: oc.role === "engineer" ? "engineer" : "owner",
            by: typeof oc.by === "string" ? oc.by.slice(0, 60) : null } : null;
        // (1.71) a main server older than 1.71 says nothing: no notice
        this.ownerNotice = noticeOf(r?.ownerNotice);
        // (1.74) the seller's support contact, as the main server has it from the owner's control file (support.ts)
        if (r?.support)
            takeSupportContact(r.support);
        // (1.57) this PC is newer than its main server (its installer was run again): the two must match, and a PC never
        // goes back a version, so the main server is asked to look for its update now (it installs it when nobody works)
        if (this.serverVersion && compareVersions(appVersion(), this.serverVersion) > 0 && Date.now() - this.askedServerAt > 10 * 60_000) {
            this.askedServerAt = Date.now();
            this.askCheck = true;
        }
        const verdict = trustedVerdict(r, nonce);
        if (verdict) {
            // the main server's own licence message speaks of "this computer" and its code: say which computer it means
            applyRemoteLock(verdict.killed, verdict.killed && verdict.lockReason === "unlicensed" ? SERVER_UNLICENSED : verdict.lockMessage, verdict.lockReason);
            if (verdict.licenceOk)
                confirmFromServer(verdict.offlineDays ?? undefined);
        }
        else
            this.problem = "The main server's answer about locking and the licence was not signed with this PC's key, so it was ignored.";
        // The main server's certificate: from now on this PC talks to it over TLS, trusting only it. A new one (the main
        // server made another) comes over the link already pinned, or over the first, already authenticated, exchange.
        this.takeCert(serverUrl, r);
    }
}
/**
 * The heartbeat's verdict (off switch, licence), when it may be obeyed (release 1.32): signed with this PC's sync key
 * over the nonce this PC just sent. A main server from before 1.32 signs nothing: its verdict is taken as before, until
 * the first signed one — from then on only signed verdicts count, so stripping the signature does not get one past.
 */
export function trustedVerdict(r, nonce) {
    if (typeof r?.killed !== "boolean")
        return null;
    const v = { status: String(r.status ?? ""), killed: r.killed, lockMessage: r.lockMessage ?? null, lockReason: r.lockReason ?? null,
        licenceOk: !!r?.licence?.ok, offlineDays: typeof r?.licence?.offlineDays === "number" ? r.licence.offlineDays : null };
    const key = db().key;
    if (typeof r.verdictMac === "string" && key) {
        if (r.verdictMac !== heartbeatMac(key, nonce, v))
            return null;
        if (!nodeConfig().signedVerdicts)
            updateNodeConfig({ signedVerdicts: true });
        return v;
    }
    return nodeConfig().signedVerdicts ? null : v;
}
/**
 * Whether to take a fresh copy now (release 1.35). A copy is the whole database: on years of history it takes the main
 * server seconds to make and the network a while to carry, and every PC asked for one each round anything changed
 * anywhere in the hospital. After a copy that took a while, a PC waits ten times as long before the next (at most ten
 * minutes): a small database still refreshes every round, a big one every minute or two. Its own work is sent every
 * round whatever this says; "Sync now" takes a copy at once.
 */
export function pullDue(last, now, asked = false) {
    if (asked || !last.at)
        return true;
    return now - last.at >= Math.min(10 * last.ms, 10 * 60_000);
}
let singleton = null;
export function agent() { return (singleton ??= new PharmacyAgent()); }
/**
 * Pharmacy PC: an id made here for a row the main server has since given its own id (and this PC's copy now has under
 * that id) is read as the main server's id — in the address and the body of each request — so a screen opened before
 * the copy was refreshed (a walk-in ticket being filled in) keeps working.
 */
export function aliasOfflineIds(text) {
    const nodeId = nodeConfig().nodeId;
    if (nodeConfig().role !== "pharmacy" || !nodeId)
        return text;
    return rewriteOfflineIds(text, nodeId, (id) => db().get("SELECT main_id FROM id_aliases WHERE local_id = ? AND active = 1", [id])?.main_id);
}
/**
 * Whether a write to `url` is queued for the main server. Sign-ins stay on this PC, but a password change, and the
 * user's interface language, are replayed: the next copy from the main server would otherwise bring the old ones back.
 * Chat presence (every few seconds per open screen) is not queued: replaying it would only keep the outbox from ever
 * emptying, which holds back every fresh copy from the main server; the sync heartbeat carries it instead. (Read marks
 * are sent only when new messages are read, and are replayed: the next copy would otherwise make them unread.)
 */
export function queuedWrite(url, method) {
    return /^(POST|PUT|PATCH|DELETE)$/.test(method) && url.startsWith("/api/")
        && !/^\/api\/(local|system|sync|network|update|licence|print)\b/.test(url) && !/^\/api\/auth\/(?!(?:password|ui-lang)(?:[?#]|$))/.test(url)
        && !/^\/api\/chat\/heartbeat(?:[/?#]|$)/.test(url);
}
// Admin changes made here are refused by the main server (they are recorded only so they show as rejected work):
// their bodies, new users' passwords among them, need not be kept or sent.
// (a second pharmacist's password, given for a high-alert medicine, is never kept: core/safety.ts scrubSafetyBody)
const queuedBody = (url, body) => (/^\/api\/admin\//.test(url) ? null : body == null ? null : scrubSafetyBody(body));
// (1.75) An anonymous report is queued with nobody's name and only the day: the queue, the work already sent and the work
// refused all keep the row (modules/quality/anonymous.ts).
const queuedUser = (url, ctx) => (isAnonymousReport(url) ? null : ctx?.userId ?? null);
const queuedAt = (url) => (isAnonymousReport(url) ? `${nowIso().slice(0, 10)}T00:00:00` : nowIso());
// The rows a write created here, with this PC's ids: the main server matches them to the rows it creates for the same
// work, so later work that uses them (lines of a new walk-in ticket, dispensing a new order) replays too.
const ownRows = (created) => { const own = created.filter(([, rowId]) => rowId >= OFFLINE_ID_BASE); return own.length ? JSON.stringify(own) : null; };
const json = (v) => (v?.length ? JSON.stringify(v) : null);
/**
 * The batches a write's dispensing took (and, since 1.40, its transfers sent) here, as queued: only lines whose
 * dispense or transfer_batches row is still there (a transaction rolled back took nothing; its row id may since have
 * gone to a later line, which then counts instead), without the row ids, which mean nothing to the main server. Null
 * when the write took no stock.
 */
export function queuedBatches(d, list) {
    if (!list?.length)
        return null;
    const latest = new Map();
    const key = (u) => (u.kind === "transfer" ? `t${u.transferBatchId}` : `d${u.dispenseId}`);
    for (const u of list)
        latest.set(key(u), u);
    const kept = list.filter((u) => latest.get(key(u)) === u && (u.kind === "transfer"
        ? u.transferBatchId != null && d.get("SELECT 1 FROM transfer_batches WHERE id = ? AND from_batch_id = ? AND item_id = ?", [u.transferBatchId, u.batchId ?? null, u.itemId])
        : u.dispenseId != null && d.get("SELECT 1 FROM dispenses WHERE id = ? AND batch_id = ? AND item_id = ?", [u.dispenseId, u.batchId ?? null, u.itemId])));
    return kept.length ? JSON.stringify(kept.map(({ dispenseId: _d, transferBatchId: _t, batchId: _b, ...u }) => u)) : null;
}
/**
 * Inside the transaction that commits a queued write's work (the database write observer, platform/hub.ts): its
 * outbox row commits with it. Queued only once the answer was sent, work done here could be committed and then never
 * reach the main server — this PC stopping in between (a power cut, the app closed) — and the next copy from the main
 * server would then remove it from here as well. A later transaction of the same write brings the row up to date.
 */
export function queueAtCommit(d, w, created, uuids, batches) {
    if (w.queued) {
        d.run("UPDATE outbox SET created = ?, uuids = ?, batches = ? WHERE op_id = ?", [ownRows(created), json(uuids), queuedBatches(d, batches), w.opId]);
        return;
    }
    const r = w.request(), at = queuedAt(r.url);
    d.run("INSERT OR IGNORE INTO outbox(op_id, at, user_id, location_id, method, url, body, created_at, created, uuids, batches) VALUES (?,?,?,?,?,?,?,?,?,?,?)", [w.opId, at, queuedUser(r.url, r.ctx), r.ctx?.locationId ?? null, r.method, r.url, queuedBody(r.url, r.body), at, ownRows(created), json(uuids),
        queuedBatches(d, batches)]);
}
/**
 * onSend hook (pharmacy role): record each successful business write so it can be replayed on the main server. A write
 * whose work committed is queued already (queueAtCommit): its row gets what is known only now (what it dispensed). It
 * stays queued whatever the answer: its work is in this PC's copy, so the main server must have it too (or say why not).
 */
export function recordWrites(url, method, status, body, opId, ctx, at, created = [], more = {}) {
    if (!queuedWrite(url, method))
        return;
    if (more.queued)
        lastWriteAt = Date.now();
    if (status < 200 || status >= 300)
        return;
    lastWriteAt = Date.now();
    const id = opId ?? randomUUID();
    try {
        // Also the run ids made here (the main server gives its runs the same ones) and what was dispensed here (compared
        // with what the main server can dispense), and the batches it took here (the main server takes the same ones).
        // (A queued row already sent and applied is gone: nothing to add then.)
        const batches = queuedBatches(db(), more.batches);
        if (more.queued)
            db().run("UPDATE outbox SET created = ?, uuids = ?, outcome = ?, batches = ? WHERE op_id = ?", [ownRows(created), json(more.uuids), more.outcome ? JSON.stringify(more.outcome) : null, batches, id]);
        else
            db().run("INSERT OR IGNORE INTO outbox(op_id, at, user_id, location_id, method, url, body, created_at, created, uuids, outcome, batches) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)", [id, isAnonymousReport(url) ? queuedAt(url) : at, queuedUser(url, ctx), ctx?.locationId ?? null, method, url, queuedBody(url, body), queuedAt(url), ownRows(created),
                json(more.uuids), more.outcome ? JSON.stringify(more.outcome) : null, batches]);
    }
    catch { /* outbox best-effort; the write already succeeded locally */ }
}
