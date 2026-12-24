// The health history (release 1.78, feature "care_record"): one line a day, kept for 90 days, about how the main server
// does. Written every hour (the day's last writing stands), so a day the server was off has no line. Counts only: the
// verdict and the sizes are what the owner's Control already gets now (platform/owner-remote.ts), here day by day.
import { db } from "../../db/index.js";
import { featureOn } from "../../core/feature-gate.js";
import { addDays, nowIso, now as clockNow, toLocalDate } from "../../lib/time.js";
import { nodeConfig } from "../../platform/node-config.js";
import { listBackups } from "../admin/backup.js";
import { healthCounts } from "../../platform/owner-remote.js";
import { CARE } from "./errors.js";
export const DAYS_KEPT = 90;
const on = () => nodeConfig().role !== "pharmacy" && featureOn(CARE);
/** Dispensed lines of a day (returns not counted), as the owner's usage figures count them (platform/usage.ts). */
const dispensesOf = (day) => db().get("SELECT COUNT(*) n FROM dispenses WHERE at >= ? AND at < date(?, '+1 day') AND type <> 'return'", [`${day}T00:00:00`, day]).n;
/**
 * Whether the hospital had a good backup from that day: one that was opened and checked (whether its second copy was
 * made is System health's own line), or, with the checks turned off, one that is there. Null while the day has none yet.
 */
function backupOf(day, today) {
    const checks = db().all("SELECT ok, integrity FROM backup_checks WHERE kind <> 'restore_test' AND substr(at, 1, 10) = ?", [day]);
    if (checks.some((c) => c.ok || c.integrity === "ok"))
        return 1;
    if (checks.length)
        return 0;
    if (db().file !== ":memory:" && !featureOn("backup_checks") && listBackups().some((b) => b.at.startsWith(day)))
        return 1;
    return day === today ? null : 0;
}
/** Writes today's line, and yesterday's last figures (work done after its last writing); lets go of lines over 90 days. */
export async function noteCareDay() {
    if (!on())
        return;
    const h = await healthCounts().catch(() => null);
    const today = toLocalDate(clockNow()), before = toLocalDate(addDays(clockNow(), -1));
    db().untracked(() => db().tx(() => {
        db().run(`INSERT INTO care_days(day, at, verdict, db_bytes, free_bytes, dispenses, backup_ok) VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(day) DO UPDATE SET at = excluded.at, verdict = COALESCE(excluded.verdict, verdict), db_bytes = COALESCE(excluded.db_bytes, db_bytes),
        free_bytes = COALESCE(excluded.free_bytes, free_bytes), dispenses = excluded.dispenses, backup_ok = excluded.backup_ok`, [today, nowIso(), h?.overall ?? null, h?.dbBytes ?? null, h?.diskFree ?? null, dispensesOf(today), backupOf(today, today)]);
        db().run("UPDATE care_days SET dispenses = ?, backup_ok = ? WHERE day = ?", [dispensesOf(before), backupOf(before, today), before]);
        db().run("DELETE FROM care_days WHERE day < ?", [toLocalDate(addDays(clockNow(), -(DAYS_KEPT - 1)))]);
    }));
}
/** A wrong password, code, PIN or badge at sign-in: counted, never who or from where. Never throws. */
export function noteFailedSignin() {
    try {
        if (!on())
            return;
        db().untracked(() => db().run("INSERT INTO care_days(day, at, failed_signins) VALUES (?, ?, 1) ON CONFLICT(day) DO UPDATE SET failed_signins = failed_signins + 1", [toLocalDate(clockNow()), nowIso()]));
    }
    catch { /* the sign-in's own answer matters more */ }
}
export const careDays = () => db().all(`SELECT day, at, verdict, db_bytes AS "dbBytes", free_bytes AS "freeBytes", dispenses, backup_ok AS "backupOk", failed_signins AS "failedSignins" FROM care_days ORDER BY day`)
    .map((d) => ({ ...d, backupOk: d.backupOk == null ? null : !!d.backupOk }));
let timer = null;
export function startCareDays() {
    if (timer)
        return;
    const write = () => void noteCareDay().catch((e) => console.error(`[care] the day's line was not written: ${String(e?.message ?? e)}`));
    setTimeout(write, 2 * 60_000).unref(); // once started up (its first health look is not the moment of starting)
    timer = setInterval(write, 60 * 60_000);
    timer.unref();
}
