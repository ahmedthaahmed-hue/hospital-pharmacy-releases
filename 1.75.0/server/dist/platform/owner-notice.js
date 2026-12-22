// (1.71) A message from the system's owner to the staff of one installation (docs/OWNER.md → A message to the staff):
// "Maintenance tonight at 22:00, save your work". The owner writes it from Control (through the owner's remote access,
// PUT /api/admin/owner-notice) or a hospital admin does; every screen of the installation shows it as a banner until its
// end time. The main server keeps it (schema_meta.owner_notice) and says it in /api/local/info; a pharmacy PC hears it in
// the main server's answer to its heartbeat (hub.ts) and says it the same way (pharmacy-agent.ts). Plain text only.
import { db } from "../db/index.js";
import { nowIso, toLocalIso } from "../lib/time.js";
/** The longest notice, and how long one may last (a week). */
export const NOTICE_MAX = 300;
export const NOTICE_MAX_HOURS = 168;
const META = (k) => db().get("SELECT value FROM schema_meta WHERE key = ?", [k])?.value;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?/;
/** The text as it is kept: control characters dropped, spaces folded, cut to the limit. Null when nothing is left. */
export function cleanNoticeText(v) {
    if (typeof v !== "string")
        return null;
    const t = v.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
    return t ? t.slice(0, NOTICE_MAX) : null;
}
/** A notice as read from anywhere (the kept one, a heartbeat's answer): checked, or null. */
export function noticeOf(v) {
    if (!v || typeof v !== "object")
        return null;
    const o = v;
    const text = cleanNoticeText(o.text);
    if (!text || typeof o.at !== "string" || typeof o.until !== "string" || !ISO.test(o.at) || !ISO.test(o.until))
        return null;
    return { text, at: o.at.slice(0, 19), until: o.until.slice(0, 19), by: o.by === "admin" ? "admin" : "owner" };
}
/** The notice on now (null when there is none, or its end time has passed). */
export function ownerNotice(now = nowIso()) {
    let n = null;
    try {
        n = noticeOf(JSON.parse(META("owner_notice") ?? "null"));
    }
    catch {
        return null;
    }
    return n && n.until > now.slice(0, 19) ? n : null;
}
/** Kept here (the main server); the pharmacy PCs hear it at their next heartbeat. */
export function setOwnerNotice(text, hours, by, now = Date.now()) {
    const n = { text, at: toLocalIso(new Date(now)), until: toLocalIso(new Date(now + hours * 3600_000)), by };
    db().untracked(() => db().run("INSERT OR REPLACE INTO schema_meta(key, value) VALUES ('owner_notice', ?)", [JSON.stringify(n)]));
    return n;
}
export function clearOwnerNotice() {
    db().untracked(() => db().run("DELETE FROM schema_meta WHERE key = 'owner_notice'"));
}
