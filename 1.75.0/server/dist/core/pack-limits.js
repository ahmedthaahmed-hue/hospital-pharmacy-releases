// (1.75) The starter pack's limits by age and by kidney function (core/knowledge.ts sections "age" and "renal"), used by
// the safety checks once a pharmacist approved them (docs/SAFETY.md → Age rules, Kidney rules of the pack).
//
//   Age     ceftriaxone in a newborn, tetracyclines under 8, codeine and tramadol under 12, aspirin under 16… A rule is
//           about giving the medicine at all, or — with limits — about a dose above them. The narrowest age that holds
//           speaks. A date of birth that is not recorded is said, never passed in silence.
//   Kidney  bands of creatinine clearance per ingredient, so a combination gets each ingredient's rule (sitagliptin +
//           metformin: the sitagliptin limit and the metformin stop). An item with kidney rules of its own keeps to those.
//
// Creams, eye drops and other local forms are left out (localForm). Every rule carries its source.
import { now as clockNow, parseLocal, toLocalDate } from "../lib/time.js";
import { featureOn } from "./feature-gate.js";
import { ageWords, formKind, itemGroups, knowledge, localForm, onSide, splitInn } from "./knowledge.js";
import { ageOn } from "./renal.js";
import { convert, doseAmount, dosePer, dosesPerDay, fmt, iso, parseAmount, shownName } from "./safety.js";
/** Whole days and months since the date of birth (null without one, or with one in the future). */
export function agePartsOn(dob, today = clockNow()) {
    const years = ageOn(dob, today);
    if (years == null || years < 0)
        return null;
    const b = parseLocal(dob.slice(0, 10)), t = parseLocal(toLocalDate(today));
    let months = (t.getFullYear() - b.getFullYear()) * 12 + t.getMonth() - b.getMonth();
    if (t.getDate() < b.getDate())
        months--;
    return { days: Math.round((t.getTime() - b.getTime()) / 86_400_000), months, years };
}
const holds = (r, a) => r.belowDays != null ? a.days < r.belowDays : r.belowMonths != null ? a.months < r.belowMonths
    : r.belowYears != null ? a.years < r.belowYears : r.fromYears != null && a.years >= r.fromYears;
