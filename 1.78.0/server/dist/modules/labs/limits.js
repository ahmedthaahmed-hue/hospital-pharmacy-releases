// What a result says against the hospital's own limits (Clinical → Lab results → Tests and limits).
import { CREATININE_PER_MGDL } from "../../core/creatinine.js";
export function flagOf(r, t) {
    if (t.low == null && t.high == null && t.crit_low == null && t.crit_high == null)
        return "none";
    // the creatinine may be typed in either unit: compared in the one its limits are in
    let v = r.value;
    if (r.unit !== t.unit) {
        if (t.code !== "creatinine" || r.umol == null)
            return "unit";
        v = t.unit === "mg/dL" ? r.umol / CREATININE_PER_MGDL : r.umol;
        v = Math.round(v * 1000) / 1000;
    }
    const at = (x) => (t.crit_low != null && x <= t.crit_low ? "crit_low" : t.crit_high != null && x >= t.crit_high ? "crit_high"
        : t.low != null && x < t.low ? "low" : t.high != null && x > t.high ? "high" : "normal");
    if (!r.qualifier)
        return at(v);
    // "<v" is any value from 0 to just under v, ">v" any above it: looked at everywhere in that range, at its ends and on both
    // sides of each limit inside it
    const under = r.qualifier === "<", tiny = Math.max(Math.abs(v), 1) * 1e-9;
    const inside = [t.low, t.high, t.crit_low, t.crit_high].filter((x) => x != null && (under ? x < v : x > v)).flatMap((x) => [x - tiny, x, x + tiny]);
    const said = new Set([...inside, ...(under ? [0, v - tiny] : [v + tiny, Number.MAX_VALUE])].filter((x) => (under ? x >= 0 && x < v : x > v)).map(at));
    if (said.size === 1)
        return [...said][0];
    if ([...said].every((f) => f === "low" || f === "crit_low"))
        return "low";
    if ([...said].every((f) => f === "high" || f === "crit_high"))
        return "high";
    return "unsure";
}
