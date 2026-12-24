// Moving the main server to a new PC (release 1.71, docs/NETWORK.md → Moving the main server to a new PC).
//
//   Old PC   Admin → Network → "Prepare the move" (the owner, with their password again): the main server stops taking
//            work (the moving state, moveGate below), makes a consistent copy of its database and packs it, with the key
//            that opens it, its TLS certificate and key, its identity (node.json nodeUuid and name), its licence file and
//            its machine code, into one move file, encrypted end to end (AES-256-GCM) under a key derived (scrypt) from a
//            one-time move code shown once on the screen. The code is never written anywhere.
//   New PC   first-run setup → "Move a main server here" (from the PC itself, before setup): the file and the code; every
//            part is checked before anything is installed (the code, the file's seal, the database opening with its
//            key), then it starts as that very main server: the same database, key, certificate and identity.
//   PCs      keep working offline meanwhile. The old server answers their sync with 503 server_moving and no longer says
//            it is a main server, so they look for the certificate they pinned (discovery.ts findMovedServer) and find it
//            at the new PC's address, then send it the work they did meanwhile.
//
// Also (1.71): the certificate, its key and the node identity are kept in the database (schema_meta server_identity,
// left out of every pharmacy PC's copy, snapshot.ts), so a backup restored onto a new PC after the old one was destroyed
// takes them back (hub.ts /restore: reinstateServerIdentity) and the pharmacy PCs find it by themselves too.
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID, scrypt as scryptCb, timingSafeEqual, X509Certificate, createPrivateKey } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, readdirSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { db, adoptDatabase, encryptInPlace, keyFileFor, replaceDb } from "../db/index.js";
import { HttpError } from "../lib/http-error.js";
import { nowIso, toLocalIso } from "../lib/time.js";
import { assertNotThrottled, noteFailure, noteSuccess } from "../lib/rate-limit.js";
import { checkBackupFile } from "../modules/admin/backup-check.js";
import { pinFolder } from "../modules/admin/offsite.js";
import { nodeConfig, updateNodeConfig } from "./node-config.js";
import { dataPath, dbFile } from "./paths.js";
import { saveKey } from "./keys.js";
import { appVersion, compareVersions } from "./version.js";
import { displayCode, graceCeiling, installLicence, installedLicenceText, licenceStatus, limitGrace, machineCodeOrNull, rememberTerm } from "./licence.js";
import { certHash, serverCertificate, useServerCertificate } from "./tls.js";
import { tlsInfo } from "./tls-state.js";
import { reachesApi } from "./remote-path.js";
import { REPLACED_MESSAGE, serverReplaced } from "./reign.js";
const META = (k) => db().get("SELECT value FROM schema_meta WHERE key = ?", [k])?.value ?? null;
const SET = (k, v) => db().run("INSERT OR REPLACE INTO schema_meta(key, value) VALUES (?, ?)", [k, v]);
const DEL = (k) => db().run("DELETE FROM schema_meta WHERE key = ?", [k]);
/** The real time (never a replayed op's). */
const realNowIso = () => toLocalIso(new Date());
/* ---------------- the move code ---------------- */
/** 32 letters and digits that cannot be taken for one another (no I, O, 0 or 1): 5 bits each. */
export const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
/** 24 characters: 120 bits, written in six groups of four (ABCD-EFGH-…). */
export const CODE_LENGTH = 24;
export function newMoveCode() {
    // (256 is a multiple of 32: every character is equally likely)
    const s = [...randomBytes(CODE_LENGTH)].map((b) => CODE_ALPHABET[b & 31]).join("");
    return s.match(/.{4}/g).join("-");
}
/** The code as typed (any case, spaces or dashes), or null when it cannot be one. */
export function normaliseMoveCode(text) {
    const s = text.toUpperCase().replace(/[\s-]/g, "");
    return s.length === CODE_LENGTH && [...s].every((c) => CODE_ALPHABET.includes(c)) ? s : null;
}
/* ---------------- the move file ---------------- */
// magic "HPSMOVE1" | format 1 | scrypt log2 N | r | p | salt 16 | iv 12 | check 16 | ciphertext … | GCM tag 16
// The header is the cipher's additional data: changing any of it fails the seal. The check value (an HMAC under a second
// key derived from the code) tells a wrong code from a damaged file at once, without decrypting the whole file; finding
// the code from it costs the same scrypt per guess as the seal itself.
const MAGIC = Buffer.from("HPSMOVE1", "latin1");
const HEADER = 8 + 4 + 16 + 12 + 16;
const TAG = 16;
/** About 0.5 s and 128 MB of memory per try on a hospital PC: guessing a 120-bit code that way is hopeless. */
export const SCRYPT_COST = { logN: 17, r: 8, p: 1 };
const CHUNK = 1024 * 1024;
const scrypt = (pw, salt, len, o) => new Promise((ok, fail) => scryptCb(pw, salt, len, o, (e, k) => (e ? fail(e) : ok(k))));
async function deriveKeys(code, salt, c) {
    const k = await scrypt(code, salt, 64, { N: 2 ** c.logN, r: c.r, p: c.p, maxmem: 256 * 2 ** c.logN * c.r + 32 * 1024 * 1024 });
    return { enc: k.subarray(0, 32), check: createHmac("sha256", k.subarray(32)).update("hps move check v1").digest().subarray(0, 16) };
}
const manifestSchema = z.object({
    typ: z.literal("hps-move"), v: z.literal(1), createdAt: z.string().max(40), version: z.string().regex(/^\d+\.\d+\.\d+/).max(40),
    fromMachine: z.string().max(80), node: z.object({ nodeUuid: z.string().uuid(), name: z.string().min(1).max(200) }),
    tls: z.object({ cert: z.string().max(20_000), key: z.string().max(20_000) }).nullable(),
    dbKey: z.string().regex(/^[0-9a-f]{64}$/).nullable(), licence: z.string().max(100_000).nullable(),
    graceEnd: z.string().max(40).nullish(),
    dbBytes: z.number().int().min(0),
});
export class MoveError extends Error {
    kind;
    constructor(kind, message) {
        super(message);
        this.kind = kind;
    }
}
const NOT_MOVE = () => new MoveError("not_move_file", "This is not a move file. Choose the .hpmove file made on the old main server (Admin → Network → Prepare the move).");
const WRONG_CODE = () => new MoveError("code", "That move code does not open this file. Type it again exactly as the old main server showed it (24 letters and digits in groups of four).");
const DAMAGED = () => new MoveError("damaged", "This move file was changed or damaged on the way, so nothing was installed. Copy it again, or prepare the move again on the old main server.");
/** Encrypts the manifest and the database file at `dbPath` into the move file `target`, chunk by chunk. Returns its size. */
export async function packMoveFile(target, code, manifest, dbPath, cost = SCRYPT_COST) {
    const norm = normaliseMoveCode(code);
    if (!norm)
        throw new Error("Not a move code");
    const salt = randomBytes(16), iv = randomBytes(12);
    const keys = await deriveKeys(norm, salt, cost);
    const header = Buffer.concat([MAGIC, Buffer.from([1, cost.logN, cost.r, cost.p]), salt, iv, keys.check]);
    const cipher = createCipheriv("aes-256-gcm", keys.enc, iv);
    cipher.setAAD(header);
    const json = Buffer.from(JSON.stringify(manifest), "utf8");
    const len = Buffer.alloc(4);
    len.writeUInt32BE(json.length);
    const out = await open(target, "w", 0o600);
    try {
        let pos = 0;
        const put = async (b) => { if (b.length) {
            await out.write(b, 0, b.length, pos);
            pos += b.length;
        } };
        await put(header);
        await put(cipher.update(Buffer.concat([len, json])));
        const src = await open(dbPath, "r");
        try {
            const buf = Buffer.alloc(CHUNK);
            for (;;) {
                const { bytesRead } = await src.read(buf, 0, CHUNK, null);
                if (!bytesRead)
                    break;
                await put(cipher.update(buf.subarray(0, bytesRead)));
            }
        }
        finally {
            await src.close();
        }
        await put(cipher.final());
        await put(cipher.getAuthTag());
        await out.sync();
        return pos;
    }
    finally {
        await out.close();
    }
}
/** The cost a move file's header asks for, within what this app ever makes (a made-up file cannot ask for gigabytes). */
function costOf(h) {
    if (h.length < HEADER || !h.subarray(0, 8).equals(MAGIC) || h[8] !== 1)
        return null;
    const c = { logN: h[9], r: h[10], p: h[11] };
    // (at most 256 MB of memory per try: 128 × N × r)
    return c.logN >= 14 && c.logN <= 18 && c.r === 8 && c.p >= 1 && c.p <= 4 ? c : null;
}
/**
 * Opens a move file with its code: checks the code (MoveError "code"), decrypts the database into `outDb` and checks the
 * seal over everything (MoveError "damaged": nothing of it is kept). Returns the manifest.
 */
