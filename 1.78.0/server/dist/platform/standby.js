// The standby server (release 1.76, docs/NETWORK.md → The standby server), the main server's side: the hospital
// administrator chooses one of the joined pharmacy PCs, and that PC keeps a full copy of this server.
//
//   What it gets   the whole database as it is (encrypted with this server's own key: nothing is left out, unlike a
//                  pharmacy PC's copy), and beside it, sealed for that PC, what a move file carries: the key that opens
//                  it, the certificate and its key, the id, the licence. standby-copy.ts keeps it there; takeover.ts
//                  turns that PC into the main server when this one is dead.
//   When           the standby asks, every few minutes. Nothing changed since its copy: a few bytes say so. Changed: a
//                  copy is made in a worker thread, in the same queue as the pharmacy PCs' copies (snapshot.ts), so the
//                  main server goes on answering. A big database waits ten times as long as its copy took.
//   Who            only the chosen PC, proven by its token over the pinned certificate, gets it. Choosing it needs the
//                  Hospital administrator with the password again (standby-routes.ts): the copy is all a stolen main
//                  server would give. The owner's remote access and phones reach none of these routes.
import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { z } from "zod";
import { db } from "../db/index.js";
import { HttpError } from "../lib/http-error.js";
import { toLocalIso } from "../lib/time.js";
import { featureOn } from "../core/feature-gate.js";
import { pinFolder } from "../modules/admin/offsite.js";
import { nodeConfig } from "./node-config.js";
import { dataPath } from "./paths.js";
import { appVersion } from "./version.js";
import { runWorker } from "./workers.js";
import { inTurn } from "./snapshot.js";
import { displayCode, graceCeiling, installedLicenceText, machineCodeOrNull } from "./licence.js";
import { serverCertificate } from "./tls.js";
import { tlsInfo } from "./tls-state.js";
import { ownReign, replacedBy } from "./reign.js";
export const FEATURE = "standby_server";
const META = (k) => { try {
    return JSON.parse(db().get("SELECT value FROM schema_meta WHERE key = ?", [k])?.value ?? "null");
}
catch {
    return null;
} };
/** (bookkeeping: not a change the pharmacy PCs, or the standby itself, need a fresh copy for) */
const SET = (k, v) => db().untracked(() => db().run("INSERT OR REPLACE INTO schema_meta(key, value) VALUES (?, ?)", [k, JSON.stringify(v)]));
const realNowIso = () => toLocalIso(new Date());
/** A copy older than this is said to be old (System health, both PCs' screens). */
export const STALE_MS = 30 * 60_000;
export const staleCopy = (asOf, now = Date.now()) => !asOf || now - new Date(asOf).getTime() > STALE_MS;
const choice = () => META("standby");
const report = () => META("standby_report");
/** The chosen PC, while the feature is on and that PC is still joined and turned on. */
export function standbyNode() {
    const c = choice();
    if (!c?.nodeId || nodeConfig().role !== "server" || !featureOn(FEATURE))
        return null;
    return db().get(`SELECT n.id, n.name, l.name AS pharmacy, n.last_seen_at AS lastSeenAt, n.version FROM nodes n LEFT JOIN locations l ON l.id = n.location_id
    WHERE n.id = ? AND n.status = 'active'`, [c.nodeId]) ?? null;
}
export function chooseStandby(nodeId, by) {
    const last = report()?.url ?? choice()?.lastUrl ?? null;
    if (nodeId !== null) {
        if (!tlsInfo())
            throw new HttpError(409, "This server answers without HTTPS, so its copy cannot be sent safely. Start it with HTTPS (the usual way) first");
        if (!db().key)
            throw new HttpError(409, "This server's database is not encrypted, so its copy cannot be sent");
        if (!db().get("SELECT 1 FROM nodes WHERE id = ? AND status = 'active'", [nodeId]))
            throw new HttpError(404, "PC not found, or turned off");
        // the online backup's folder is named by this PC's machine code: written down now, so a standby that takes over keeps it
        pinFolder();
    }
    dropPrepared();
    SET("standby", { nodeId, at: realNowIso(), by, lastUrl: last });
    SET("standby_report", null);
}
/**
 * The feature turned off: the choice is forgotten, so that turning it on again (which the owner's remote access can do,
 * as it can every feature) sends no copy anywhere until the hospital's administrator chooses a PC again, with a password.
 */