/** The upper age of a rule in days, to find the narrowest (an age to start from is its own kind). */
const span = (r) => r.belowDays ?? (r.belowMonths != null ? r.belowMonths * 30 : r.belowYears != null ? r.belowYears * 365 : Infinity);
const hasLimit = (l) => [l.maxSingle, l.maxDaily, l.maxSinglePerKg, l.maxDailyPerKg].some((x) => x != null);
/** The amounts of an order in a rule's unit: one dose, and a day's average (an order every 48 hours gives half a dose a day). */
function amounts(x, unit, inn, whole = false) {
    const { i, c, weight } = x;
    const n = i._inns?.length ?? 0;
    const per = (single) => ({ single, daily: c.orderType !== "once" && c.frequencyHours && c.frequencyHours > 24 && !c.infusion ? single * (24 / c.frequencyHours) : single * dosesPerDay(c) });
    if (n > 1 && !whole) {
        // one ingredient of a combination: its part of "50/1000", in the order of the ingredients
        const at = inn ? i._inns.indexOf(inn) : -1;
        for (const t of [c.dose, i.strength, i.name, i.selection_name]) {
            const parts = /(\d+(?:[.,]\d+)?)\s*(?:mg|مجم)?\s*(?:\/\s*\d+(?:[.,]\d+)?\s*(?:mg|مجم)?\s*)+/i.exec(t ?? "")?.[0].split("/").map((y) => parseAmount(y)?.value ?? NaN);
            if (at >= 0 && parts?.length === n && parts.every((y) => y > 0)) {
                const v = convert(parts[at], "mg", unit);
                return v == null ? null : per(v * (c.qtyPerDose && c.qtyPerDose > 0 ? c.qtyPerDose : 1));
            }
        }
        return null;
    }
    const single = doseAmount({ ...i, dose_unit: unit }, c, weight);
    return single == null ? null : per(single);
}
/** The first limit a dose is above, in words, or null. `room`: per kg, 10% is left for rounding to an ampoule. */
export function overPackLimits(l, a, kg, o = {}) {
    const room = 1.1, e = 1e-9;
    if (l.maxSingle != null && a.single > l.maxSingle + e)
        return { what: "per dose", value: a.single, max: l.maxSingle };
    if (kg && l.maxSinglePerKg != null && a.single > l.maxSinglePerKg * room * kg + e)
        return { what: "per dose", value: a.single, max: l.maxSinglePerKg * kg };
    if (o.once)
        return null; // a loading dose is not a day's dose
    if (l.maxDaily != null && a.daily > l.maxDaily + e)
        return { what: "per day", value: a.daily, max: l.maxDaily };
    if (kg && l.maxDailyPerKg != null && a.daily > l.maxDailyPerKg * room * kg + e)
        return { what: "per day", value: a.daily, max: l.maxDailyPerKg * kg };
    return null;
}
/** The pack's age rules for one medicine. */
export function ageAlerts(x) {
    const { p, i, c, idx, k, add } = x;
    if (i._local || !k.age.length)
        return;
    const name = shownName(i), inns = i._inns ?? [], groups = i._groups ?? new Set();
    const on = (r, it) => onSide(r, it._inns ?? [], it._groups ?? new Set()) && !it._local && (!r.parenteralOnly || formKind(it) !== "oral");
    const mine = k.age.filter((r) => !r.with && on(r, i));
    const pairs = k.age.filter((r) => r.with).flatMap((r) => x.beside.filter((o) => o.id !== i.id && ((on(r, i) && onSide(r.with, o._inns ?? [], o._groups ?? new Set()))
        || (on(r, o) && onSide(r.with, inns, groups)))).slice(0, 1).map((o) => ({ r, o })));
    if (!mine.length && !pairs.length)
        return;
    const age = agePartsOn(p.dob);
    const single = inns.length === 1;
    const words = (r) => [r.reason, r.action].filter(Boolean).join(" ");
    if (!age) {
        // the age is not known: say it (a warning for a patient marked a child), unless only a dose is limited and this one is within it
        const asks = [...pairs.map((y) => y.r), ...mine].filter((r) => {
            if (r.fromYears == null && !hasLimit(r))
                return true;
            if (!x.doses || !single)
                return false;
            const a = amounts(x, r.unit, null);
            return !!a && (!!overPackLimits(r, a, x.weight) || (r.fromYears == null && x.weight == null && (r.maxSinglePerKg != null || r.maxDailyPerKg != null)));
        });
        if (asks.length)
            add({ key: `age:unknown:${i.id}`, memo: `age:unknown:${i.id}`, kind: "age", level: p.is_child ? "warning" : "info", itemId: i.id, itemName: name,
                message: `Age: ${iso(name)} has a rule for ${[...new Set(asks.map(ageWords))].join(", ")}, and this patient's date of birth is not recorded — record it to check`,
                advice: p.is_child ? words(asks[0]) : null });
        return;
    }
    for (const { r, o } of pairs)
        if (holds(r, age))
            add({ key: `${r.key}:${[i.id, o.id].sort().join("+")}`, memo: `${r.key}:${r.level}:${[i.id, o.id].sort().join("+")}`, kind: "age", level: r.level, itemId: i.id, itemName: name,
                message: `Age: ${iso(name)} with ${iso(shownName(o))} is not for this patient, aged ${said(age)} (the rule is for: ${ageWords(r)})`, advice: words(r) });
    // the narrowest age that holds, and the rules for older patients
    const hit = mine.filter((r) => holds(r, age));
    const young = hit.filter((r) => r.fromYears == null).sort((a, b) => span(a) - span(b))[0];
    for (const r of [young, ...hit.filter((y) => y.fromYears != null)]) {
        if (!r)
            continue;
        if (!hasLimit(r)) {
            add({ key: `${r.key}:${i.id}`, memo: `${r.key}:${r.level}:${i.id}`, kind: "age", level: r.level, itemId: i.id, itemName: name,
                message: r.level === "critical" ? `Age: ${iso(name)} is not for this patient, aged ${said(age)} (the rule is for: ${ageWords(r)})`
                    : `Age: ${iso(name)} needs caution in this patient, aged ${said(age)} (the rule is for: ${ageWords(r)})`, advice: words(r) });
            continue;
        }
        if (!x.doses || !single || !featureOn("dose_limits"))
            continue;
        const a = amounts(x, r.unit, null);
        if (!a)
            continue;
        if ((r.maxSinglePerKg != null || r.maxDailyPerKg != null) && !x.weight)
            add({ key: `missing:weight:${i.id}`, kind: "missing", level: "info", itemId: i.id, itemName: name,
                message: `${iso(name)} has a per-kg dose limit, but the patient's weight is not recorded — record it to check the dose` });
        const over = overPackLimits(r, a, x.weight, { once: c.orderType === "once" });
        if (over)
            add({ key: `${r.key}:dose:${i.id}:${c.orderId ?? idx}`, kind: "age", level: r.level, itemId: i.id, itemName: name,
                message: over.what === "per day"
                    ? (x.weight ? `Dose for age: ${iso(name)} per day ${fmt(over.value)} ${r.unit} is above ${fmt(over.max)} ${r.unit}, the most for this patient, aged ${said(age)}, ${fmt(x.weight)} kg (the rule is for: ${ageWords(r)})` : `Dose for age: ${iso(name)} per day ${fmt(over.value)} ${r.unit} is above ${fmt(over.max)} ${r.unit}, the most for this patient, aged ${said(age)} (the rule is for: ${ageWords(r)})`)
                    : x.weight ? `Dose for age: ${iso(name)} per dose ${fmt(over.value)} ${r.unit} is above ${fmt(over.max)} ${r.unit}, the most for this patient, aged ${said(age)}, ${fmt(x.weight)} kg (the rule is for: ${ageWords(r)})` : `Dose for age: ${iso(name)} per dose ${fmt(over.value)} ${r.unit} is above ${fmt(over.max)} ${r.unit}, the most for this patient, aged ${said(age)} (the rule is for: ${ageWords(r)})`,
                advice: words(r) });
    }
}
/** An age as it is said: "10 days", "5 months", "6 years". */
const said = (a) => a.months < 2 ? `${a.days} days` : a.years < 2 ? `${a.months} months` : `${a.years} years`;
/** The pack's kidney rules for each ingredient of an item (none for a local form). */
export const packRenalOf = (k, i) => i._local ?? localForm(i) ? [] : (i._inns ?? []).map((n) => k.renal.get(n))
    .filter((r) => !!r && (!r.parenteralOnly || formKind(i) !== "oral"));