export async function openMoveFile(file, code, outDb) {
    const norm = normaliseMoveCode(code);
    if (!norm)
        throw WRONG_CODE();
    const size = statSync(file).size;
    if (size < HEADER + TAG + 4)
        throw NOT_MOVE();
    const src = await open(file, "r");
    let out = null;
    try {
        const header = Buffer.alloc(HEADER), tag = Buffer.alloc(TAG);
        await src.read(header, 0, HEADER, 0);
        await src.read(tag, 0, TAG, size - TAG);
        const cost = costOf(header);
        if (!cost)
            throw NOT_MOVE();
        const keys = await deriveKeys(norm, header.subarray(12, 28), cost);
        if (!timingSafeEqual(keys.check, header.subarray(40, 56)))
            throw WRONG_CODE();
        const d = createDecipheriv("aes-256-gcm", keys.enc, header.subarray(28, 40), { authTagLength: TAG });
        d.setAAD(header);
        d.setAuthTag(tag);
        out = await open(outDb, "w", 0o600);
        let head = Buffer.alloc(0), manifestText = "", written = 0;
        const buf = Buffer.alloc(CHUNK);
        const take = async (plain) => {
            if (head) {
                head = Buffer.concat([head, plain]);
                if (head.length < 4)
                    return;
                const n = head.readUInt32BE(0);
                if (n > 4 * 1024 * 1024)
                    throw DAMAGED();
                if (head.length < 4 + n)
                    return;
                manifestText = head.subarray(4, 4 + n).toString("utf8");
                plain = head.subarray(4 + n);
                head = null;
            }
            if (plain.length) {
                await out.write(plain, 0, plain.length, written);
                written += plain.length;
            }
        };
        for (let pos = HEADER; pos < size - TAG;) {
            const want = Math.min(CHUNK, size - TAG - pos);
            const { bytesRead } = await src.read(buf, 0, want, pos);
            if (!bytesRead)
                throw DAMAGED();
            pos += bytesRead;
            await take(d.update(buf.subarray(0, bytesRead)));
        }
        try {
            await take(d.final());
        }
        catch (e) {
            if (e instanceof MoveError)
                throw e;
            throw DAMAGED();
        }
        if (head)
            throw DAMAGED();
        let manifest;
        try {
            manifest = manifestSchema.parse(JSON.parse(manifestText));
        }
        catch {
            throw DAMAGED();
        }
        if (manifest.dbBytes !== written)
            throw DAMAGED();
        await out.sync();
        return manifest;
    }
    catch (e) {
        await out?.close().catch(() => undefined);
        out = null;
        rmSync(outDb, { force: true });
        throw e;
    }
    finally {
        await out?.close().catch(() => undefined);
        await src.close();
    }
}
/** Whether this main server is being moved to a new PC, and what was prepared. */
export function moveState() {
    if (nodeConfig().role !== "server")
        return null;
    let v = null;
    try {
        v = META("server_move");
    }
    catch {
        return null;
    }
    if (!v)
        return null;
    try {
        const o = JSON.parse(v);
        return o?.state === "moving" ? { since: String(o.since), by: o.by ?? null, preparedAt: o.preparedAt ?? null, fileName: o.fileName ?? null, size: o.size ?? null } : null;
    }
    catch {
        return null;
    }
}
/** Whether this main server takes no more work: it is being moved, or (1.76) a standby took over from it (reign.ts). */
export const serverMoving = () => moveState() !== null || serverReplaced();
export const movingMessage = () => (serverReplaced() ? REPLACED_MESSAGE : MOVING_MESSAGE);
/** (1.71) Moved here from another PC: from which (its machine code) and when; null when it was not. */
export function movedHere() {
    try {
        const at = META("moved_at");
        return at ? { from: META("moved_from") ?? "", at } : null;
    }
    catch {
        return null;
    }
}
export const MOVING_MESSAGE = "The main server is moving to a new PC. Nothing can be changed here now; the pharmacy PCs keep working from their own copy and send their work to the new main server once it runs.";
/**
 * Writes being handled now, with when each began (the move waits for them before it copies the database). One that
 * never finished (a lost connection that no hook saw) is forgotten after five minutes, so the move is never held up.
 */
