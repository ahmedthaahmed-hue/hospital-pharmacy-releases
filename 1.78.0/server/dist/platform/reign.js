// Which PC is the hospital's main server now (release 1.76, docs/NETWORK.md → The standby server).
//
// A standby PC that takes over has the old main server's certificate, key and id: that is how the pharmacy PCs find it
// by themselves. It also means the old server, if it comes back, looks exactly the same to them. So each take-over is
// written down as a "reign": when it began, signed with the main server's certificate key, which only the main server
// and its standby copy hold. The latest reign wins, always and everywhere:
//   - a main server shows its reign to its pharmacy PCs (/api/sync/state); they keep the latest they saw and take no
//     orders from a main server with an earlier one (or none): they hand it the later reign instead;
//   - a main server that is shown a later reign than its own knows it was replaced. It stops for good: no sync, no
//     changes, no daily sign-ins (server-move.ts moveGate, the same stop as a move to a new PC), also after a restart.
// A reign is public (it says when and where, nothing about patients) and proves itself, so it can be handed to anyone.
// Before any take-over there is none, and nothing here does anything.
import { createPrivateKey, sign, verify, X509Certificate } from "node:crypto";
import { z } from "zod";
import { db } from "../db/index.js";
import { toLocalIso } from "../lib/time.js";
import { nodeConfig, updateNodeConfig } from "./node-config.js";
import { tlsInfo } from "./tls-state.js";
const schema = z.object({ typ: z.literal("hps-reign"), v: z.literal(1), at: z.number().int().positive(), kind: z.enum(["takeover", "takeback"]),
    urls: z.array(z.string().max(100)).max(8), copyAt: z.string().max(40).nullable(), lastAudit: z.number().int().nullable() });
export const proofSchema = z.object({ payload: z.string().max(4000), sig: z.string().max(400) });
/** The reign in a proof signed with this certificate's key, or null. */
export function readReign(proof, certPem) {
    if (!certPem)
        return null;
    const p = proofSchema.safeParse(proof);
    if (!p.success)
        return null;
    try {
        if (!verify("sha256", Buffer.from(p.data.payload), new X509Certificate(certPem).publicKey, Buffer.from(p.data.sig, "base64")))
            return null;
        return schema.parse(JSON.parse(p.data.payload));
    }
    catch {
        return null;
    }
}
/** What a proof this PC already checked says (kept in node.json or the database). */
function kept(proof) {
    try {
        return proof ? schema.parse(JSON.parse(proof.payload)) : null;
    }
    catch {
        return null;
    }
}
const later = (a, b) => ((kept(a)?.at ?? 0) >= (kept(b)?.at ?? 0) ? a : b) ?? null;
const KEY = "reign";
function stored() {
    try {
        return JSON.parse(db().get("SELECT value FROM schema_meta WHERE key = ?", [KEY])?.value ?? "null");
    }
    catch {
        return null;
    }
}
/**
 * This main server's own reign, or null (nobody ever took over). In the database, so that a backup brings it to a new
 * PC, and in node.json, so that restoring an older backup here does not take it back.
 */
export function ownReign() { return later(nodeConfig().reign, stored()); }
/** Begins a new reign here: later than any this PC knows of, whatever its clock says. */
export function beginReign(kind, more, tls) {
    const c = nodeConfig();
    const at = Math.max(Date.now(), ...[c.reign, c.replaced, stored()].map((p) => (kept(p)?.at ?? 0) + 1));
    const payload = JSON.stringify({ typ: "hps-reign", v: 1, at, kind, urls: more.urls ?? [], copyAt: more.copyAt ?? null, lastAudit: more.lastAudit ?? null });
    const proof = { payload, sig: sign("sha256", Buffer.from(payload), createPrivateKey(tls.key)).toString("base64") };
    if (!readReign(proof, tls.cert))
        throw new Error("The main server's certificate and its key do not belong together");
    updateNodeConfig({ reign: proof });
    db().untracked(() => db().run("INSERT OR REPLACE INTO schema_meta(key, value) VALUES (?, ?)", [KEY, JSON.stringify(proof)]));
    return proof;
}
/* ---------------- the main server ---------------- */
/** The later reign that replaced this main server, or null: it is the hospital's main server. */
export function replacedBy() {
    const c = nodeConfig();
    if (c.role !== "server" || !c.replaced)
        return null;
    const by = kept(c.replaced);
    return by && by.at > (kept(ownReign())?.at ?? 0) ? by : null;
}
export const serverReplaced = () => replacedBy() !== null;
export const REPLACED_MESSAGE = "This PC is no longer the main server: another PC took over while it was off. Nothing can be saved here. The pharmacy PCs work with the new main server.";
/** Someone shows this main server a reign. Returns whether this main server is replaced now. */
export function noteReign(proof) {
    const c = nodeConfig();
    if (c.role !== "server")
        return false;
    const r = readReign(proof, tlsInfo()?.cert);
    if (!r)
        return serverReplaced();
    const known = Math.max(kept(ownReign())?.at ?? 0, kept(c.replaced)?.at ?? 0);
    if (r.at > known) {
        const first = !serverReplaced();
        updateNodeConfig({ replaced: proofSchema.parse(proof) });
        console.warn(`[standby] another PC took over as the main server (${r.urls.join(", ") || "address unknown"}): this one stops taking work`);
        if (first)
            db().run("INSERT INTO audit_log(at, action, entity, details) VALUES (?,?,?,?)", [toLocalIso(new Date()), "network.standby.replaced", "system",
                JSON.stringify({ at: toLocalIso(new Date(r.at)), urls: r.urls, copyAt: r.copyAt })]);
    }
    return serverReplaced();
}
/* ---------------- a pharmacy PC ---------------- */
/**
 * What the main server this PC reached says its reign is. False: this PC has seen a later one, so this is an old main
 * server that came back; `known` is what to show it. (Proofs of another certificate are not compared: the main server
 * was set up afresh since, and this PC trusts its new certificate.)
 */
export function noteServerReign(proof) {
    const c = nodeConfig();
    if (!c.serverCert)
        return { current: true, known: null };
    const seen = readReign(c.reign, c.serverCert), now = readReign(proof, c.serverCert);
    if (seen && (now?.at ?? 0) < seen.at)
        return { current: false, known: c.reign };
    if (now && now.at > (seen?.at ?? 0))
        updateNodeConfig({ reign: proofSchema.parse(proof) });
    return { current: true, known: null };
}
