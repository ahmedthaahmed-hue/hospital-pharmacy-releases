import { now as clockNow, parseLocal, toLocalDate } from "../lib/time.js";
import { featureOn } from "./feature-gate.js";
import { settingNum } from "./settings.js";
/**
 * Creatinine clearance, Cockcroft–Gault, mL/min: ((140 − age) × weight) / (72 × serum creatinine mg/dL), × 0.85 for
 * women; serum creatinine in µmol/L ÷ 88.4. Adults (18–120 years) only: null outside that, or without a usable value.
 */
export function cockcroftGault(o) {
    const scr = o.scrUmol / 88.4;
    if (!(o.ageYears >= 18 && o.ageYears <= 120) || !(o.weightKg > 0) || !(scr > 0))
        return null;
    const v = ((140 - o.ageYears) * o.weightKg) / (72 * scr) * (o.female ? 0.85 : 1);
    return v > 0 ? Math.round(v * 10) / 10 : null;
}
/** Whole years of age on a day (null without a date of birth). */
export function ageOn(dob, day) {
    if (!dob || !/^\d{4}-\d{2}-\d{2}/.test(dob))
        return null;
    const d = parseLocal(dob.slice(0, 10));
    let a = day.getFullYear() - d.getFullYear();
    if (day.getMonth() < d.getMonth() || (day.getMonth() === d.getMonth() && day.getDate() < d.getDate()))
        a--;
    return a;
}
/** The patient's creatinine clearance from their latest creatinine, if recent enough (Settings → Patient safety). */
export function patientKidney(p, today = clockNow()) {
    const maxDays = settingNum("safety.creatinine_days") || 7;
    const ageYears = ageOn(p.dob, today);
    // (the weight and sex are not kept while "Patient sex, weight and height" is switched off)
    const measured = featureOn("measurements");
    const weightKg = measured ? p.weight_kg ?? null : null;
    const sex = measured ? p.sex ?? null : null;
    const scrUmol = p.creatinine_umol ?? null, scrAt = p.creatinine_at ?? null;
    const base = { crcl: null, scrUmol, scrAt, ageYears, weightKg, sex };
    const days = scrAt ? Math.floor((parseLocal(toLocalDate(today)).getTime() - parseLocal(scrAt.slice(0, 10)).getTime()) / 86_400_000) : null;
    const need = [];
    if (scrUmol == null || days == null)
        need.push("a serum creatinine");
    else if (days > maxDays)
        need.push(`a serum creatinine from the last ${maxDays} days (the latest is from ${scrAt.slice(0, 10)})`);
    if (ageYears == null)
        need.push("the date of birth");
    if (!weightKg)
        need.push("the weight");
    if (sex !== "M" && sex !== "F")
        need.push("the sex");
    if (need.length)
        return { ...base, missing: need.join(", ") };
    if (ageYears < 18)
        return { ...base, missing: "an adult patient (Cockcroft–Gault is for 18 years and over: check the kidney dose by hand)" };
    const crcl = cockcroftGault({ ageYears: ageYears, weightKg: weightKg, female: sex === "F", scrUmol: scrUmol });
    return { ...base, crcl, missing: crcl == null ? "values that give a clearance" : null };
}
/** The renal rules of these items, by item. */
export function renalRules(d, itemIds) {
    const out = new Map();
    if (!itemIds.length)
        return out;
    for (const r of d.all(`SELECT * FROM item_renal_rules WHERE item_id IN (${itemIds.map(() => "?").join(",")}) ORDER BY crcl_below, id`, itemIds)) {
        const l = out.get(r.item_id) ?? [];
        l.push(r);
        out.set(r.item_id, l);
    }
    return out;
}
/**
 * The rules that apply at this clearance: those of the narrowest band it falls in (the lowest "below" above it), so
 * "avoid below 15" is not also told as "at most 500 mg below 30" at a clearance of 10.
 */
export function applicableRules(rules, crcl) {
    const hit = rules.filter((r) => crcl < r.crcl_below);
    if (!hit.length)
        return [];
    const band = Math.min(...hit.map((r) => r.crcl_below));
    return hit.filter((r) => r.crcl_below === band);
}
