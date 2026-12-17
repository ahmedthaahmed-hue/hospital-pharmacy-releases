// (1.74) How many problem reports wait (modules/support/routes.ts), for the hello the owner's Control gets
// (owner-remote.ts ownerHealth): counts and the newest one's time, nothing of what they say.
import { db } from "../../db/index.js";
/** (the hello: owner-remote.ts ownerHealth) how many reports wait, and the newest one's time: counts and times only */
export function reportCounts() {
    try {
        const r = db().get(`SELECT COALESCE(SUM(status = 'new'), 0) n, COALESCE(SUM(status <> 'answered'), 0) o, COUNT(*) t, MAX(at) last FROM problem_reports`);
        return { new: r?.n ?? 0, open: r?.o ?? 0, total: r?.t ?? 0, last: r?.last ?? null };
    }
    catch {
        return { new: 0, open: 0, total: 0, last: null };
    }
}
