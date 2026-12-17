import { z } from "zod";
import { db } from "../../db/index.js";
import { audit, HttpError, notFound, parse, requirePerm, zId } from "../../lib/http.js";
import { nowIso } from "../../lib/time.js";
import { requireFeature } from "../../core/feature-gate.js";
import { nodeConfig } from "../../platform/node-config.js";
import { appVersion } from "../../platform/version.js";
import { cleanNoticeText, NOTICE_MAX_HOURS, setOwnerNotice } from "../../platform/owner-notice.js";
import { carriesPatientData, healthCounts } from "../../platform/owner-remote.js";
import { isInternal } from "../../platform/hub.js";
import { reportCounts } from "./counts.js";
export { reportCounts };
export const REPORT_MAX = 2000;
export const REPLY_MAX = 1000;
/**
 * Text that came from a screen (an error message, the screen's address) with what could name a patient taken out: Arabic
 * words (patients' names are Arabic; so are drug names, a small loss), runs of five or more digits (a patient's ID, a
 * phone number), and anything that looks like an email address. Plain text, at most `max` characters.
 */
export function scrubScreenText(v, max = 200) {
    if (typeof v !== "string")
        return "";
    return v.replace(/[\u0000-\u001f\u007f]/g, " ")
        .replace(/[\u0600-\u06ff\u0750-\u077f\u08a0-\u08ff\ufb50-\ufdff\ufe70-\ufeff]+(?:[\s\u200c\u200f]+[\u0600-\u06ff\u0750-\u077f\u08a0-\u08ff\ufb50-\ufdff\ufe70-\ufeff]+)*/g, "…")
        .replace(/[^\s@]+@[^\s@]+/g, "…").replace(/\d{5,}/g, "#").replace(/\s+/g, " ").trim().slice(0, max);
}
/**
 * The screen as a route without ids: "/patients/900051?tab=orders" → "/patients/:id". Only the path is kept (its query
 * can hold a search for a patient's name), and every part that is not a plain word is an id.
 */
