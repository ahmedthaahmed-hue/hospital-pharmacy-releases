// (1.74) How much the installation is used, per calendar month, for the owner: billing (per use, per pharmacy, per PC)
// and showing a hospital the value at renewal. It goes in the hello the owner's Control gets (owner-remote.ts
// ownerHealth) and in the fleet report (fleet.ts), so it obeys their rule: counts only, never a patient, a name, an
// item or a person. The months are the server's local calendar months, the last 12 including the current one.
//
//   dispenses     dispensed lines (returns not counted): a dispense of 3 items is 3
//   walkins       walk-in tickets made
//   admitted      distinct ward (admitted) patients dispensed for in the month: a count, walk-ins not counted. Named so
//                 that no key here says "patient" (the fleet fence, fleet.test.ts)
//   departments   distinct departments those patients were in
//   pharmacies    distinct pharmacies that dispensed
//   pcs           pharmacy PCs active: the most seen in the month (kept from the month itself; null before 1.74 kept it)
//   users         distinct staff accounts that did something written in the audit log, or dispensed
import { db } from "../db/index.js";
import { nowIso } from "../lib/time.js";
const META = (k) => db().get("SELECT value FROM schema_meta WHERE key = ?", [k])?.value;
/** The last `n` calendar months up to `current` (YYYY-MM), oldest first. */
export function lastMonths(current, n = 12) {
    const [y, m] = current.split("-").map(Number);
    const out = [];
    for (let i = n - 1; i >= 0; i--) {
        const d = new Date(Date.UTC(y, m - 1 - i, 1));
        out.push(d.toISOString().slice(0, 7));
    }
    return out;
}
/** The most pharmacy PCs active in each month, as this server saw them (kept, since the PCs' history is not). */
function notePcs(month) {
    let kept = {};
    try {
        const v = JSON.parse(META("usage_pcs") ?? "{}");
        if (v && typeof v === "object")
            kept = v;
    }
    catch { /* start again */ }
    const now = db().get("SELECT COUNT(*) n FROM nodes WHERE status = 'active'")?.n ?? 0;
    if ((kept[month] ?? -1) < now) {
        kept[month] = now;
        // the last 24 months are enough
        const keep = Object.fromEntries(Object.entries(kept).sort(([a], [b]) => (a < b ? 1 : -1)).slice(0, 24));
        db().untracked(() => db().run("INSERT OR REPLACE INTO schema_meta(key, value) VALUES ('usage_pcs', ?)", [JSON.stringify(keep)]));
        return keep;
    }
    return kept;
}
let kept = null;
/** Worked out at most once an hour (a year of dispenses is a scan of its index). */
export function usage(now = Date.now()) {
    if (kept && now - kept.at < 3600_000)
        return kept.v;
    // the hello and the fleet report must go out whatever happens here: an error gives no figures, not no report
    let v;
    try {
        v = usageNow();
    }
    catch {
        v = { months: [], at: nowIso() };
    }
    kept = { at: now, v };
    return v;
}
/** (tests) */
export function resetUsage() { kept = null; }
export function usageNow(current = nowIso().slice(0, 7)) {
    const months = lastMonths(current);
    const from = `${months[0]}-01`;
    const by = (rows) => new Map(rows.map((r) => [r.m, r]));
    const d = by(db().all(`SELECT substr(at, 1, 7) m, COALESCE(SUM(type <> 'return'), 0) dispenses,
            COUNT(DISTINCT CASE WHEN type NOT IN ('walkin', 'return') AND walkin_ticket_id IS NULL THEN patient_id END) admitted,
            COUNT(DISTINCT CASE WHEN type <> 'return' THEN location_id END) pharmacies
       FROM dispenses WHERE at >= ? GROUP BY m`, [from]));
    const dept = by(db().all(`SELECT substr(d.at, 1, 7) m, COUNT(DISTINCT p.department_id) n FROM dispenses d JOIN patients p ON p.id = d.patient_id
      WHERE d.at >= ? AND d.type NOT IN ('walkin', 'return') AND d.walkin_ticket_id IS NULL GROUP BY m`, [from]));
    const walk = by(db().all("SELECT substr(created_at, 1, 7) m, COUNT(*) n FROM walkin_tickets WHERE created_at >= ? GROUP BY m", [from]));
    const users = by(db().all(`SELECT m, COUNT(DISTINCT u) n FROM (
       SELECT substr(at, 1, 7) m, user_id u FROM audit_log WHERE at >= ? AND user_id IS NOT NULL
       UNION SELECT substr(at, 1, 7) m, user_id u FROM dispenses WHERE at >= ? AND user_id IS NOT NULL) GROUP BY m`, [from, from]));
    const pcs = notePcs(current);
    return {
        at: nowIso(),
        months: months.map((m) => ({ month: m, dispenses: d.get(m)?.dispenses ?? 0, walkins: walk.get(m)?.n ?? 0, admitted: d.get(m)?.admitted ?? 0,
            departments: dept.get(m)?.n ?? 0, pharmacies: d.get(m)?.pharmacies ?? 0, pcs: typeof pcs[m] === "number" ? pcs[m] : null, users: users.get(m)?.n ?? 0 })),
    };
}
