import { createReadStream } from "node:fs";
import { z } from "zod";
import { db } from "../db/index.js";
import { HttpError, audit, parse, requireOwner } from "../lib/http.js";
import { requireFeature } from "../core/feature-gate.js";
import { verifyPassword } from "../auth/passwords.js";
import { throttledCheck } from "../lib/rate-limit.js";
import { describeAudit } from "../modules/admin/audit-text.js";
import { toLocalIso } from "../lib/time.js";
import { nodeConfig } from "./node-config.js";
import { beginReign, noteReign, proofSchema, replacedBy, serverReplaced } from "./reign.js";
import { chooseStandby, leftBehind, noteReport, preparedFile, prepareCopy, standbyNode, standbyStatus, tookOver } from "./standby.js";
import { copyStatus } from "./standby-copy.js";
import { draining, firewallProblem, startTakeover } from "./takeover.js";
import { publicReign, successorAnswers } from "./standby-watch.js";
import { newGeneration } from "./generation.js";
import { serverCertificate } from "./tls.js";
import { lanAddresses, appPort } from "./first-run.js";
const FEATURE = "standby_server";
/** What the administrator types to make a replaced main server the main server again. */
export const TAKE_BACK_WORD = "MAIN SERVER";
function reauth(req, password) {
    const u = db().get("SELECT password_hash FROM users WHERE id = ?", [req.ctx.userId]);
    if (!throttledCheck("reauth", req.ip, req.ctx.username, () => !!u && verifyPassword(password, u.password_hash)))
        throw new HttpError(400, "Wrong password");
}
export async function standbyRoutes(app) {
    app.get("/", async () => {
        const c = nodeConfig();
        // (not behind the feature switch, here and on the standby: a copy or a take-over there is must stay visible)
        if (c.role !== "server")
            return { role: c.role, copy: copyStatus() };
        const by = replacedBy(), t = tookOver();
        let replaced = null;
        if (by) {
            const left = leftBehind(), text = describeAudit(db(), left.rows);
            replaced = { at: toLocalIso(new Date(by.at)), urls: by.urls, copyAt: by.copyAt, count: left.count,
                rows: left.rows.map((r, i) => ({ id: r.id, at: r.at, user: r.user, text: text[i].text, values: text[i].values })) };
        }
        return { role: c.role, ...standbyStatus(), replaced, draining: draining(), firewall: firewallProblem(),
            tookOver: t ? { at: t.at, byName: t.byName, copyAt: t.copyAt, drained: t.drained ?? null, oldSeenAt: t.oldSeenAt ?? null, oldLeft: t.oldLeft ?? null } : null };
    });
    app.post("/choose", async (req) => {
        requireOwner(req); // all of the hospital's data leaves this PC: as with the move file and the recovery key
        if (nodeConfig().role !== "server")
            throw new HttpError(409, "The standby server is chosen on the main server");
        const b = parse(z.object({ nodeId: z.coerce.number().int().positive().nullable(), password: z.string().min(1).max(200) }), req.body);
        if (b.nodeId !== null)
            requireFeature(FEATURE); // (choosing none always works)
        reauth(req, b.password);
        const was = standbyNode()?.name ?? null;
        chooseStandby(b.nodeId, req.ctx.userId);
        audit(req, b.nodeId === null ? "network.standby.none" : "network.standby.choose", "node", b.nodeId, { name: standbyNode()?.name ?? was });
        return { ok: true };
    });
    app.post("/take-back", async (req) => {
        if (!serverReplaced())
            throw new HttpError(409, "This PC was not replaced");
        const b = parse(z.object({ password: z.string().min(1).max(200), word: z.string().max(40) }), req.body);
        reauth(req, b.password);
        if (b.word.trim().toUpperCase() !== TAKE_BACK_WORD)
            throw new HttpError(400, `Type ${TAKE_BACK_WORD} to confirm`);
        const there = await successorAnswers(replacedBy().urls);
        if (there)
            throw new HttpError(409, `The new main server works (${there}), so this PC cannot be the main server again.`, { code: "server_there" });
        // the work done on the other one is not here: the pharmacy PCs send what they kept again (generation.ts)
        newGeneration(db(), "this main server was replaced and is the main server again");
        beginReign("takeback", { urls: lanAddresses().map((a) => `https://${a}:${appPort()}`) }, serverCertificate());
        audit(req, "network.standby.take_back", "system");
        return { ok: true };
    });
}
/** Whether a request came over HTTPS (tests, whose requests have no connection, replace it). */
export const wire = { encrypted: (req) => !!req.raw.socket.encrypted };
/** Under /api/sync (hub.ts syncRoutes, which gives its check of the PC's token). */
export async function standbySyncRoutes(app, { nodeAuth }) {
    const onlyServer = () => { if (nodeConfig().role !== "server")
        throw new HttpError(409, "This PC is not the main server"); };
    app.post("/standby/prepare", async (req) => {
        onlyServer();
        const n = nodeAuth(req);
        if (!wire.encrypted(req))
            throw new HttpError(403, "The copy is sent only over HTTPS");
        const b = parse(z.object({ have: z.string().max(100).nullable(), version: z.string().max(40), port: z.number().int().min(1).max(65535),
            machineCode: z.string().regex(/^[0-9a-f]{32}$/).nullable() }), req.body);
        return prepareCopy(n, req.ip, b);
    });
    app.get("/standby/copy/:id", async (req, reply) => {
        onlyServer();
        const f = preparedFile(nodeAuth(req).id, req.params.id);
        return reply.header("content-type", "application/octet-stream").header("content-length", f.size).send(createReadStream(f.file));
    });
    app.post("/standby/report", async (req) => {
        onlyServer();
        const n = nodeAuth(req);
        noteReport(n.id, parse(z.object({ id: z.string().uuid().nullish(), ok: z.boolean(), error: z.string().max(1000).nullable() }), req.body));
        return { ok: true };
    });
    app.get("/reign", async () => { onlyServer(); return { reign: publicReign() }; });
    app.post("/replaced", async (req) => {
        onlyServer();
        const { reign } = parse(z.object({ reign: proofSchema }), req.body);
        const replaced = noteReign(reign);
        return { replaced, ...(replaced ? { left: leftBehind(0).count } : {}) };
    });
}
const LOOPBACK = /^(127\.\d+\.\d+\.\d+|::1|::ffff:127\.\d+\.\d+\.\d+)$/;
/** Under /api/local (local-routes.ts). */
export async function takeoverRoutes(app) {
    app.post("/takeover", async (req) => {
        if (!LOOPBACK.test(req.ip))
            throw new HttpError(403, "Take over from the standby PC itself: open the app on it");
        const b = parse(z.object({ username: z.string().trim().min(1).max(80), password: z.string().min(1).max(200), code: z.string().trim().max(20).optional(),
            word: z.string().max(40), looked: z.boolean() }), req.body);
        return startTakeover(req.ip, b);
    });
}