/** The band of a rule at this clearance: the narrowest it falls in. */
export const renalBand = (r, crcl) => r.bands.filter((b) => crcl < b.below).sort((a, b) => a.below - b.below)[0];
/** The pack's kidney rules for an item as the order form shows them (ids below zero), and which apply at this clearance. */
export function packRenalView(d, itemId, crcl) {
    const k = featureOn("knowledge_pack") ? knowledge(d) : null;
    const i = k ? d.get("SELECT id, name, selection_name, active_ingredient, class, form, unit, inn, drug_group FROM items WHERE id = ?", [itemId]) : undefined;
    if (!k || !i)
        return [];
    i._inns = splitInn(i.inn);
    i._groups = itemGroups(k.vocab, i.inn, i.drug_group);
    let n = 0;
    return packRenalOf(k, i).flatMap((r) => {
        const now = crcl == null ? undefined : renalBand(r, crcl);
        return [...r.bands].sort((a, b) => b.below - a.below).map((b) => ({ id: --n, crclBelow: b.below, action: b.do, maxSingleDose: b.maxSingle ?? null, maxDailyDose: b.maxDaily ?? null,
            maxDailyPerKg: b.maxDailyPerKg ?? null, unit: b.unit ?? null, note: b.note, noteAr: b.noteAr ?? null, ingredient: i._inns.length > 1 ? r.inn : null, now: b === now }));
    });
}
export function packRenalAlerts(x, kidney) {
    const { i, c, idx, add } = x;
    const rules = packRenalOf(x.k, i);
    if (!rules.length)
        return;
    const name = shownName(i);
    if (kidney.crcl == null) {
        add({ key: `missing:renal:${i.id}`, kind: "missing", level: "info", itemId: i.id, itemName: name,
            message: `${iso(name)} has kidney dose rules, but the patient's creatinine clearance cannot be worked out — record ${kidney.missing}` });
        return;
    }
    for (const r of rules) {
        const b = renalBand(r, kidney.crcl);
        if (!b)
            continue;
        // a combination's rule names the ingredient it is about
        const what = rules.length > 1 || (i._inns?.length ?? 0) > 1 ? `${iso(name)} (${r.inn})` : iso(name);
        const band = `creatinine clearance ${fmt(kidney.crcl)} mL/min, below ${fmt(b.below)}`;
        const memo = `renal:${b.do}:${r.key}:${b.below}:${i.id}:${kidney.scrUmol}@${kidney.scrAt}`;
        const advice = [b.note, "(Starter pack rule)"].join(" ");
        const base = { kind: "renal", itemId: i.id, itemName: name, advice };
        if (b.do === "avoid")
            add({ ...base, key: `renal:avoid:${r.key}:${i.id}`, memo, level: "critical", message: `Kidney function: avoid ${what} — ${band}` });
        else if (b.do === "review")
            add({ ...base, key: `renal:review:${r.key}:${i.id}`, memo, level: "warning", message: `Kidney function: check the dose and interval of ${what} — ${band}` });
        else if (x.doses) {
            const level = "warning";
            const a = amounts(x, b.unit, r.inn, r.wholeProduct);
            if (!a) {
                const perKg = dosePer(c.dose)?.startsWith("kg") && !x.weight;
                add({ ...base, key: `renal:unknown:${r.key}:${i.id}`, level, message: perKg ? `Kidney dose: ${what} has a dose limit at ${band}, but the dose could not be read without the patient's weight — check it by hand`
                        : `Kidney dose: ${what} has a dose limit at ${band}, but the dose could not be read — check it by hand` });
                continue;
            }
            const over = overPackLimits(b, a, kidney.weightKg, { once: c.orderType === "once" });
            if (over)
                add({ ...base, key: `renal:${over.what}:${r.key}:${i.id}:${c.orderId ?? idx}`, level,
                    message: `Kidney dose: ${what} ${over.what} ${fmt(over.value)} ${b.unit} is above the limit of ${fmt(over.max)} ${b.unit} at ${band}` });
        }
    }
}