const inFlight = new Map();
const STALE_MS = 5 * 60_000;
/** Writes that may still be made while moving: signing in or out, first-run and the PC's own state, the move itself. */
const OPEN_WHILE_MOVING = /^\/api\/(auth|local|relay|fleet|licence)\/|^\/api\/network\/(move|standby)(\/|$)/;
/** (1.76) What the old main server and the one that took over ask each other. */
const REIGN = /^\/api\/sync\/(reign|replaced)$/;
/**
 * While this main server is moving: its pharmacy PCs' sync is refused with 503 server_moving (they work offline, then
 * look for the new PC: pharmacy-agent.ts), and so is every change (423 server_moving) except signing in and out and the
 * move's own steps. Signing in is left to the staff who manage the move (auth/routes.ts startSession). Reading goes on.
 */
export function moveGate(app) {
    app.addHook("onRequest", async (req, reply) => {
        const write = req.method !== "GET" && req.method !== "HEAD" && req.method !== "OPTIONS";
        const path = req.routeOptions?.url ?? req.url.split(/[?#]/)[0];
        if (serverMoving() && !REIGN.test(path)) {
            const replaced = serverReplaced() ? { replaced: true } : {};
            if (path.startsWith("/api/sync/") || req.url.startsWith("/api/sync/"))
                return reply.code(503).header("retry-after", "60").send({ error: movingMessage(), code: "server_moving", ...replaced });
            if (write && reachesApi(req) && !OPEN_WHILE_MOVING.test(path))
                return reply.code(423).send({ error: movingMessage(), code: "server_moving", ...replaced });
        }
        if (write && reachesApi(req))
            inFlight.set(req, Date.now());
    });
    const finish = async (req) => { inFlight.delete(req); };
    app.addHook("onResponse", finish);
    app.addHook("onRequestAbort", finish);
}
/** Waits until no other write is being handled (the prepare request itself is one), at most `ms`. */
async function quiet(ms, self) {
    const end = Date.now() + ms;
    const busy = () => { const now = Date.now(); return [...inFlight].some(([r, at]) => r !== self && now - at < STALE_MS); };
    while (busy()) {
        if (Date.now() > end)
            return false;
        await new Promise((r) => setTimeout(r, 100));
    }
    return true;
}
const moveDir = () => dataPath("move");
const clearMoveFiles = () => rmSync(moveDir(), { recursive: true, force: true });
/** This main server's certificate and key now (null: it serves no HTTPS). */
function currentTls() {
    return tlsInfo() ? serverCertificate() : null;
}
/**
 * Prepares the move: puts this main server into the moving state, waits for the work being saved, copies the database
 * and packs the move file. Returns the move code (shown once, never kept) and the file. Preparing again makes a new file
 * and a new code (the old file is deleted). Throws without leaving the moving state on only when it was not moving before.
 */
export async function prepareMove(userId, opts = {}) {
    if (nodeConfig().role !== "server")
        throw new HttpError(409, "Only the main server can be moved");
    const was = moveState();
    if (!was)
        SET("server_move", JSON.stringify({ state: "moving", since: realNowIso(), by: userId }));
    // (before the copy, so the new main server's audit log says when the move began, and who began it)
    opts.onStart?.();
    const tmp = dataPath(`move-${randomUUID()}.tmp`);
    try {
        if (!(await quiet(opts.waitMs ?? 20_000, opts.request)))
            throw new HttpError(409, "Work is still being saved on the main server. Press Prepare the move again in a minute (nothing new is taken meanwhile).");
        // the online backup's folder is named by this PC's machine code: written down first, so the new PC keeps it
        pinFolder();
        db().snapshotTo(tmp);
        const check = checkBackupFile(tmp, db().key);
        if (!check.ok)
            throw new HttpError(500, `The copy of the database could not be checked: ${check.error ?? "unknown"}`);
        const mc = machineCodeOrNull();
        const c = nodeConfig();
        const manifest = { typ: "hps-move", v: 1, createdAt: realNowIso(), version: appVersion(), fromMachine: mc ? displayCode(mc) : "",
            node: { nodeUuid: c.nodeUuid, name: c.name }, tls: currentTls(), dbKey: db().key, licence: installedLicenceText(), graceEnd: graceCeiling(), dbBytes: statSync(tmp).size };
        const code = newMoveCode();
        clearMoveFiles();
        mkdirSync(moveDir(), { recursive: true });
        const fileName = `hospital-pharmacy-move-${manifest.createdAt.slice(0, 10)}.hpmove`;
        const size = await packMoveFile(join(moveDir(), fileName), code, manifest, tmp, opts.cost);
        const st = moveState() ?? { since: realNowIso(), by: userId };
        SET("server_move", JSON.stringify({ state: "moving", since: st.since, by: st.by, preparedAt: manifest.createdAt, fileName, size }));
        return { code, fileName, size, preparedAt: manifest.createdAt };
    }
    catch (e) {
        if (!was) {
            DEL("server_move");
            clearMoveFiles();
        }
        throw e;
    }
    finally {
        rmSync(tmp, { force: true });
    }
}
/** The prepared move file (path), or null. */
export function moveFile() {
    const s = moveState();
    if (!s?.fileName || !/^hospital-pharmacy-move-[\d-]+\.hpmove$/.test(s.fileName))
        return null;
    const path = join(moveDir(), s.fileName);
    return existsSync(path) ? { path, name: s.fileName } : null;
}
/**
 * Whether another PC on the network already answers as this main server (the move was installed there): a main server
 * showing this server's certificate (or, without HTTPS, its id) at an address that is not this PC's. Replaced in tests.
 */
export const takeover = {
    probe: async () => {
        const { findServers } = await import("./discovery.js");
        const { lanAddresses, appPort } = await import("./first-run.js");
        const { peerCertificate } = await import("./tls.js");
        const mine = new Set(["127.0.0.1", ...lanAddresses()]);
        const own = tlsInfo()?.cert ?? null, uuid = nodeConfig().nodeUuid;
        const r = await findServers({ mode: "all", port: appPort(), accept: async (s) => {
                let host = "";
                try {
                    host = new URL(s.url).hostname;
                }
                catch {
                    return false;
                }
                if (mine.has(host))
                    return false;
                if (!own)
                    return s.nodeUuid === uuid;
                const cert = await peerCertificate(s.url.replace(/^http:/i, "https:")).catch(() => null);
                try {
                    return !!cert && certHash(cert) === certHash(own);
                }
                catch {
                    return false;
                }
            } });
        return r.servers[0]?.url ?? null;
    },
};
/** Ends the moving state (the move did not happen): this main server takes work again and the move file is deleted. */
export async function cancelMove() {
    if (!moveState())
        throw new HttpError(409, "No move is under way");
    const there = await takeover.probe().catch(() => null);
    if (there)
        throw new HttpError(409, `The main server already runs on the new PC (${there}): this PC must not take over again. Switch it off, or set it up afresh.`, { code: "moved_away" });
    DEL("server_move");
    clearMoveFiles();
}
/* ---------------- installing on the new PC ---------------- */
/**
 * Installs a move file on a PC not set up yet: checks the code (throttled like a password), the file's seal and the
 * database opening with its key, then installs the database and its key, the certificate and the identity, and makes
 * this PC that main server. The caller starts its services.
 */
export async function installMove(file, code, ip) {
    if (nodeConfig().role !== "unset")
        throw new HttpError(409, "This PC is already set up");
    assertNotThrottled("move", ip, "move-code");
    const tmp = dataPath(`move-in-${randomUUID()}.tmp`);
    let m;
    try {
        try {
            m = await openMoveFile(file, code, tmp);
        }
        catch (e) {
            if (e instanceof MoveError) {
                if (e.kind === "code")
                    noteFailure("move", ip, "move-code");
                throw new HttpError(e.kind === "code" ? 401 : 400, e.message, { code: `move_${e.kind}` });
            }
            throw e;
        }
        noteSuccess("move", ip, "move-code");
        if (compareVersions(m.version, appVersion()) > 0)
            throw new HttpError(409, `The move file was made by version ${m.version} and this PC runs ${appVersion()}. Install version ${m.version} or newer here first (the Main server installer), then move again with the same file and code.`, { code: "move_newer" });
        const check = checkBackupFile(tmp, m.dbKey);
        if (!check.ok)
            throw new HttpError(400, `The database in the move file does not open: ${check.error ?? "unknown"}. Nothing was installed.`, { code: "move_damaged" });
        if (m.tls) {
            try {
                if (!new X509Certificate(m.tls.cert).checkPrivateKey(createPrivateKey(m.tls.key)))
                    throw new Error();
            }
            catch {
                throw new HttpError(400, "The certificate in the move file does not match its key. Nothing was installed.", { code: "move_damaged" });
            }
        }
        // the database and the key it opens with (db.key, sealed for this PC); this PC's empty one is kept as .previous
        if (m.dbKey)
            adoptDatabase(tmp, m.dbKey, (hex) => saveKey(keyFileFor(dbFile()), hex));
        else {
            if (db().key)
                encryptInPlace(tmp, db().key);
            replaceDb(tmp);
        }
        if (m.tls)
            useServerCertificate(m.tls);
        updateNodeConfig({ role: "server", nodeUuid: m.node.nodeUuid, name: m.node.name, setupAt: nowIso() });
        if (m.licence) {
            try {
                installLicence(m.licence);
            }
            catch { /* the licence names the old PC only: the grace period runs */ }
        }
        db().tx(() => {
            DEL("server_move");
            SET("moved_from", m.fromMachine || "unknown");
            SET("moved_at", realNowIso());
            // sign-ins of the old PC: everyone signs in again here
            db().run("DELETE FROM sessions");
            db().run("INSERT INTO audit_log(at, action, entity, details) VALUES (?,?,?,?)", [nowIso(), "system.moved", "system",
                JSON.stringify({ from: m.fromMachine || null, to: (() => { const mc = machineCodeOrNull(); return mc ? displayCode(mc) : null; })(), preparedAt: m.createdAt, version: m.version })]);
        });
        // (moving a server gives no days its licence did not have)
        limitGrace(m.graceEnd ?? null);
        rememberTerm();
        rememberServerIdentity();
        return { name: m.node.name, from: m.fromMachine, preparedAt: m.createdAt };
    }
    finally {
        rmSync(tmp, { force: true });
    }
}
/** After a move: from where and when, the licence's state here and how long its grace lasts (Admin → Network). */
export function moveSummary() {
    const moved = movedHere();
    if (!moved)
        return null;
    const l = licenceStatus();
    const daysLeft = l.state === "grace" && l.graceUntil ? Math.max(0, Math.ceil((new Date(l.graceUntil).getTime() - Date.now()) / 86_400_000)) : null;
    return { ...moved, licence: { state: l.state, machineCode: l.machineCode, graceUntil: l.graceUntil, daysLeft } };
}
/* ---------------- the identity in backups (a destroyed main server) ---------------- */
const IDENTITY = "server_identity";
/**
 * Keeps this main server's certificate, its key and its id in the database, so a backup restored onto a new PC takes
 * them back. Never in a pharmacy PC's copy (snapshot.ts). Untracked: it is no change the pharmacy PCs need.
 */
export function rememberServerIdentity() {
    try {
        if (nodeConfig().role !== "server")
            return;
        const tls = currentTls();
        if (!tls)
            return;
        const v = JSON.stringify({ cert: tls.cert, key: tls.key, nodeUuid: nodeConfig().nodeUuid });
        if (META(IDENTITY) !== v)
            db().untracked(() => SET(IDENTITY, v));
    }
    catch (e) {
        console.warn(`[move] could not keep the server's identity in the database: ${e?.message ?? e}`);
    }
}
/**
 * After a restore (hub.ts): when the restored database carries a main server's certificate and id other than this
 * PC's (a backup of a main server that was destroyed), this PC takes them, so the pharmacy PCs that pinned that
 * certificate find it here by themselves. Then the database keeps this PC's own. Returns what happened.
 */
export function reinstateServerIdentity() {
    let out = "kept";
    try {
        const v = META(IDENTITY);
        const o = v ? JSON.parse(v) : null;
        const cur = currentTls();
        if (o && typeof o.cert === "string" && typeof o.key === "string" && cur && certHash(o.cert) !== certHash(cur.cert)) {
            const x = new X509Certificate(o.cert);
            if (new Date(x.validTo) > new Date() && x.checkPrivateKey(createPrivateKey(o.key))) {
                useServerCertificate({ cert: o.cert, key: o.key });
                if (typeof o.nodeUuid === "string" && /^[0-9a-f-]{36}$/i.test(o.nodeUuid))
                    updateNodeConfig({ nodeUuid: o.nodeUuid });
                out = "restored";
            }
        }
    }
    catch (e) {
        console.warn(`[move] the restored database's server identity was not taken: ${e?.message ?? e}`);
    }
    rememberServerIdentity();
    return out;
}
/** (tests) The writes being handled now. */
export const writesInFlight = () => inFlight.size;
/** (tests) A digest of a file. */
export const fileSha = (f) => createHash("sha256").update(readFileSync(f)).digest("hex");
/** (tests) Move files in the data folder. */
export const moveFilesLeft = () => (existsSync(moveDir()) ? readdirSync(moveDir()) : []);
