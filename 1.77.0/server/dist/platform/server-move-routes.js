import { createReadStream, statSync } from "node:fs";
import { z } from "zod";
import { db } from "../db/index.js";
import { HttpError, audit, parse, requireOwner } from "../lib/http.js";
import { featureOn, requireFeature } from "../core/feature-gate.js";
import { verifyPassword } from "../auth/passwords.js";
import { throttledCheck } from "../lib/rate-limit.js";
import { nodeConfig } from "./node-config.js";
import { cancelMove, moveFile, moveState, moveSummary, prepareMove } from "./server-move.js";
const onlyServer = () => { if (nodeConfig().role !== "server")
    throw new HttpError(409, "Only the main server can be moved; this is a pharmacy PC"); };
export async function moveRoutes(app) {
    app.get("/", async () => {
        onlyServer();
        const s = moveState();
        return { feature: featureOn("server_move"), moving: s ? { since: s.since, preparedAt: s.preparedAt, fileName: s.fileName, size: s.size } : null,
            moved: moveSummary() };
    });
    app.post("/prepare", async (req) => {
        requireOwner(req);
        requireFeature("server_move");
        onlyServer();
        const { password } = parse(z.object({ password: z.string().min(1).max(200) }), req.body);
        const u = db().get("SELECT password_hash FROM users WHERE id = ?", [req.ctx.userId]);
        if (!throttledCheck("reauth", req.ip, req.ctx.username, () => !!u && verifyPassword(password, u.password_hash)))
            throw new HttpError(400, "Wrong password"); // (1.74) not 401: the screen took that for a sign-out
        const first = !moveState();
        const r = await prepareMove(req.ctx.userId, { request: req, onStart: () => audit(req, "network.move.start", "system", null, { again: !first }) });
        // (never the code: it is shown once, to this admin, and kept nowhere)
        audit(req, first ? "network.move.prepare" : "network.move.prepare_again", "system", null, { file: r.fileName, size: r.size });
        return r;
    });
    app.get("/file", async (req, reply) => {
        requireOwner(req);
        requireFeature("server_move");
        onlyServer();
        const f = moveFile();
        if (!f)
            throw new HttpError(404, "No move file is prepared: press Prepare the move first");
        audit(req, "network.move.download", "system", null, { file: f.name });
        return reply.header("content-type", "application/octet-stream").header("content-length", statSync(f.path).size)
            .header("content-disposition", `attachment; filename="${f.name}"`).send(createReadStream(f.path));
    });
    // (not behind the feature switch: a move prepared before the feature was turned off must still be cancellable)
    app.post("/cancel", async (req) => {
        onlyServer();
        await cancelMove();
        audit(req, "network.move.cancel", "system");
        return { ok: true };
    });
}
