// The standby PC becomes the main server (release 1.76, docs/NETWORK.md → The standby server). An administrator runs it
// on the standby PC itself, when the main server is dead.
//
//   1. startTakeover   checks who asks (against the full copy, where every administrator's password and second step
//                      are: this PC's own copy has neither for them), that the main server is really gone, and that the
//                      copy is whole. Then it lays everything ready in <data>/takeover and restarts the app.
//   2. finishFiles     at that start, before the database is opened: the full copy becomes this PC's database, with its
//                      key, the certificate and node.json. This PC's own old copy, with the work not sent yet, is kept
//                      beside it. Each step may be done again, so a power cut in the middle only means doing it again.
//   3. finishData      once it is open: a new generation (generation.ts: the pharmacy PCs send again what the copy lacks),
//                      a new reign (reign.ts: the old main server is replaced), everyone signs in again.
//   4. drainOwnWork    this PC's own unsent work goes in as it would have from any pharmacy PC (hub.ts /replay, as this
//                      PC, once each by its op ids); then this PC stops being one of the pharmacy PCs.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statfsSync, writeFileSync, copyFileSync } from "node:fs";
import { copyFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { Db, db, keyFileFor, openEncrypted } from "../db/index.js";
import { isDemo } from "../db/demo.js";
import { HttpError } from "../lib/http-error.js";
import { nowIso, toLocalIso } from "../lib/time.js";
import { throttledCheck } from "../lib/rate-limit.js";
import { checkUserPassword } from "../auth/passwords.js";
import { matchCode, matchRecovery } from "../auth/totp.js";
import { accessOf } from "../auth/access.js";
import { nodeConfig, sealedFile, updateNodeConfig, resetNodeConfigCache } from "./node-config.js";
import { dataPath, dbFile } from "./paths.js";
import { loadOrCreateKey, saveKey } from "./keys.js";
import { appVersion, compareVersions } from "./version.js";
import { runWorker } from "./workers.js";
import { appPort, lanAddresses } from "./first-run.js";
import { findServers, localAdapters } from "./discovery.js";
import { certHash, peerCertificate, serverCertificate } from "./tls.js";
import { displayCode, installLicence, limitGrace, machineCodeOrNull, rememberTerm } from "./licence.js";
import { generation, newGeneration } from "./generation.js";
import { agent, carriesPassword, pushSlice, resendAfterRestore } from "./pharmacy-agent.js";
import { beginReign } from "./reign.js";
import { copyStatus, dropCopy, openCopy } from "./standby-copy.js";
import { setTookOver, tookOver } from "./standby.js";
const RESTART_EXIT_CODE = 69;
/** What the administrator types to confirm. */
export const TAKEOVER_WORD = "TAKE OVER";
/** The main server must have been silent this long: one that only restarts (an update, a flicker of the power) is back sooner. */
const SILENT_MS = () => Number(process.env.HPS_TAKEOVER_WAIT_S ?? 120) * 1000;
const dir = (...p) => dataPath("takeover", ...p);
const DB = "db.sqlite", PC_DB = "pc.sqlite";
const readPlan = (name) => { try {
    return JSON.parse(readFileSync(dir(name), "utf8"));
}
catch {
    return null;
} };
/* ---------------- 1. on the standby PC, asked by an administrator ---------------- */
/** How the main server is looked for (tests replace these). */
export const looks = {
    /** Whether this PC is on a network at all: a pulled cable must not look like a dead server. */
    onNetwork: () => localAdapters().length > 0,
    /** A PC that shows the main server's certificate: at its address (whatever it says of itself), or anywhere near. */
    mainServer: async (serverUrl, cert) => {
        const want = certHash(cert);
        const same = async (url) => { const c = await peerCertificate(url.replace(/^http:/i, "https:"), 5000).catch(() => null); try {
            return !!c && certHash(c) === want;
        }
        catch {
            return false;
        } };
        if (await same(serverUrl))
            return serverUrl;
        const r = await findServers({ mode: "near", port: Number(new URL(serverUrl).port || 8080), accept: (s) => same(s.url) }).catch(() => null);
        return r?.servers[0]?.url ?? null;
    },
};
/** For this PC's screens: whether it could take over now (null: this PC is not the standby). */
export function takeoverOffer() {
    const s = copyStatus();
    if (!s)
        return null;
    const a = agent().status(), silentSince = a.online ? null : a.lastContactAt ?? a.offlineSince;
    return { ...s, failed: existsSync(dir("failed.json")), lost: !!silentSince && Date.now() - new Date(silentSince).getTime() >= SILENT_MS() };
}
/** Who asks, checked in the full copy: an administrator who manages the network, with password and second step. */
function administrator(file, key, ip, b) {
    const raw = openEncrypted(file, key);
    try {
        const get = (sql, params = []) => raw.prepare(sql).get(...params);
        const u = get("SELECT * FROM users WHERE username = ? AND active = 1", [b.username]);
        if (!throttledCheck("takeover", ip, b.username, () => checkUserPassword(b.password, u?.password_hash)))
            throw new HttpError(400, "Wrong username or password"); // (not 401: the screen would take that for a sign-out)
        if (!accessOf(u, { get }).perms.has("admin.network"))
            throw new HttpError(403, "Only an administrator who manages the pharmacy PCs can do this");
        if (u.must_change_password)
            throw new HttpError(403, "This account still has its temporary password: use another administrator's account");
        if (u.totp_enabled) {
            if (!b.code)
                throw new HttpError(400, "Type the code from your authenticator app", { code: "needs_code" });
            const ok = throttledCheck("takeover", ip, b.username, () => matchCode(u.totp_secret, b.code, Date.now(), u.totp_last_step ?? null) != null
                || matchRecovery(b.code, JSON.parse(u.totp_recovery || "[]")) >= 0);
            if (!ok)
                throw new HttpError(400, "The code is wrong — use the newest code from the app", { code: "needs_code" });
        }
        return { id: u.id, name: String(u.display_name ?? u.username) };
    }
    finally {
        raw.close();
    }
}
let running = false;
export async function startTakeover(ip, b) {
    const c = nodeConfig();
    if (c.role !== "pharmacy")
        throw new HttpError(409, "Only the standby PC can take over");
    if (running)
        throw new HttpError(409, "This PC is taking over already: wait a minute");
    running = true;
    try {
        const copy = openCopy();
        if (!copy)
            throw new HttpError(409, "This PC has no copy of the main server that it can open, so it cannot take over", { code: "no_copy" });
        const m = copy.manifest, who = administrator(copy.file, m.dbKey, ip, b);
        if (b.word.trim().toUpperCase() !== TAKEOVER_WORD)
            throw new HttpError(400, `Type ${TAKEOVER_WORD} to confirm`);
        if (!b.looked)
            throw new HttpError(400, "Go to the main server first and make sure it is off, then tick the box");
        if (compareVersions(m.version, appVersion()) > 0)
            throw new HttpError(409, `The copy is from version ${m.version} and this PC runs ${appVersion()}. Update this PC first.`);
        // never two main servers: it must be gone, not only unreachable for a moment or from here
        if (!looks.onNetwork())
            throw new HttpError(409, "This PC is not connected to the network, so it cannot tell whether the main server works. Check the network cable of this PC first", { code: "no_network" });
        const a = agent().status(), since = a.lastContactAt ?? a.offlineSince;
        if (a.online || !since || Date.now() - new Date(since).getTime() < SILENT_MS())
            throw new HttpError(409, "The main server answered a moment ago: it may only be restarting. Wait two minutes and try again", { code: "server_there" });
        const there = c.serverUrl ? await looks.mainServer(c.serverUrl, m.tls.cert) : null;
        if (there)
            throw new HttpError(409, `The main server answers at ${there}, so this PC must not take over. If the pharmacy PCs cannot reach it, the network is the problem.`, { code: "server_there" });
        let free = Infinity;
        try {
            const s = statfsSync(dataPath());
            free = s.bavail * s.bsize;
        }
        catch { /* the copy below says */ }
        if (free < m.size + 100 * 1024 * 1024)
            throw new HttpError(409, "This PC's disk is full: free some space first, then try again");
        rmSync(dir(), { recursive: true, force: true });
        mkdirSync(dir("tls"), { recursive: true });
        await copyFile(copy.file, dir(DB));
        await runWorker(import.meta.url, "standby-worker", { op: "check", file: dir(DB), key: m.dbKey, sha256: m.sha256 })
            .catch((e) => { throw new HttpError(409, `The copy of the main server is damaged, so this PC cannot take over: ${e.message}`, { code: "no_copy" }); });
        saveKey(dir("db.key"), m.dbKey);
        copyFileSync(keyFileFor(dbFile()), dir("pc.key"));
        writeFileSync(dir("tls", "server.key"), m.tls.key, { mode: 0o600 });
        writeFileSync(dir("tls", "server.crt"), m.tls.cert);
        if (m.licence)
            writeFileSync(dir("licence"), m.licence, { mode: 0o600 });
        // (this PC's token is kept, sealed, until its own work has gone in: drainOwnWork)
        const next = { role: "server", nodeUuid: m.node.nodeUuid, name: m.node.name, setupAt: nowIso(), nodeId: c.nodeId, nodeToken: c.nodeToken, locationId: c.locationId, reign: c.reign };
        writeFileSync(dir("node.json"), sealedFile(next, m.dbKey), { mode: 0o600 });
        const plan = { at: toLocalIso(new Date()), userId: who.id, byName: who.name, copyAt: copy.asOf, lastAudit: m.lastAudit, fromMachine: m.fromMachine,
            oldUrl: c.serverUrl ?? null, nodeId: c.nodeId ?? null, graceEnd: m.graceEnd, hasLicence: !!m.licence };
        agent().stop();
        writeFileSync(dir("ready.tmp"), JSON.stringify(plan), { flush: true });
        renameSync(dir("ready.tmp"), dir("ready.json")); // from here on the next start is the take-over
        console.warn(`[standby] ${who.name} makes this PC the main server: restarting`);
        // (work saved here until the very end is in this PC's own database, which is taken over whole at the start)
        setTimeout(() => process.exit(RESTART_EXIT_CODE), 1500);
        return { restarting: true, name: m.node.name, copyAt: copy.asOf };
    }
    finally {
        running = false;
    }
}
/* ---------------- 2. at the next start, before the database is opened (main.ts) ---------------- */
/** Windows lets go of a file a moment after the program that had it open ends. */
function move(from, to) {
    for (let i = 0;; i++) {
        try {
            renameSync(from, to);
            return;
        }
        catch (e) {
            if (i >= 40)
                throw e;
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
        }
    }
}
function put(from, to) { copyFileSync(from, `${to}.tmp`); move(`${to}.tmp`, to); }
/** Puts the files of a take-over in place. Returns whether there was one. */
export function finishFiles() {
    if (!existsSync(dir("ready.json")))
        return false;
    const file = dbFile();
    if (existsSync(dir(DB))) {
        if (existsSync(file)) {
            try {
                // this PC's own copy, its journal folded in so that it is one file to move
                const old = openEncrypted(file, loadOrCreateKey(dir("pc.key")));
                try {
                    old.pragma("wal_checkpoint(TRUNCATE)");
                    old.pragma("journal_mode = DELETE");
                }
                finally {
                    old.close();
                }
                move(file, dir(PC_DB));
            }
            catch (e) {
                // nothing was changed yet: this PC goes on as the pharmacy PC it is, and its screen says so
                console.error("[standby] this PC could not take over:", e);
                rmSync(dir(DB), { force: true });
                move(dir("ready.json"), dir("failed.json"));
                return false;
            }
        }
        for (const x of ["-wal", "-shm"])
            rmSync(file + x, { force: true });
        move(dir(DB), file);
    }
    put(dir("db.key"), keyFileFor(file));
    mkdirSync(dataPath("tls"), { recursive: true });
    put(dir("tls", "server.key"), dataPath("tls", "server.key"));
    put(dir("tls", "server.crt"), dataPath("tls", "server.crt"));
    put(dir("node.json"), dataPath("node.json"));
    resetNodeConfigCache();
    move(dir("ready.json"), dir("taken.json"));
    return true;
}
/* ---------------- 3. once the database is open, before anyone is answered ---------------- */
/**
 * Ids given here start well past the ones the old main server gave after the copy was made: a pharmacy PC may still
 * hold an order or a ticket by such an id, and work on it must then be refused and shown (Sync problems), never land on
 * another patient's order that got the same number here.
 */
const ID_GAP = 20_000;
export function finishData() {
    const p = readPlan("taken.json");
    if (!p)
        return false;
    const tls = serverCertificate(), mc = machineCodeOrNull(), d = db();
    if (p.hasLicence) {
        try {
            installLicence(readFileSync(dir("licence"), "utf8"));
        }
        catch { /* it names the old PC only: the grace period runs, as after a move */ }
    }
    d.tx(() => {
        const was = tookOver(); // (the dead server had taken over itself, once: it came with its database)
        if (was?.at !== p.at) { // (not twice, when the power goes between this and the next line's file)
            for (const x of d.all("SELECT name FROM sqlite_master WHERE type = 'table' AND sql LIKE '%AUTOINCREMENT%'")) // (a table still empty has no counter yet)
                d.run("INSERT INTO sqlite_sequence(name, seq) SELECT ?, 0 WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = ?)", [x.name, x.name]);
            d.run("UPDATE sqlite_sequence SET seq = seq + ?", [ID_GAP]);
            d.run("DELETE FROM sessions");
            d.run("DELETE FROM schema_meta WHERE key IN ('server_move', 'standby_report')");
            const set = (k, v) => d.run("INSERT OR REPLACE INTO schema_meta(key, value) VALUES (?, ?)", [k, v]);
            set("standby", JSON.stringify({ nodeId: null, at: p.at, by: null, lastUrl: p.oldUrl }));
            set("moved_from", p.fromMachine ? displayCode(p.fromMachine) : "unknown");
            set("moved_at", p.at);
            setTookOver({ at: p.at, byName: p.byName, copyAt: p.copyAt, oldUrl: p.oldUrl, nodeId: p.nodeId, fromMachine: p.fromMachine, lastAudit: p.lastAudit,
                ...(was ? { before: [...(was.before ?? []), was.fromMachine].filter(Boolean) } : {}) });
            d.run("INSERT INTO audit_log(at, user_id, action, entity, details) VALUES (?, (SELECT id FROM users WHERE id = ?), ?, ?, ?)", [nowIso(), p.userId, "network.standby.takeover", "system",
                JSON.stringify({ copyAt: p.copyAt, from: p.fromMachine ? displayCode(p.fromMachine) : null, to: mc ? displayCode(mc) : null })]);
            newGeneration(d, "a standby PC took over as the main server");
        }
    });
    limitGrace(p.graceEnd);
    rememberTerm();
    beginReign("takeover", { urls: lanAddresses().map((a) => `https://${a}:${appPort()}`), copyAt: p.copyAt, lastAudit: p.lastAudit }, tls);
    dropCopy();
    for (const f of ["taken.json", "licence", "db.key", "node.json"])
        rmSync(dir(f), { force: true });
    rmSync(dir("tls"), { recursive: true, force: true });
    openFirewall();
    console.warn("[standby] this PC is now the hospital's main server");
    return true;
}
/** Windows Firewall: a pharmacy PC's has no opening for others (deploy/setup-pc.ps1), a main server's needs these two. */
function openFirewall() {
    if (process.platform !== "win32")
        return;
    const port = appPort();
    const rule = (name, proto, p) => `if (-not (Get-NetFirewallRule -DisplayName '${name}' -ErrorAction SilentlyContinue)) { New-NetFirewallRule -DisplayName '${name}' -Direction Inbound -Protocol ${proto} -LocalPort ${p} -Action Allow -Profile Domain,Private,Public -ErrorAction Stop | Out-Null }`;
    execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `${rule(`Hospital Pharmacy (port ${port})`, "TCP", port)}; ${rule("Hospital Pharmacy discovery (UDP 41080)", "UDP", 41080)}`], { windowsHide: true, timeout: 60_000 }, (e) => { if (e) {
        firewallError = "Windows Firewall could not be opened for the other PCs";
        console.warn(`[standby] ${firewallError}: ${e.message}`);
    } });
}
let firewallError = null;
export const firewallProblem = () => firewallError;
/* ---------------- 4. this PC's own work ---------------- */
/** This PC's old copy, while work of it may still wait. */
const waiting = () => existsSync(dir(PC_DB));
/** Hands this PC's own unsent work to the main server it has become. Returns whether everything went in. */
export async function drainOwnWork(app) {
    if (!waiting())
        return true;
    const c = nodeConfig(), t = tookOver();
    if (!t || !c.nodeToken || !c.nodeId) {
        rmSync(dir(), { recursive: true, force: true });
        return true;
    }
    const old = new Db(dir(PC_DB), loadOrCreateKey(dir("pc.key")));
    let done = t.drained?.done ?? 0;
    try {
        // work already sent, which the copy may be too old to hold, first and in its order (generation.ts)
        resendAfterRestore(old, generation());
        const issue = (o) => db().run(`INSERT INTO sync_issues(node_id, op_id, at, user_id, method, url, body, status, error, reported_at) VALUES (?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(node_id, op_id) DO NOTHING`, [c.nodeId, o.op_id, o.at, o.user_id, o.method, o.url, carriesPassword(o.url) ? null : o.body, o.status, o.error, nowIso()]);
        for (;;) {
            const ops = pushSlice(old.all("SELECT * FROM outbox ORDER BY seq LIMIT 100"));
            if (!ops.length)
                break;
            const json = (v) => (v ? JSON.parse(v) : null);
            const r = await app.inject({ method: "POST", url: "/api/sync/replay", headers: { "x-node-token": c.nodeToken, "x-hps-copy": isDemo(() => old) ? "demo" : "real" },
                payload: { ops: ops.map((o) => ({ opId: o.op_id, at: o.at, userId: o.user_id ?? 0, locationId: o.location_id ?? null, method: o.method, url: o.url, body: o.body ?? null,
                        created: json(o.created), uuids: json(o.uuids), outcome: json(o.outcome), ...(o.batches ? { batches: json(o.batches) } : {}) })) } });
            if (r.statusCode !== 200) {
                console.warn(`[standby] this PC's own work waits: ${r.statusCode} ${r.body.slice(0, 200)}`);
                return false;
            }
            let stopped = false;
            for (const x of r.json().results) {
                const o = ops.find((y) => y.op_id === x.opId);
                if (!o)
                    continue;
                if (x.status >= 500) {
                    stopped = true;
                    break;
                }
                // (first the problem, then the queue: a stop in between only looks at it again)
                if (x.status >= 400 || x.warning) {
                    let error = x.warning ?? null;
                    if (!error)
                        try {
                            error = JSON.parse(x.body)?.error ?? null;
                        }
                        catch { /* as it is */ }
                    issue({ ...o, status: x.status, error });
                }
                old.run("DELETE FROM outbox WHERE op_id = ?", [x.opId]);
                done++;
            }
            if (stopped)
                return false;
        }
        // work the main server had refused before it died, and this PC still listed
        for (const f of old.all("SELECT * FROM sync_failures"))
            issue(f);
    }
    finally {
        old.close();
    }
    const issues = db().get("SELECT COUNT(*) c FROM sync_issues WHERE node_id = ? AND resolved_at IS NULL", [c.nodeId]).c;
    db().run("UPDATE nodes SET status = 'disabled', pending_ops = 0 WHERE id = ?", [c.nodeId]);
    setTookOver({ ...tookOver(), drained: { at: toLocalIso(new Date()), done, issues } });
    updateNodeConfig({ nodeToken: undefined, nodeId: undefined, locationId: undefined });
    rmSync(dir(), { recursive: true, force: true });
    console.info(`[standby] this PC's own work is in: ${done} piece(s), ${issues} to check`);
    return true;
}
/** Keeps trying until this PC's own work is in (the system may be locked for a while, say). */
export function startDrain(app) {
    const go = async () => {
        const ok = await drainOwnWork(app).catch((e) => { console.error("[standby] this PC's own work could not be handed over yet:", e); return false; });
        if (!ok)
            setTimeout(() => void go(), 30_000).unref();
    };
    if (waiting())
        void go();
}
/** Whether this PC's own work is still going in (Admin → Network). */
export const draining = () => nodeConfig().role === "server" && waiting();