export function forgetWhenOff() {
    const c = choice();
    if (c?.nodeId && nodeConfig().role === "server" && !featureOn(FEATURE))
        chooseStandby(null, c.by ?? 0);
}
/** Whether a standby was ever chosen here: only then does this server look out for one that took over (standby-watch.ts). */
export const standbyEver = () => choice() !== null;
/** Where the standby (the one now, or the last one) answers. */
export const standbyUrl = () => report()?.url ?? choice()?.lastUrl ?? null;
/** What /api/sync/state adds for a pharmacy PC (hub.ts). */
export function standbyState(nodeId) {
    forgetWhenOff();
    const n = standbyNode();
    // (with no standby now: where the last one, or the main server this one took over from, was. Asked only when this
    // server does not answer, and followed only if it is the main server again)
    return { standby: n?.id === nodeId, standbyUrl: standbyUrl(), reign: ownReign() };
}
/** Admin → Network and System health. */
export function standbyStatus() {
    const n = standbyNode(), r = n ? report() : null;
    return { feature: featureOn(FEATURE), https: !!tlsInfo(), chosen: n, asOf: r?.asOf ?? null, checkedAt: r?.checkedAt ?? null, size: r?.size ?? null, error: r?.error ?? null,
        stale: !!n && staleCopy(r?.asOf), machineCode: r?.machineCode ? displayCode(r.machineCode) : null };
}
const manifestSchema = z.object({ typ: z.literal("hps-standby"), v: z.literal(1), id: z.string().uuid(), asOf: z.string().min(19).max(40), revision: z.string().max(80),
    version: z.string().max(40), fromMachine: z.string().max(80), node: z.object({ nodeUuid: z.string().uuid(), name: z.string().min(1).max(200) }),
    tls: z.object({ cert: z.string().max(20_000), key: z.string().max(20_000) }), dbKey: z.string().regex(/^[0-9a-f]{64}$/), licence: z.string().max(100_000).nullable(),
    graceEnd: z.string().max(40).nullable(), sha256: z.string().regex(/^[0-9a-f]{64}$/), size: z.number().int().positive(), lastAudit: z.number().int() });
/**
 * The standby's own key, which seals what it keeps: derived from its sync key, which is also its database key and is
 * kept only in its db.key (sealed to that PC on Windows, keys.ts). The manifest is therefore as well protected there as
 * the main server's own db.key and certificate key are here.
 */
const sealKey = (syncKey) => createHmac("sha256", Buffer.from(syncKey, "utf8")).update("hps standby copy v1").digest();
export function sealManifest(m, syncKey, pcUuid) {
    const iv = randomBytes(12), c = createCipheriv("aes-256-gcm", sealKey(syncKey), iv);
    c.setAAD(Buffer.from(pcUuid, "utf8"));
    const ct = Buffer.concat([c.update(JSON.stringify(m), "utf8"), c.final()]);
    return Buffer.concat([iv, c.getAuthTag(), ct]).toString("base64");
}
/** The manifest, or null: it was not sealed for this PC with this key, or it was changed. */
export function openManifest(text, syncKey, pcUuid) {
    try {
        const b = Buffer.from(text, "base64");
        const d = createDecipheriv("aes-256-gcm", sealKey(syncKey), b.subarray(0, 12), { authTagLength: 16 });
        d.setAAD(Buffer.from(pcUuid, "utf8"));
        d.setAuthTag(b.subarray(12, 28));
        return manifestSchema.parse(JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString("utf8")));
    }
    catch {
        return null;
    }
}
let prepared = null;
/** A copy waits this long to be fetched. */
const KEEP_MS = 30 * 60_000;
function dropPrepared() { if (prepared)
    rmSync(prepared.file, { force: true }); prepared = null; }
