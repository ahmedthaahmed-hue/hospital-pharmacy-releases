import { createHash, randomUUID } from "node:crypto";
import { db } from "../db/index.js";
import { HttpError } from "../lib/http.js";
import { currentScope } from "./clock.js";
import { isInternal } from "./hub.js";
const WRITE = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const ID = /^[A-Za-z0-9-]{16,64}$/;
/** A screen's own background calls, and calls that only work something out: nothing to do twice, not remembered.
 * And (1.75) an anonymous report, since this table keeps whose press it was (modules/quality/anonymous.ts). */
const NOT_KEPT = /^\/api\/(chat\/(heartbeat|read)|runs\/preview|stock\/fefo-plan|orders\/\d+\/drip-calc|quality\/errors\/anonymous)(\?|$)/;
/** How long a press is remembered (the screens send one again within minutes, never days). */
const KEEP_MS = 24 * 60 * 60_000;
/** A press still unfinished after this long was cut off (its answer was never sent). */
const STUCK_MS = 2 * 60_000;
const PENDING = 0;
/** This run of the server: a press left unfinished by an earlier run was interrupted by a stop. */
const BOOT = randomUUID();
/** An answer of this file's own: the code also in details, where the screens read it (web/src/lib/api.ts). */
const answer = (code, error) => JSON.stringify({ code, error, details: { code } });
const INTERRUPTED = answer("press_interrupted", "The server stopped while doing this. Check whether it was done (the stock, the list) before doing it again");
const PARTLY = answer("press_partly_done", "This stopped with an error after part of it was saved. Check what was done before doing it again");
const json = "application/json; charset=utf-8";
let prunedAt = 0;
/**
 * What the press asked for: the same id sent again must ask for the same, at the same pharmacy (the session's pharmacy
 * decides where a dispense or a receipt lands, so the same body after switching pharmacy is other work).
 */
function requestOf(req) {
    const b = req.body;
    const h = createHash("sha256").update(`${req.method} ${req.url} @${req.ctx.locationId}\n`);
    if (Buffer.isBuffer(b))
        h.update(b);
    else
        h.update(JSON.stringify(b ?? null));
    return h.digest("hex");
}
/** In the signed-in part of the API, after its session hook (app.ts). */
export function pressHooks(app) {
    // (preValidation: the body is read, and on a pharmacy PC this write is not yet opened for the main server's queue,
    // so the record written here is bookkeeping, not work to send on)
    app.addHook("preValidation", async (req, reply) => {
        const id = req.headers["x-press-id"];
        if (id === undefined || !WRITE.has(req.method) || isInternal(req) || !req.ctx)
            return;
        if (typeof id !== "string" || !ID.test(id))
            throw new HttpError(400, "Invalid press id");
        if (NOT_KEPT.test(req.url))
            return;
        const user = req.ctx.userId, request = requestOf(req), now = Date.now();
        const row = db().get("SELECT request, status, response, boot, at FROM press_ids WHERE user_id = ? AND press_id = ?", [user, id]);
        if (row) {
            // (a pharmacy PC: this answer is not work done here now, so it is not queued for the main server again)
            req.opReplayed = true;
            if (row.request !== request)
                return reply.code(409).type(json).send(answer("press_reused", "This press was already used for other work: press again"));
            if (row.status === PENDING) {
                if (row.boot === BOOT && Date.parse(row.at) > now - STUCK_MS)
                    return reply.code(409).type(json).send(answer("press_pending", "This is still being done: wait a moment, then look before pressing again"));
                db().untracked(() => db().run("UPDATE press_ids SET status = 409, response = ? WHERE user_id = ? AND press_id = ?", [INTERRUPTED, user, id]));
                return reply.code(409).type(json).send(INTERRUPTED);
            }
            return reply.code(row.status).header("x-press-replayed", "1").type(json).send(row.response ?? "{}");
        }
        db().untracked(() => {
            if (now - prunedAt > 10 * 60_000) {
                prunedAt = now;
                db().run("DELETE FROM press_ids WHERE at < ?", [new Date(now - KEEP_MS).toISOString()]);
            }
            // first the record, then the work: a second copy arriving while this one still runs finds it (lock, then check)
            db().run("INSERT INTO press_ids(user_id, press_id, request, status, response, boot, at) VALUES (?,?,?,?,?,?,?)", [user, id, request, PENDING, null, BOOT, new Date(now).toISOString()]);
        });
        // the database's change counter now: any save made while this press runs (in a transaction or not) moves it
        req.press = { user, id, revision: db().revision };
    });
    app.addHook("onSend", async (req, reply, payload) => {
        const p = req.press;
        if (!p)
            return payload;
        req.press = undefined;
        // Something was saved: a transaction committed in this request (a pharmacy PC's writes always run in one), or the
        // change counter moved (a plain write on the main server). Another request saving meanwhile also moves it: then
        // the press counts as partly done and the person is asked to check, never run twice.
        const status = reply.statusCode, done = !!currentScope()?.committed || db().revision !== p.revision;
        db().untracked(() => {
            // Not a final answer (an error, signed out, locked, too many tries) and nothing saved: the press may run again.
            if (!done && (status >= 500 || status === 401 || status === 423 || status === 429))
                db().run("DELETE FROM press_ids WHERE user_id = ? AND press_id = ?", [p.user, p.id]);
            // An error after part of the work was saved: never run again by itself.
            else if (status >= 500)
                db().run("UPDATE press_ids SET status = 409, response = ? WHERE user_id = ? AND press_id = ?", [PARTLY, p.user, p.id]);
            else
                db().run("UPDATE press_ids SET status = ?, response = ? WHERE user_id = ? AND press_id = ?", [status, typeof payload === "string" ? payload : null, p.user, p.id]);
        });
        return payload;
    });
}