export function scrubScreen(v) {
    if (typeof v !== "string")
        return "";
    const path = v.replace(/^#/, "").split(/[?#]/)[0];
    return path.split("/").map((p) => (p === "" || /^[a-z][a-z-]{0,30}$/.test(p) ? p : ":id")).join("/").slice(0, 120);
}
const reportBody = z.object({
    text: z.string().trim().min(3, "Say what happened (a few words at least)").max(REPORT_MAX, `At most ${REPORT_MAX} characters`),
    screen: z.string().max(400).optional(),
    /** the screen's last errors (web/src/lib/client-errors.ts): when and the message */
    errors: z.array(z.object({ at: z.string().max(40), message: z.string().max(1000) })).max(20).optional(),
});
const shape = (r) => ({ id: r.id, at: r.at, by: r.by_name, pharmacy: r.pharmacy, pc: r.pc, text: r.text, screen: r.screen, version: r.version,
    context: (() => { try {
        return r.context ? JSON.parse(r.context) : null;
    }
    catch {
        return null;
    } })(),
    status: r.status, readAt: r.read_at, reply: r.reply, replyAt: r.reply_at, replyBy: r.reply_by, replySeenAt: r.reply_seen_at });
/** The owner's routes: the main server's own (a pharmacy PC's copy is not where the owner answers). */
function inboxGuard(req) {
    requirePerm(req, "admin.settings");
    if (nodeConfig().role !== "server" || isInternal(req))
        throw new HttpError(409, "Problem reports are answered on the main server");
}
export default async function supportRoutes(app) {
    app.post("/reports", async (req) => {
        requireFeature("problem_report");
        const b = parse(reportBody, req.body);
        const ctx = req.ctx;
        const loc = db().get("SELECT name FROM locations WHERE id = ?", [ctx.locationId]);
        // this PC's System health in counts and line names only (the owner's Control gets the same), and the screen's errors scrubbed
        const health = await healthCounts().catch(() => null);
        const context = {
            health, role: nodeConfig().role,
            errors: (b.errors ?? []).slice(-10).map((e) => ({ at: scrubScreenText(e.at, 40), message: scrubScreenText(e.message) })).filter((e) => e.message),
        };
        // (the fence every answer to the owner has: nothing that names a patient's field goes in)
        if (carriesPatientData(context))
            throw new HttpError(400, "The report's details hold a patient's data: it was not sent");
        const r = db().run(`INSERT INTO problem_reports(at, user_id, by_name, location_id, pharmacy, pc, text, screen, version, context) VALUES (?,?,?,?,?,?,?,?,?,?)`, [nowIso(), ctx.userId, ctx.displayName, ctx.locationId, loc?.name ?? null, nodeConfig().role === "pharmacy" || isInternal(req) ? "pharmacy PC" : "main server",
            b.text, scrubScreen(b.screen) || null, appVersion(), JSON.stringify(context)]);
        audit(req, "support.report", "problem_report", r.lastId);
        return { id: r.lastId };
    });
    app.get("/reports/mine", async (req) => {
        const rows = db().all("SELECT * FROM problem_reports WHERE user_id = ? ORDER BY id DESC LIMIT 20", [req.ctx.userId]);
        return { reports: rows.map((r) => { const s = shape(r); return { id: s.id, at: s.at, text: s.text, status: s.status, reply: s.reply, replyAt: s.replyAt, replyBy: s.replyBy, replySeenAt: s.replySeenAt }; }) };
    });
    app.post("/reports/:id/seen", async (req) => {
        const id = parse(zId, req.params.id);
        const r = db().run("UPDATE problem_reports SET reply_seen_at = ? WHERE id = ? AND user_id = ? AND reply IS NOT NULL AND reply_seen_at IS NULL", [nowIso(), id, req.ctx.userId]);
        if (!r.changes && !db().get("SELECT 1 FROM problem_reports WHERE id = ? AND user_id = ?", [id, req.ctx.userId]))
            throw notFound("Report");
        return { ok: true };
    });
    app.get("/inbox", async (req) => {
        inboxGuard(req);
        const rows = db().all("SELECT * FROM problem_reports ORDER BY id DESC LIMIT 100");
        return { reports: rows.map(shape), counts: reportCounts() };
    });
    app.post("/inbox/:id/read", async (req) => {
        inboxGuard(req);
        const id = parse(zId, req.params.id);
        const r = db().run("UPDATE problem_reports SET status = CASE WHEN status = 'new' THEN 'read' ELSE status END, read_at = COALESCE(read_at, ?) WHERE id = ?", [nowIso(), id]);
        if (!r.changes)
            throw notFound("Report");
        return { ok: true };
    });
    app.post("/inbox/:id/reply", async (req) => {
        inboxGuard(req);
        const id = parse(zId, req.params.id);
        const b = parse(z.object({ text: z.string().trim().min(1, "Write the answer").max(REPLY_MAX), notice: z.boolean().optional(),
            hours: z.number().int().min(1).max(NOTICE_MAX_HOURS).optional() }), req.body);
        if (/[<>]/.test(b.text))
            throw new HttpError(400, "Plain text only (no < or >)");
        const by = req.ctx.remote ? (req.ctx.remoteBy ?? "the system's owner") : req.ctx.displayName;
        const r = db().run("UPDATE problem_reports SET status = 'answered', read_at = COALESCE(read_at, ?), reply = ?, reply_at = ?, reply_by = ?, reply_seen_at = NULL WHERE id = ?", [nowIso(), b.text, nowIso(), by, id]);
        if (!r.changes)
            throw notFound("Report");
        // (1.74) for everyone too: the owner's notice on every screen (owner-notice.ts), as Control's Message staff
        let notice = null;
        if (b.notice) {
            const t = cleanNoticeText(b.text);
            if (t)
                notice = setOwnerNotice(t, b.hours ?? 24, req.ctx.remote ? "owner" : "admin");
        }
        audit(req, "support.reply", "problem_report", id, { notice: !!notice });
        return { ok: true, notice };
    });
}
