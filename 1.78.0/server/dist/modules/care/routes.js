import { accessOf } from "../../auth/access.js";
import { featureOn, requireFeature } from "../../core/feature-gate.js";
import { settingBool } from "../../core/settings.js";
import { db } from "../../db/index.js";
import { HttpError, requirePerm } from "../../lib/http.js";
import { addDays, now as clockNow, nowIso, toLocalDate, toLocalIso } from "../../lib/time.js";
import { isInternal } from "../../platform/hub.js";
import { overCapNodes, pharmacyPcLimit } from "../../platform/licence.js";
import { nodeConfig } from "../../platform/node-config.js";
import { recentClockBack } from "../../platform/pc-clock.js";
import { standbyStatus } from "../../platform/standby.js";
import { copyDir, dirExists, recentChecks } from "../admin/backup-check.js";
import { backupNow } from "../admin/backup-now.js";
import { intervalMs, keepDays, listBackups } from "../admin/backup.js";
import { careDays, DAYS_KEPT, noteCareDay } from "./days.js";
import { CARE, recentErrors } from "./errors.js";
/** The kind of work a pharmacy PC's refused request was, from its address's first words; never the address itself. */
const WORK = [
    [/^\/api\/(dispense|stock\/owed)(\/|$)/, "Dispensing"], [/^\/api\/runs(\/|$)/, "Daily run"], [/^\/api\/walkin(\/|$)/, "Walk-in prescription"],
    [/^\/api\/(orders|rx-templates|order-templates|operations|stewardship|medrec)(\/|$)/, "Orders and templates"], [/^\/api\/patients(\/|$)/, "Patient's record"],
    [/^\/api\/(stock|barcodes|items)(\/|$)/, "Stock and items"], [/^\/api\/(transfers|purchasing)(\/|$)/, "Transfers and purchasing"],
    [/^\/api\/(records|quality|gahar|clinical|safety)(\/|$)/, "Records and safety"], [/^\/api\/(chat|support)(\/|$)/, "Messages"],
];
export const workKind = (url) => WORK.find(([re]) => re.test(url))?.[1] ?? "Other work";
/** Why the main server refused it, from its answer's number alone: the sentence it gave can name a patient or a dose. */
export const refusedWhy = (status) => {
    if (status == null)
        return "No answer was recorded";
    if (status === 401 || status === 403)
        return "The user is not allowed to do it";
    if (status === 404)
        return "What it was about is not there any more";
    if (status === 409)
        return "Something had changed on the main server meanwhile";
    if (status >= 400 && status < 500)
        return "The main server did not accept what was entered";
    return "The main server had an error of its own";
};
/** Failed work listed for each PC: enough to see what kind it is (all of it is in Admin → Network at the hospital). */
const FAILED_SHOWN = 20;
/** Backups listed: two days of hourly ones and a month of daily ones. */
const BACKUPS_SHOWN = 80;
export const UNUSED_DAYS = 90;
/** A backup running from here now (since when), and how the last one from here ended while nobody waited for it. */
let running = null;
let last = null;
/** How long "Back up now" waits before it answers that it goes on by itself (the owner's relay gives up at about 30 s). */
const WAIT_MS = 15_000;
function mainOnly(req) {
    if (nodeConfig().role === "pharmacy" || isInternal(req))
        throw new HttpError(409, "This is on the main server", { code: "main_server_only" });
}
export default async function care(app) {
    app.get("/pcs", async (req) => {
        requirePerm(req, "admin.audit");
        mainOnly(req);
        const since = toLocalIso(new Date(Date.now() - 15 * 60_000)), over = new Set(overCapNodes().map((o) => o.id));
        const failed = db().all("SELECT node_id, at, url, status FROM sync_issues WHERE resolved_at IS NULL ORDER BY at DESC, id DESC");
        const st = standbyStatus();
        return {
            max: pharmacyPcLimit(),
            pcs: db().all(`SELECT n.id, n.name, l.name AS pharmacy, n.status, n.version, n.last_seen_at AS "lastSeen", n.offline_since AS "offlineSince",
          n.pending_ops AS waiting, n.failed_ops AS failed, n.clock_back AS cb
        FROM nodes n LEFT JOIN locations l ON l.id = n.location_id ORDER BY n.status <> 'active', l.name, n.name, n.id`).map(({ cb, ...n }) => {
                const mine = failed.filter((f) => f.node_id === n.id), back = recentClockBack(cb);
                return { ...n, active: n.status === "active", online: !!n.lastSeen && n.lastSeen >= since, overCap: over.has(n.id),
                    clockWentBack: back ? { from: back.from, to: back.to } : null, unresolved: mine.length,
                    problems: mine.slice(0, FAILED_SHOWN).map((f) => ({ at: f.at, work: workKind(f.url), why: refusedWhy(f.status) })) };
            }),
            // (which PC and how old its copy is; not its machine code, its address or an error's own words)
            standby: { on: st.feature, name: st.chosen?.name ?? null, pharmacy: st.chosen?.pharmacy ?? null, asOf: st.asOf, stale: st.stale, failed: !!st.error },
        };
    });
    app.get("/backups", async (req) => {
        requirePerm(req, "admin.audit");
        mainOnly(req);
        const files = listBackups(), dir = copyDir();
        const auto = db().get("SELECT at, details FROM audit_log WHERE action IN ('backup.auto', 'admin.backup.create') ORDER BY id DESC LIMIT 1");
        let ran = null;
        if (auto) {
            let d = {};
            try {
                d = JSON.parse(auto.details ?? "{}") ?? {};
            }
            catch { /* an unreadable line: taken as made */ }
            ran = { at: auto.at, ok: d.ok !== false, space: typeof d.error === "string" && d.error.startsWith("Not enough free disk space") };
        }
        return {
            inMemory: db().file === ":memory:", everyHours: intervalMs() / 3_600_000, keepDays: keepDays(),
            count: files.length, bytes: files.reduce((n, f) => n + f.size, 0),
            files: files.slice(0, BACKUPS_SHOWN).map((f) => ({ at: f.at, size: f.size, demo: !!f.demo })),
            lastRun: ran, checksOn: featureOn("backup_checks"),
            checks: recentChecks(20).map((c) => ({ at: c.at, kind: c.kind, opened: c.ok || c.integrity === "ok", copied: c.copyOk })),
            copy: { set: !!dir, reachable: dir ? await dirExists(dir) : null },
            running, last,
        };
    });
    app.post("/backups", async (req) => {
        requirePerm(req, "admin.backups");
        mainOnly(req);
        if (running)
            throw new HttpError(409, "A backup is being made now: wait for it to finish");
        running = nowIso();
        const work = backupNow(req).then((r) => { last = { at: nowIso(), ok: r.check?.ok !== false }; return r; }, (e) => { last = { at: nowIso(), ok: false }; throw e; })
            .finally(() => { running = null; });
        work.catch(() => undefined); // (it may end after the answer below; it is in the audit log either way)
        let timer;
        const r = await Promise.race([work, new Promise((done) => { timer = setTimeout(() => done(null), WAIT_MS); })]).finally(() => clearTimeout(timer));
        return r ? { done: true, size: r.size, checked: r.check ? r.check.ok || r.check.integrity === "ok" : null, copied: r.check?.copyOk ?? null } : { done: false };
    });
    app.get("/signins", async (req) => {
        requirePerm(req, "admin.users");
        mainOnly(req);
        const before = toLocalDate(addDays(clockNow(), -UNUSED_DAYS));
        const users = db().all(`SELECT u.id, u.username, u.display_name AS name, u.role, u.role_id, COALESCE(r.name, u.role) AS "roleName", u.last_login_at AS "lastLogin", u.created_at AS created, u.totp_enabled AS totp
      FROM users u LEFT JOIN roles r ON r.id = u.role_id WHERE u.active = 1 ORDER BY u.display_name COLLATE NOCASE`);
        const row = (u) => ({ id: u.id, username: u.username, name: u.name, role: u.roleName, lastLogin: u.lastLogin });
        const admin = (u) => { const a = accessOf(u); return a.owner || [...a.perms].some((p) => p.startsWith("admin.")); };
        return {
            accounts: users.length,
            unusedDays: UNUSED_DAYS, unused: users.filter((u) => (u.lastLogin ?? u.created) < before).map(row),
            twoStepOn: featureOn("two_step"), twoStepRequired: featureOn("two_step") && settingBool("auth.totp_admins"),
            withoutTwoStep: users.filter((u) => !u.totp && admin(u)).map(row),
            // (counted while the health history is on)
            failedKept: featureOn(CARE), failed: careDays().slice(-30).map((d) => ({ day: d.day, count: d.failedSignins })),
        };
    });
    app.get("/days", async (req) => {
        requirePerm(req, "admin.audit");
        requireFeature(CARE);
        mainOnly(req);
        // today's line as it is now, and the first one at once after switching this on
        if (!careDays().some((d) => d.verdict && d.at > toLocalIso(new Date(Date.now() - 10 * 60_000))))
            await noteCareDay();
        return { kept: DAYS_KEPT, today: toLocalDate(clockNow()), days: careDays() };
    });
    app.get("/errors", async (req) => {
        requirePerm(req, "admin.audit");
        requireFeature(CARE);
        mainOnly(req);
        return { errors: recentErrors() };
    });
}