/** The standby asks (POST /api/sync/standby/prepare): unchanged since the copy it has, or a new one made for it. */
export async function prepareCopy(n, ip, b) {
    if (standbyNode()?.id !== n.id)
        throw new HttpError(403, "This PC is not the standby server", { code: "not_standby" });
    const url = `https://${ip.replace(/^::ffff:/, "")}:${b.port}`;
    const was = report();
    if (was?.url !== url || was?.machineCode !== b.machineCode)
        SET("standby_report", { asOf: null, checkedAt: null, size: null, error: null, at: realNowIso(), ...was, url, machineCode: b.machineCode });
    const revision = `${db().bootId}:${db().revision}`, asOf = realNowIso();
    if (b.have === revision) {
        const r = report();
        if (r)
            SET("standby_report", { ...r, asOf, at: asOf, error: null });
        return { unchanged: true, asOf };
    }
    // A copy of a newer version than the standby runs could not be opened there: it keeps the one it has until it has updated.
    if (b.version !== appVersion())
        return { wait: "version" };
    const tls = tlsInfo() ? serverCertificate() : null, key = db().key;
    if (!tls || !key)
        throw new HttpError(409, "This server's copy cannot be sent without HTTPS and an encrypted database");
    if (prepared && prepared.nodeId === n.id && prepared.revision === revision && Date.now() - prepared.at < KEEP_MS)
        return { id: prepared.id, sealed: prepared.sealed, size: prepared.size, sha256: prepared.sha256 };
    dropPrepared();
    const id = randomUUID(), file = dataPath(`standby-out-${id}.tmp`);
    return inTurn(async () => {
        // (read again: other PCs' copies may have been made meanwhile)
        const revision = `${db().bootId}:${db().revision}`, asOf = realNowIso();
        try {
            const made = await runWorker(import.meta.url, "standby-worker", { op: "make", from: db().file, key, file });
            const c = nodeConfig();
            const m = { typ: "hps-standby", v: 1, id, asOf, revision, version: appVersion(), fromMachine: machineCodeOrNull() ?? "",
                node: { nodeUuid: c.nodeUuid, name: c.name }, tls: { cert: tls.cert, key: tls.key }, dbKey: key, licence: installedLicenceText(), graceEnd: graceCeiling(), ...made };
            dropPrepared();
            prepared = { id, nodeId: n.id, file, revision, asOf, size: made.size, sha256: made.sha256, sealed: sealManifest(m, n.sync_key, n.node_uuid), at: Date.now() };
            return { id, sealed: prepared.sealed, size: made.size, sha256: made.sha256 };
        }
        catch (e) {
            rmSync(file, { force: true });
            throw e;
        }
    });
}
/** The file of a prepared copy, for the PC it was made for. */
export function preparedFile(nodeId, id) {
    if (standbyNode()?.id !== nodeId)
        throw new HttpError(403, "This PC is not the standby server", { code: "not_standby" });
    if (!prepared || prepared.id !== id || prepared.nodeId !== nodeId)
        throw new HttpError(404, "This copy is no longer here: ask again");
    return { file: prepared.file, size: prepared.size };
}
/** The standby says how it went: the copy with this id arrived whole and opens there, or what went wrong. */
export function noteReport(nodeId, r) {
    if (standbyNode()?.id !== nodeId)
        return;
    const was = report(), at = realNowIso();
    if (!was)
        return;
    if (r.ok && prepared && prepared.id === r.id) {
        SET("standby_report", { ...was, asOf: prepared.asOf, checkedAt: at, size: prepared.size, error: null, at });
        dropPrepared();
    }
    else if (!r.ok)
        SET("standby_report", { ...was, error: (r.error ?? "The copy could not be kept").slice(0, 300), at });
}
export const tookOver = () => META("took_over");
export const setTookOver = (t) => SET("took_over", t);
/**
 * On a main server that was replaced: what was done on it after the copy the new one runs on, and is not there. Work of
 * the pharmacy PCs is left out: they send it again to the new main server by themselves (generation.ts).
 */
export function leftBehind(limit = 200) {
    // (a PC that took over, and was itself replaced when the old main server was made the main server again: what it did since)
    const by = replacedBy(), since = by?.lastAudit ?? tookOver()?.lastAudit;
    if (!by || since == null)
        return { count: 0, rows: [] };
    // (audit lines the pharmacy PCs' work made here are known by the ids those PCs gave them: hub.ts mapCreatedIds)
    const where = `a.id > ? AND a.user_id IS NOT NULL AND a.action NOT LIKE 'auth.%' AND a.action NOT LIKE 'network.%' AND a.action NOT LIKE 'system.%'
    AND NOT EXISTS (SELECT 1 FROM replay_ids r WHERE r.table_name = 'audit_log' AND r.main_id = a.id)`;
    return { count: db().get(`SELECT COUNT(*) c FROM audit_log a WHERE ${where}`, [since]).c,
        rows: db().all(`SELECT a.id, a.at, u.display_name AS user, a.action, a.entity, a.entity_id AS entityId, a.details FROM audit_log a LEFT JOIN users u ON u.id = a.user_id
      WHERE ${where} ORDER BY a.id LIMIT ?`, [since, limit]) };
}
