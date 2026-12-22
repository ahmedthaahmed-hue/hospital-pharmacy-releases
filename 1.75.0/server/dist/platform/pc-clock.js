// (1.75) A pharmacy PC's work is recorded here at the time that PC says it was done: that is how work done offline keeps
// its real time. So whoever can turn that PC's clock back can also make today's dose of a controlled medicine look like
// last week's. The time cannot be proven wrong from here, and refusing the work would lose a real dispense when the PC's
// battery is simply flat; but a PC sends its work in the order it was done, so work dated before the work that came just
// before it shows that the clock went back in between. It is kept as sent, written in the audit log at the real time, and
// shown on that PC's line in System health.
import { db } from "../db/index.js";
import { parseLocal, toLocalIso } from "../lib/time.js";
/** Less than this is the clock being put right, or the hour Egypt's clocks go back in autumn. */
export const CLOCK_BACK_MINUTES = 65;
/** How long System health keeps showing it. */
export const CLOCK_BACK_DAYS = 14;
/** Remembers when this work was done, and reports a clock that went back since the PC's work before it. */
export function notePcWork(nodeId, workAt, op) {
    const n = db().get("SELECT name, location_id, last_work_at FROM nodes WHERE id = ?", [nodeId]);
    if (!n)
        return;
    const back = n.last_work_at != null && parseLocal(n.last_work_at).getTime() - parseLocal(workAt).getTime() > CLOCK_BACK_MINUTES * 60_000;
    db().untracked(() => {
        db().run("UPDATE nodes SET last_work_at = ? WHERE id = ?", [workAt, nodeId]);
        if (!back)
            return;
        const seen = { at: toLocalIso(new Date()), from: n.last_work_at, to: workAt };
        db().run("UPDATE nodes SET clock_back = ? WHERE id = ?", [JSON.stringify(seen), nodeId]);
        const user = db().get("SELECT id FROM users WHERE id = ?", [op.userId])?.id ?? null;
        db().run("INSERT INTO audit_log(at, user_id, location_id, action, entity, entity_id, details) VALUES (?,?,?,?,?,?,?)", [seen.at, user, n.location_id, "network.clock_back", "node", String(nodeId), JSON.stringify({ name: n.name, from: seen.from, to: seen.to, work: `${op.method} ${op.url.split("?")[0]}` })]);
    });
}
/** The clock that went back on this PC in the last two weeks, or null. */
export function recentClockBack(json, now = new Date()) {
    if (!json)
        return null;
    try {
        const c = JSON.parse(json);
        return now.getTime() - parseLocal(c.at).getTime() < CLOCK_BACK_DAYS * 86400_000 ? c : null;
    }
    catch {
        return null;
    }
}
