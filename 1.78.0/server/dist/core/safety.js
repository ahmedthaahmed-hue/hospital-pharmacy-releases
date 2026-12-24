// Patient safety checks (release 1.4): before an order is saved, a template or operation kit is loaded onto a patient,
// or a walk-in ticket is dispensed, the medicines are checked against
//   * the patient's allergies (an active ingredient, an item class, or any other text found in the item's names),
//   * the hospital's interaction rules (ingredient or class pairs, made by its pharmacists in the Safety screen),
//   * the patient's other running orders (duplicate therapy: the same item or the same active ingredient),
//   * the item's dose limits (per dose and per day; per kg of body weight when the patient's weight is known),
//   * the item's high-alert flag,
//   * the item's kidney (renal) rules against the patient's creatinine clearance (core/renal.ts, release 1.67),
//   * (1.75) the approved starter pack's limits by age and by kidney function, for each ingredient of a combination.
// No clinical content ships with the system: every rule, limit and flag is entered by the hospital's own pharmacists.
//
// Each alert has a level: info (shown, nothing to confirm), warning (the pharmacist confirms), critical (the pharmacist
// confirms and gives a reason). The request is refused with 409 { code: "safety_alerts", alerts } until it comes back
// with `safety.ack` naming every alert that needs confirming (and a reason for the critical ones); then it goes ahead
// and every confirmed alert is written to the safety alert log. With the high-alert double check on (setting), a
// high-alert medicine also needs a second pharmacist's username and password.
//
// Alert memory (release 1.67): an allergy, interaction, duplicate or kidney "avoid / review" alert the pharmacist already
// went ahead despite, for the same patient and the same medicine(s), in this stay, does not stop them again when the
// order is changed or ordered again: it comes back as a note saying who confirmed it and when (and is logged as gone ahead
// on that confirmation). Dose alerts, high-alert and its second pharmacist ask every time: the amount is what changes.
import { featureOn } from "./feature-gate.js";
import { z } from "zod";
import { HttpError } from "../lib/http.js";
import { nowIso, now as clockNow } from "../lib/time.js";
import { accessOf } from "../auth/access.js";
import { checkUserPassword } from "../auth/passwords.js";
import { throttledCheck } from "../lib/rate-limit.js";
import { anchorOf, endOf, isSingleDose, medicalDay } from "./schedule.js";
import { settingBool, settingStr } from "./settings.js";
import { applicableRules, patientKidney, renalRules } from "./renal.js";
import { can } from "../lib/http.js";
import { arabicIn, doseLimitOf, formKind, inSentence, itemGroups, knowledge, localForm, onSide, resolveName, routeKind, splitInn } from "./knowledge.js";
import { ageAlerts, packRenalAlerts } from "./pack-limits.js";
const ITEM_SAFETY_COLS = `id, name, selection_name, active_ingredient, class, strength, strength_unit, high_alert, tall_man_name, lasa_group,
  dose_unit, max_single_dose, max_daily_dose, max_single_per_kg, max_daily_per_kg, inn, drug_group, form, unit, pregnancy_risk`;
/**
 * Text for comparing names: NFKC, lower case, and the Arabic spellings that vary folded together (أ إ آ ٱ → ا, ة → ه,
 * ى → ي, no tashkeel or tatweel), so "إيبوبروفين" and "أيبوبروفين" are one ingredient.
 */
export const norm = (s) => (s ?? "").normalize("NFKC").toLowerCase()
    .replace(/[\u064B-\u065F\u0670\u0640]/g, "").replace(/[أإآٱ]/g, "ا").replace(/ة/g, "ه").replace(/ى/g, "ي")
    .replace(/\s+/g, " ").trim();
/**
 * (1.74) Text for matching names: norm() with a doubled letter written once, so the catalogue's two spellings of one
 * ingredient match ("أموكسيسيللين" / "أموكسيسيلين", "amoxicillin" / "amoxicilin"): an allergy to one missed the other.
 * Only for comparing; keys and messages keep norm().
 */
const fold = (s) => norm(s).replace(/(.)\1+/gu, "$1");
/** The active ingredients of an item: "Amoxicillin + Clavulanic acid" → ["amoxicillin", "clavulanic acid"]. */
export function ingredients(ai) {
    return norm(ai).split(/\s*(?:\+|,|\/|&|\band\b|،|\sو\s)\s*/).map((s) => s.trim()).filter((s) => s.length > 1);
}
/** A name inside an English message, isolated so an Arabic name does not reorder the sentence around it. */
export const iso = (t) => `\u2068${t ?? ""}\u2069`;
export const shownName = (i) => i.tall_man_name || i.selection_name || i.name;
/** Two ingredients are the same: equal, or one contains the other ("penicillin" in "benzylpenicillin"; long names only). */
const sameIngredient = (x, y) => {
    const a = fold(x), b = fold(y);
    return a === b || (Math.min(a.length, b.length) >= 5 && (a.includes(b) || b.includes(a)));
};
const inNames = (i, v) => v.length >= 4 && [i.name, i.selection_name].some((t) => fold(t).includes(v));
/** The group a rule or allergy names: its key, or one of its names ("NSAIDs", "بنسلين"). */
const groupOf = (k, value) => (k?.vocab.groups.has(value) ? value : k ? resolveName(k.vocab, value, true)?.group ?? null : value);
/** Does item `i` match an allergy or a rule side (kind, value)? `k`: the approved knowledge (groups, INNs). */
export function matches(i, kind, value, k) {
    const v = fold(value);
    if (!v)
        return false;
    // (1.74) a drug group (Safety → Drug groups; the starter pack's rules are written in them)
    if (kind === "group") {
        const g = groupOf(k, value);
        return !!g && !!i._groups?.has(g);
    }
    // (1.74) the item's confirmed ingredient: an English INN ("warfarin"), or a spelling the vocabulary knows
    if (i._inns?.length && kind !== "class") {
        const inn = k ? resolveName(k.vocab, value)?.inn : undefined;
        if (i._inns.some((x) => fold(x) === v || x === inn))
            return true;
    }
    if (kind === "class")
        return fold(i.class) === v || (v.length >= 4 && fold(i.class).includes(v));
    const ais = ingredients(i.active_ingredient).map(fold);
    // an item with no ingredient recorded: its names are all there is to go by
    if (!ais.length)
        return kind !== "class" && inNames(i, v);
    // a combination written as the value ("A + B") matches an item that contains every part of it
    const parts = ingredients(value);
    if (kind === "ingredient" && parts.length > 1)
        return parts.every((x) => ais.some((a) => sameIngredient(a, x)));
    if (ais.some((a) => a === v || (v.length >= 5 && a.includes(v))))
        return true;
    if (kind === "other")
        return [i.name, i.selection_name, i.active_ingredient, i.class].some((t) => v.length >= 3 && fold(t).includes(v));
    return false;
}
// ---- dose amounts
const UNIT = {
    // (keys as norm() leaves them: NFKC turns the micro sign µ into the Greek μ)
    mcg: { family: "mass", f: 0.001 }, "μg": { family: "mass", f: 0.001 }, "µg": { family: "mass", f: 0.001 }, ug: { family: "mass", f: 0.001 },
    microgram: { family: "mass", f: 0.001 }, "ميكجم": { family: "mass", f: 0.001 }, "مكجم": { family: "mass", f: 0.001 },
    "ميكروجرام": { family: "mass", f: 0.001 }, "ميكروجم": { family: "mass", f: 0.001 },
    mg: { family: "mass", f: 1 }, milligram: { family: "mass", f: 1 }, "مجم": { family: "mass", f: 1 }, "ملجم": { family: "mass", f: 1 },
    "ملغ": { family: "mass", f: 1 }, "ملغم": { family: "mass", f: 1 }, "مليجرام": { family: "mass", f: 1 },
    g: { family: "mass", f: 1000 }, gm: { family: "mass", f: 1000 }, gram: { family: "mass", f: 1000 }, "جم": { family: "mass", f: 1000 }, "جرام": { family: "mass", f: 1000 },
    ml: { family: "volume", f: 1 }, cc: { family: "volume", f: 1 }, "مل": { family: "volume", f: 1 }, "ملل": { family: "volume", f: 1 }, l: { family: "volume", f: 1000 },
    // (1.73) "5سم": a cc, as doses are written here (it was not a unit, so the strength × quantity was read instead)
    "سم": { family: "volume", f: 1 },
    iu: { family: "unit", f: 1 }, unit: { family: "unit", f: 1 }, units: { family: "unit", f: 1 }, u: { family: "unit", f: 1 },
    // (1.74) as norm() leaves them (ة → ه): the key "وحدة" was never found, so "10 وحدة" of insulin was no dose; and the plural
    "وحده": { family: "unit", f: 1 }, "وحدات": { family: "unit", f: 1 },
    mmol: { family: "mmol", f: 1 }, meq: { family: "meq", f: 1 },
};
// (1.73) and the plural ("2 grams", "500 milligrams", "250 mcgs"): not a unit, so "2 grams" of a 1 g vial read as 1 g
const unitOf = (u) => UNIT[norm(u).replace(/s$/, "") === "unit" ? "unit" : norm(u)] ?? UNIT[norm(u).replace(/\.$/, "")]
    ?? UNIT[norm(u).replace(/\.$/, "").replace(/s$/, "")];
/**
 * Numbers as written in the catalogue and in doses, made plain: Arabic-Indic digits and separators; "1,000" and
 * "25,000" (a comma before exactly three digits) are thousands; any other comma is a decimal sign ("0,5"); a leading
 * decimal sign (",25" / ".5" in the old catalogue) is a fraction.
 */
const digits = (s) => s
    .replace(/[٠-٩]/g, (c) => String(c.charCodeAt(0) - 0x660)).replace(/[۰-۹]/g, (c) => String(c.charCodeAt(0) - 0x6f0))
    .replace(/٬/g, ",").replace(/٫/g, ".")
    .replace(/(\d),(?=\d{3}(?!\d))/g, "$1")
    .replace(/(\d),(\d)/g, "$1.$2")
    .replace(/(^|[^\d])[.,](\d)/g, (_m, a, b) => `${a}0.${b}`);
/**
 * (1.74) A dose as it is written, made readable: fractions ("½ g", "1½ g", "1 1/2 g", "1/2 tab", "نص قرص") and thousands
 * written with a space ("1 000 mg"). They were read as their first whole number ("1½ g" as 1, "1 000 mg" as 1), or not at
 * all, and the strength × the quantity was checked instead: 1.5 g every 4 hours passed a 4 g a day limit. Only for doses: a
 * strength "10/10" or "250/300" is a combination, not a fraction.
 */
const FRACTION = { "½": 0.5, "¼": 0.25, "¾": 0.75, "⅓": 1 / 3, "⅔": 2 / 3, "⅛": 0.125 };
export function doseText(text) {
    const frac = (n) => String(Math.round(n * 1000) / 1000);
    return digits(text)
        .replace(/(\d+)?\s*([½¼¾⅓⅔⅛])/g, (_m, w, f) => frac(Number(w ?? 0) + FRACTION[f]))
        // a simple fraction below 1 with a small denominator ("1/2", "3/4"), alone or after a whole number ("1 1/2")
        .replace(/(^|[^\d./])(?:(\d+)\s+)?([1-7])\s*[/⁄]\s*([2-8])(?![\d.])/g, (m, pre, w, a, b) => Number(a) < Number(b) ? `${pre}${frac(Number(w ?? 0) + Number(a) / Number(b))}` : m)
        // "نص" / "نصف" (a half), "ربع" (a quarter) as a word
        .replace(/(^|\s)(?:نصف|نص)(?=\s|$)/g, "$10.5").replace(/(^|\s)ربع(?=\s|$)/g, "$10.25")
        .replace(/(^|[^\d.])(\d{1,3}(?: \d{3})+)(?![\d.])/g, (_m, pre, n) => `${pre}${n.replace(/ /g, "")}`);
}
/** "500 mg" / "1 g" / "0.5" → { value, unit } (unit may be null). Ranges ("1-2 tabs") take the higher number. */
export function parseAmount(text) {
    if (!text)
        return null;
    const m = /(\d+(?:\.\d+)?)(?:\s*-\s*(\d+(?:\.\d+)?))?\s*([a-zµμ\u0600-\u06ff]+)?/i.exec(digits(text));
    if (!m)
        return null;
    const value = Math.max(Number(m[1]), m[2] ? Number(m[2]) : 0);
    return Number.isFinite(value) ? { value, unit: m[3] ?? null } : null;
}
/** An amount converted to `target` (mg ↔ g ↔ mcg, mL ↔ L); null when the units do not convert. */
export function convert(value, from, target) {
    const t = unitOf(target);
    if (!t)
        return null;
    if (!from)
        return null;
    const f = unitOf(from);
    if (!f || f.family !== t.family)
        return null;
    return (value * f.f) / t.f;
}
/**
 * The amount of one dose in the item's dose unit: the order's dose when it says one ("500 mg", "1 g"), or the quantity
 * per dose times the item's strength when that is in a unit that converts ("2" tablets of "500" "mg"). Null when it
 * cannot be told.
 */
export function doseAmount(i, c, weightKg) {
    if (!i.dose_unit)
        return null;
    const d = c.dose ? parseAmount(doseText(c.dose)) : null;
    // (1.75) insulin: a dose without its unit ("10") is units, and never the strength (100 units/mL) times a quantity
    if (i._groups?.has("insulins") && !d?.unit)
        return d && unitOf(i.dose_unit)?.family === "unit" ? d.value : null;
    // (1.73) a dose by weight or body surface ("15 mg/kg", "100 mg/kg/day", "375 mg/m²") is not the amount of a dose: it
    // was read as 15 mg, so 50 mg/kg passed every limit. Per kg it is the amount × the patient's weight (a day's amount
    // shared over the day's doses); without the weight, or per m², it cannot be read.
    const per = d ? dosePer(c.dose) : null;
    if (per === "m2" || per === "rate")
        return null;
    if (per) {
        if (!(weightKg != null && weightKg > 0))
            return null;
        const v = d.unit ? convert(d.value, d.unit, i.dose_unit) : d.value;
        return v == null ? null : (v * weightKg) / (per === "kg/day" ? dosesPerDay(c) : 1);
    }
    if (d && d.unit) {
        const v = convert(d.value, d.unit, i.dose_unit);
        if (v != null)
            return v;
        // a liquid measured by volume ("20 ml") of a solution "250 mg / 5 ml": volume × concentration, or unknown
        const ml = convert(d.value, d.unit, "ml");
        if (ml != null) {
            const per = concentration(i);
            if (!per)
                return null;
            const mass = convert(per.value, per.unit, i.dose_unit);
            return mass == null ? null : (ml * mass) / per.perMl;
        }
    }
    const s = parseAmount(i.strength);
    let qpd = c.qtyPerDose && c.qtyPerDose > 0 ? c.qtyPerDose : 1;
    // (1.74) a count written in the dose ("2 tabs", "2 قرص", "2 amp") is how many are given: "2 tabs" with the quantity left
    // at 1 was read as one tablet, half the dose. The larger of the two is checked (never less than is given).
    if (d && d.unit && !unitOf(d.unit) && d.value > 0)
        qpd = Math.max(qpd, d.value);
    // (a strength of 0 is no strength: every dose read as 0 and passed the limits)
    if (s && s.value > 0) {
        const v = convert(s.value, s.unit ?? i.strength_unit, i.dose_unit);
        if (v != null)
            return v * qpd;
    }
    // a bare number in the dose ("500") is read in the item's dose unit
    if (d && !d.unit)
        return d.value;
    return null;
}
/**
 * A dose written per kg of body weight (a day's when "/kg/day"), per m² of body surface, or as a rate per kg ("5
 * mcg/kg/min": "rate"), or none of these (null).
 */
export function dosePer(dose) {
    const t = norm(dose);
    if (/\/\s*(m2|م2)/.test(t))
        return "m2";
    const kg = /\/\s*(kg|كجم|كج|كيلو)\s*(?:\/\s*([a-z\u0600-\u06ff0-9 ]+))?/.exec(t);
    if (!kg)
        return null;
    if (!kg[2])
        return "kg";
    return /^(day|d|24\s*h|يوم)/.test(kg[2].trim()) ? "kg/day" : "rate";
}
export const fmt = (n) => String(Math.round(n * 100) / 100);
/**
 * The dose an infusion is checked by (release 1.67): its drug amount ("40 mmol", "1 g"). Without one, its dose text —
 * unless that is the bag's volume ("500", "500 mL", as the old form had it), which is no dose: the quantity per dose ×
 * the item's strength is used then.
 */
export function infusionDose(drugAmount, dose) {
    if (drugAmount?.trim())
        return drugAmount;
    const a = parseAmount(dose);
    if (!a || !a.unit || convert(1, a.unit, "ml") != null)
        return null;
    return dose ?? null;
}
/** An order as the checks see it: an infusion is checked by its drug amount, a day's dose by its volume and rate. */
export function orderCandidate(o) {
    const drip = o.orderType === "cont_drip";
    return { itemId: o.itemId, dose: drip ? infusionDose(o.drugAmount, o.dose) : o.dose, qtyPerDose: o.qtyPerDose, frequencyHours: o.frequencyHours,
        orderType: o.orderType, orderId: o.orderId, infusion: drip ? { volumeMl: o.bagVolumeMl ?? null, rateMlH: o.dripRate ?? null } : null, route: o.route ?? null };
}
/** "250 mg / 5 ml" in the item's strength, strength unit or name: the amount per so many mL. */
export function concentration(i) {
    for (const t of [`${i.strength ?? ""} ${i.strength_unit ?? ""}`, i.strength ?? "", i.name]) {
        const m = /(\d+(?:\.\d+)?)\s*([a-zµμ\u0600-\u06ff]+)\s*\/\s*(\d+(?:\.\d+)?)?\s*([a-z\u0600-\u06ff]+)/i.exec(digits(t));
        if (!m)
            continue;
        const per = convert(m[3] ? Number(m[3]) : 1, m[4], "ml");
        if (per && unitOf(m[2]))
            return { value: Number(m[1]), unit: m[2], perMl: per };
    }
    return null;
}
/**
 * (1.74) The knowledge the checks use (null when none is approved or "Starter knowledge pack and drug groups" is off), and
 * each item made ready for it: its INNs and groups, and — when the item has none of its own — the pack's dose limits
 * for its single ingredient and its high-alert class. The hospital's own item limits and flag always come first.
 */
function checkKnowledge(d) {
    return featureOn("knowledge_pack") ? knowledge(d) : null;
}
function enrich(rows, k) {
    for (const i of rows) {
        if (!k || !featureOn("knowledge_pack")) {
            i._inns = [];
            i._groups = new Set();
            continue;
        }
        i._inns = splitInn(i.inn);
        i._groups = itemGroups(k.vocab, i.inn, i.drug_group);
        i._local = localForm(i);
        if (!i.high_alert && !i._local) {
            const h = k.high.find((x) => x.sides.some((sd) => onSide(sd, i._inns, i._groups)) && (!x.parenteralOnly || formKind(i) === "parenteral"));
            if (h) {
                i.high_alert = 1;
                i._high = h.reason;
            }
        }
        const own = [i.max_single_dose, i.max_daily_dose, i.max_single_per_kg, i.max_daily_per_kg].some((x) => x != null);
        const lim = !own && i._inns.length === 1 && !i._local ? doseLimitOf(k, i._inns[0]) : undefined;
        // in the item's own dose unit when it has one that converts (the pack's are in mg)
        const f = lim ? (i.dose_unit ? convert(1, lim.unit, i.dose_unit) : 1) : null;
        if (lim && f != null) {
            i.dose_unit = i.dose_unit || lim.unit;
            i.max_single_dose = lim.maxSingle != null ? lim.maxSingle * f : null;
            i.max_daily_dose = lim.maxDaily != null ? lim.maxDaily * f : null;
            i.max_single_per_kg = lim.maxSinglePerKg != null ? lim.maxSinglePerKg * f : null;
            i.max_daily_per_kg = lim.maxDailyPerKg != null ? lim.maxDailyPerKg * f : null;
            i._limit = lim;
        }
    }
}
function allergyFinding(i, a, k) {
    if (matches(i, a.kind, a.value, k))
        return { level: "critical", via: null, cross: null, advice: null };
    if (!k || !i._groups?.size)
        return null;
    const c = resolveName(k.vocab, a.value, true);
    if (!c)
        return null;
    const name = (g) => inSentence(k.vocab.groups.get(g)?.name ?? g);
    // the allergy groups this allergen falls in: the one it names, or every one an allergen ingredient belongs to
    const ag = c.group ? k.allergy.filter((x) => x.group === c.group || x.members.includes(c.group))
        : k.allergy.filter((x) => x.members.some((m) => k.vocab.innGroups.get(c.inn)?.has(m)));
    const members = c.group && !ag.length ? [c.group] : ag.flatMap((x) => x.members);
    const hit = members.find((m) => i._groups.has(m));
    if (hit)
        return { level: "critical", via: name(hit), cross: null, advice: ag.find((x) => x.members.includes(hit))?.action ?? null };
    for (const x of ag)
        for (const cr of x.cross)
            if (i._groups.has(cr.group))
                return { level: cr.level, via: name(cr.group), cross: name(x.group), advice: [cr.reason, cr.action].filter(Boolean).join(" ") };
    return null;
}
/**
 * (1.75) The catalogue's items an allergy stops, and those it only warns about (cross-sensitivity), as the checks find
 * them. The Allergies window counted without the approved drug groups: "Penicillins" was said to stop no order while
 * the checks did stop it.
 */
export function allergyItems(d) {
    const k = checkKnowledge(d);
    const items = d.all(`SELECT ${ITEM_SAFETY_COLS} FROM items WHERE active = 1 OR id IN (SELECT item_id FROM medication_orders WHERE status = 'active')
    OR id IN (SELECT sec_item_id FROM medication_orders WHERE status = 'active')`);
    enrich(items, k);
    return (a) => {
        const out = { stops: new Set(), warns: new Set() };
        for (const i of items) {
            const f = allergyFinding(i, a, k);
            if (f)
                (f.level === "critical" ? out.stops : out.warns).add(i.id);
        }
        return out;
    };
}
/** (1.78) Which of these items a medicine named by ingredient, class or drug group covers, as the checks find it. */
export function itemMatcher(d, ids) {
    const k = checkKnowledge(d);
    const items = ids.length ? d.all(`SELECT ${ITEM_SAFETY_COLS} FROM items WHERE id IN (${ids.map(() => "?").join(",")})`, ids) : [];
    enrich(items, k);
    return (kind, value) => new Set(items.filter((i) => (kind === "item" ? i.id === value : matches(i, kind, value, k))).map((i) => i.id));
}
/** The patient's running orders (not ended), with their items. */
function runningOrders(d, patientId) {
    const day = settingStr("schedule.day_start") || "06:00";
    const now = clockNow();
    const rows = d.all(`SELECT o.*, o.id AS order_id, ${ITEM_SAFETY_COLS.split(",").map((c) => `i.${c.trim()}`).join(", ")}
     FROM medication_orders o JOIN items i ON i.id = o.item_id WHERE o.patient_id = ? AND o.status = 'active'`, [patientId]);
    return rows.filter((o) => {
        if ((o.order_type === "once" || o.order_type === "operation") && isSingleDose(o))
            return medicalDay(anchorOf(o), day).end.getTime() > now.getTime();
        const e = endOf(o);
        return !e || e.getTime() > now.getTime();
    }).map((o) => ({ ...o, id: o.item_id }));
}
/** Every safety alert for these medicines (empty when the checks are switched off). */
export function safetyAlerts(d, input) {
    if (!settingBool("safety.enabled") || !input.candidates.length)
        return [];
    const ids = [...new Set(input.candidates.map((c) => c.itemId))];
    const items = new Map(d.all(`SELECT ${ITEM_SAFETY_COLS} FROM items WHERE id IN (${ids.map(() => "?").join(",")})`, ids).map((i) => [i.id, i]));
    const p = input.patientId
        ? d.get("SELECT id, name, sex, weight_kg, height_cm, allergy_status, dob, creatinine_umol, creatinine_at, pregnancy, is_child FROM patients WHERE id = ?", [input.patientId]) : undefined;
    const k = checkKnowledge(d);
    const out = [];
    const add = (a) => { if (!out.some((x) => x.key === a.key))
        out.push(a); };
    const allergies = p ? d.all("SELECT id, kind, value, reaction, severity FROM patient_allergies WHERE patient_id = ? AND active = 1", [p.id]) : [];
    const running = p ? runningOrders(d, p.id) : [];
    const changing = new Set([...input.candidates.map((c) => c.orderId).filter((x) => x != null), ...(input.replacing ?? [])]);
    const others = running.filter((o) => !changing.has(o.order_id));
    enrich(items.values(), k);
    enrich(running, k);
    // (1.74) the starter pack's rules (pack_key) count only while the pack is on; a rule the hospital edited is its own
    const rules = d.all(`SELECT id, a_kind, a_value, b_kind, b_value, severity, message, advice, message_ar, advice_ar, (pack_key IS NULL OR edited = 1) AS own FROM interaction_rules WHERE active = 1
     ${k ? "" : "AND pack_key IS NULL"}`);
    const renal = featureOn("renal_doses") ? renalRules(d, ids) : new Map();
    let kidney = null;
    const kidneyOf = (pt) => (kidney ??= patientKidney(pt));
    /** (1.74) The approved duplication group two different items are both in, if any. */
    const dupGroup = (x, y) => {
        if (x._local || y._local)
            return null; // (1.75) diclofenac gel beside ibuprofen tablets is not two NSAIDs by mouth
        const g = k?.duplicates.find((dg) => x._groups?.has(dg.group) && y._groups?.has(dg.group));
        return g ? { level: g.level, reason: g.reason, action: g.action, name: inSentence(k.vocab.groups.get(g.group)?.name ?? g.group) } : null;
    };
    if (p && p.allergy_status === "unknown")
        add({ key: "missing:allergies", kind: "missing", level: "info", itemId: null, itemName: null,
            message: "This patient's allergies are not recorded — ask and record them (or No known allergies) in the patient's details" });
    input.candidates.forEach((c, idx) => {
        const i = items.get(c.itemId);
        if (!i)
            return;
        const name = shownName(i);
        // allergies
        // (the key names the allergy by its text, so a pharmacy PC's copy and the main server agree on it)
        for (const a of allergies) {
            const f = allergyFinding(i, a, k);
            if (!f)
                continue;
            const severe = a.severity === "severe" ? "Severe allergy recorded: do not give unless the doctor confirms" : null;
            const what = `the patient is allergic to ${iso(a.value)}${a.reaction ? ` (${iso(a.reaction)})` : ""}`;
            if (f.cross)
                add({ key: `allergy:cross:${a.kind}:${norm(a.value)}:${i.id}`, memo: `allergy:cross:${a.kind}:${norm(a.value)}:${a.severity}:${i.id}`, kind: "allergy", level: f.level,
                    itemId: i.id, itemName: name, message: `Possible cross-allergy: ${what} — ${iso(name)} is one of the ${iso(f.via)}, which can cross-react with ${iso(f.cross)}`, advice: [severe, f.advice].filter(Boolean).join(". ") || null });
            else
                add({ key: `allergy:${a.kind}:${norm(a.value)}:${i.id}`, memo: `allergy:${a.kind}:${norm(a.value)}:${a.severity}:${i.id}`, kind: "allergy", level: "critical", itemId: i.id, itemName: name,
                    message: f.via ? `Allergy: ${what} — ${iso(name)} is one of the ${iso(f.via)}` : `Allergy: ${what} — ${iso(name)} contains it or belongs to it`,
                    advice: [severe, f.advice].filter(Boolean).join(". ") || null, ...(a.severity === "severe" ? { tier: true } : {}) });
        }
        if (allergies.some((a) => a.kind === "ingredient") && !ingredients(i.active_ingredient).length && !i._inns?.length)
            add({ key: `missing:ingredient:${i.id}`, kind: "missing", level: "info", itemId: i.id, itemName: name,
                message: `${iso(name)} has no active ingredient in the catalogue: the patient's ingredient allergies were checked against its name only` });
        // high-alert
        if (i.high_alert)
            add({ key: `high_alert:${i.id}`, kind: "high_alert", level: "warning", itemId: i.id, itemName: name,
                message: `High-alert medicine: ${iso(name)} — check the patient, the dose, the route and the rate again before it goes`,
                advice: [i._high, settingBool("safety.high_alert_double_check") ? "A second pharmacist checks it too" : null].filter(Boolean).join(" ") || null });
        // (1.74) look-alike: the group the pharmacists gave an item was shown only in the Safety screen, so it warned no one
        // while the medicine was chosen. A note now names the items it is confused with.
        if (i.lasa_group?.trim()) {
            const alike = lasaOthers(d, i);
            if (alike.length)
                add({ key: `lasa:${i.id}`, kind: "lasa", level: "info", itemId: i.id, itemName: name,
                    message: `Look-alike: ${iso(name)} is easily confused with ${alike.map(iso).join(", ")} — make sure it is the one meant` });
        }
        // duplicates
        if (input.duplicates !== false && p && !c.additive) {
            const ais = ingredients(i.active_ingredient);
            const shared = (other) => ingredients(other).find((a) => ais.some((x) => sameIngredient(a, x)));
            for (const o of others) {
                if (o.id === i.id)
                    add({ key: `duplicate:item:${i.id}:${o.order_id}`, memo: pairMemo(i.id, o.id), kind: "duplicate", level: "warning", itemId: i.id, itemName: name,
                        message: `Duplicate: the patient has another running order for ${iso(name)} — make sure it is not given twice` });
                else {
                    const same = shared(o.active_ingredient);
                    if (same)
                        add({ key: `duplicate:ai:${i.id}:${o.order_id}`, memo: pairMemo(i.id, o.id), kind: "duplicate", level: i._local || o._local ? "info" : "warning", itemId: i.id, itemName: name,
                            message: `Duplicate therapy: ${iso(name)} and the running order ${iso(shownName(o))} both contain ${iso(same)}` });
                    // (1.74) two medicines of one duplication group (two PPIs, two NSAIDs): the approved pack's groups
                    else {
                        const g = dupGroup(i, o);
                        if (g)
                            add({ key: `duplicate:group:${i.id}:${o.order_id}`, memo: pairMemo(i.id, o.id), kind: "duplicate", level: g.level, itemId: i.id, itemName: name,
                                message: `Duplicate therapy: ${iso(name)} and the running order ${iso(shownName(o))} are both ${iso(g.name)}`, advice: [g.reason, g.action].join(" ") });
                    }
                }
            }
            // the same item twice in what is being ordered now
            // the same item, or the same ingredient, twice in what is being ordered now
            input.candidates.forEach((c2, j) => {
                if (j <= idx || c2.additive)
                    return;
                if (c2.itemId === i.id)
                    add({ key: `duplicate:new:${i.id}`, memo: pairMemo(i.id, i.id), kind: "duplicate", level: "warning", itemId: i.id, itemName: name,
                        message: `Duplicate: ${iso(name)} is in this list more than once` });
                else {
                    const i2 = items.get(c2.itemId);
                    const same = i2 && shared(i2.active_ingredient);
                    if (same)
                        add({ key: `duplicate:newai:${[i.id, i2.id].sort().join("+")}`, memo: pairMemo(i.id, i2.id), kind: "duplicate", level: i._local || i2._local ? "info" : "warning", itemId: i.id, itemName: name,
                            message: `Duplicate therapy: ${iso(name)} and ${iso(shownName(i2))} in this list both contain ${iso(same)}` });
                    else {
                        const g = i2 && dupGroup(i, i2);
                        if (g)
                            add({ key: `duplicate:newgroup:${[i.id, i2.id].sort().join("+")}`, memo: pairMemo(i.id, i2.id), kind: "duplicate", level: g.level,
                                itemId: i.id, itemName: name, message: `Duplicate therapy: ${iso(name)} and ${iso(shownName(i2))} in this list are both ${iso(g.name)}`, advice: [g.reason, g.action].join(" ") });
                    }
                }
            });
        }
        // dose limits
        const weight = featureOn("measurements") ? p?.weight_kg ?? null : null;
        const single = doseAmount(i, c, weight);
        const daily = single == null ? null : single * dosesPerDay(c);
        const hasLimits = input.doses !== false && !c.additive && i.dose_unit && [i.max_single_dose, i.max_daily_dose, i.max_single_per_kg, i.max_daily_per_kg].some((x) => x != null);
        if (hasLimits) {
            const u = i.dose_unit;
            // (1.75) a pack limit alerts at its own level (insulin has no absolute maximum: a big warning, not a stop)
            const packLevel = i._limit?.severity === "warning" ? "warning" : "critical";
            let said = false;
            // (each case a whole sentence, so the Arabic interface has each: pieces put together stayed English inside it)
            const over = (what, v, max, perKg) => {
                // (1.75) one alarm for one dose: a pack limit per dose, per day and per kg exceeded together says the first
                if (said && i._limit)
                    return;
                said = true;
                add({ key: `dose:${what}${perKg == null ? "" : ` (${fmt(perKg)} ${u}/kg)`}:${i.id}:${c.orderId ?? idx}`, kind: "dose", level: packLevel,
                    itemId: i.id, itemName: name, message: perKg == null ? (what === "per day" ? `Dose: ${iso(name)} per day ${fmt(v)} ${u} is above the limit of ${fmt(max)} ${u}` : `Dose: ${iso(name)} per dose ${fmt(v)} ${u} is above the limit of ${fmt(max)} ${u}`)
                        : what === "per day" ? `Dose: ${iso(name)} per day (${fmt(perKg)} ${u}/kg) ${fmt(v)} ${u} is above the limit of ${fmt(max)} ${u}`
                            : `Dose: ${iso(name)} per dose (${fmt(perKg)} ${u}/kg) ${fmt(v)} ${u} is above the limit of ${fmt(max)} ${u}`,
                    // (1.74) a limit from the approved starter pack (the item has none of its own): its reason and what to do
                    ...(i._limit ? { advice: `${i._limit.reason} ${i._limit.action} (Starter pack limit)` } : {}) });
            };
            if (single == null && dosePer(c.dose)?.startsWith("kg") && featureOn("measurements") && !(weight != null && weight > 0))
                add({ key: `dose:unknown:${i.id}`, kind: "dose", level: "info", itemId: i.id, itemName: name,
                    message: `${iso(name)} has dose limits and its dose is per kg, but the patient's weight is not recorded — record it to check the dose` });
            else if (single == null)
                add({ key: `dose:unknown:${i.id}`, kind: "dose", level: "info", itemId: i.id, itemName: name,
                    message: `${iso(name)} has dose limits, but the dose could not be read in ${u} — write the dose with its unit (for example 500 ${u})` });
            else {
                const kg = p?.weight_kg;
                // (1.75) a pack limit per kg leaves room for rounding to an ampoule or a syringe (10%)
                const room = i._limit ? 1.1 : 1;
                const bag = !!i._limit?.bagIsNotADose && !!c.infusion;
                if (!bag && i.max_single_dose != null && single > i.max_single_dose + 1e-9)
                    over("per dose", single, i.max_single_dose);
                if (i.max_daily_dose != null && daily > i.max_daily_dose + 1e-9)
                    over("per day", daily, i.max_daily_dose);
                // (per kg needs the weight, which is not kept while "Patient sex, weight and height" is switched off)
                if ((i.max_single_per_kg != null || i.max_daily_per_kg != null) && featureOn("measurements")) {
                    if (!kg) {
                        // (1.75) 800 mg of gentamicin with no weight was only a note: a dose that is right only for a patient of 100 kg
                        // or more is a warning that says so
                        const needs = Math.max(i.max_single_per_kg && !bag ? single / i.max_single_per_kg : 0, i.max_daily_per_kg ? daily / i.max_daily_per_kg : 0);
                        if (needs >= 100)
                            add({ key: `dose:weight:${i.id}:${c.orderId ?? idx}`, kind: "dose", level: "warning", itemId: i.id, itemName: name,
                                message: `Dose: ${iso(name)} ${fmt(daily)} ${u} a day is within its limit per kg only for a patient of ${Math.ceil(needs)} kg or more, and the weight is not recorded — weigh the patient and record it`,
                                ...(i._limit ? { advice: `${i._limit.reason} ${i._limit.action} (Starter pack limit)` } : {}) });
                        else
                            add({ key: `missing:weight:${i.id}`, kind: "missing", level: "info", itemId: i.id, itemName: name,
                                message: `${iso(name)} has a per-kg dose limit, but the patient's weight is not recorded — record it to check the dose` });
                    }
                    else {
                        if (!bag && i.max_single_per_kg != null && single > i.max_single_per_kg * room * kg + 1e-9)
                            over("per dose", single, i.max_single_per_kg * kg, single / kg);
                        if (i.max_daily_per_kg != null && daily > i.max_daily_per_kg * room * kg + 1e-9)
                            over("per day", daily, i.max_daily_per_kg * kg, daily / kg);
                    }
                }
            }
        }
        // (1.75) by mouth no more often than a set interval (methotrexate for arthritis is once a week: daily has killed)
        const every = !c.additive && input.doses !== false && i._inns?.length === 1 && k && !i._local ? doseLimitOf(k, i._inns[0]) : undefined;
        if (every?.oralEveryHours && c.orderType !== "once" && c.frequencyHours && c.frequencyHours < every.oralEveryHours
            && (c.route && routeKind(c.route) ? ["oral", "enteral"].includes(routeKind(c.route)) : formKind(i) === "oral"))
            add({ key: `dose:interval:${i.id}:${c.orderId ?? idx}`, kind: "dose", level: "critical", itemId: i.id, itemName: name,
                message: every.oralEveryHours === 168 ? `Dose: ${iso(name)} by mouth is ordered every ${fmt(c.frequencyHours)} hours — it is given once a week`
                    : `Dose: ${iso(name)} by mouth is ordered every ${fmt(c.frequencyHours)} hours — no more often than every ${every.oralEveryHours} hours`,
                advice: `${every.reason} ${every.action} (Starter pack limit)` });
        // (1.75) insulin written in millilitres, or with a "U" that reads as a zero: how a tenfold dose happens
        if (i._groups?.has("insulins") && !c.additive && !c.infusion && c.dose && input.doses !== false && k) {
            const unit = parseAmount(doseText(c.dose))?.unit ?? null;
            if (unit && unitOf(unit)?.family === "volume")
                add({ key: `dose:insulin_ml:${i.id}:${c.orderId ?? idx}`, kind: "dose", level: "warning", itemId: i.id, itemName: name,
                    message: `Insulin dose written in millilitres: ${iso(c.dose)} of ${iso(name)} — 1 mL of ordinary insulin is 100 units`, advice: "Write the dose in units, and measure it with an insulin syringe or pen" });
            else if (unit && /^(u|iu)$/.test(norm(unit)))
                add({ key: `dose:insulin_u:${i.id}`, kind: "dose", level: "info", itemId: i.id, itemName: name,
                    message: `Write "units" in full for ${iso(name)}: "U" or "IU" after a number has been read as a zero (10 units given as 100)` });
        }
        // (1.75) the pack's limits by age and by kidney function
        if (p && k && !c.additive) {
            const ctx = { p, i, c, idx, k, weight, add, doses: input.doses !== false,
                beside: [...others, ...input.candidates.filter((_, j) => j !== idx).map((x) => items.get(x.itemId)).filter((x) => !!x)] };
            ageAlerts(ctx);
            if (featureOn("renal_doses") && !renal.get(i.id)?.length)
                packRenalAlerts(ctx, kidneyOf(p));
        }
        // (1.74) the same ingredient in the patient's other orders (and in this list) counts towards a day's limit: two
        // paracetamol products of 4 g a day each gave only a duplicate warning, never the 8 g a day. The limit is the
        // lowest a day that any of those products has (this one's, or a running one's when this one has none).
        if (p && !c.additive && input.doses !== false && featureOn("dose_limits")) {
            const t = ingredientTotal(i, c, idx, others, input.candidates, items, weight);
            const kg = featureOn("measurements") ? p.weight_kg : null;
            if (t) {
                const u = t.unit;
                const parts = t.parts.map((w) => `${iso(w.name)} ${fmt(w.daily)} ${u}`).join(" + ");
                const over = (max, perKg) => add({ key: `dose:total${perKg ? "_kg" : ""}:${i.id}:${c.orderId ?? idx}`, kind: "dose", level: "critical",
                    itemId: i.id, itemName: name,
                    message: `Dose: the patient's orders of ${iso(t.ingredient)} add up to ${fmt(t.total)} ${u} a day${perKg && kg ? ` (${fmt(t.total / kg)} ${u}/kg)` : ""} — above the limit of ${fmt(max)} ${u} a day of ${iso(t.limitOf)} (${parts})`,
                    advice: t.unread ? `${t.unread} other order(s) of it could not be read and are not counted` : null });
                if (t.maxDaily != null && t.total > t.maxDaily + 1e-9)
                    over(t.maxDaily, false);
                else if (t.maxDailyPerKg != null && kg && t.total > t.maxDailyPerKg * kg + 1e-9)
                    over(t.maxDailyPerKg * kg, true);
            }
        }
        // kidney function: the item's renal rules against the patient's creatinine clearance
        const rr = renal.get(i.id);
        if (rr?.length && p && !c.additive) {
            const k = kidneyOf(p);
            if (k.crcl == null)
                add({ key: `missing:renal:${i.id}`, kind: "missing", level: "info", itemId: i.id, itemName: name,
                    message: `${iso(name)} has kidney dose rules, but the patient's creatinine clearance cannot be worked out — record ${k.missing}` });
            else
                for (const r of applicableRules(rr, k.crcl)) {
                    const band = `creatinine clearance ${fmt(k.crcl)} mL/min, below ${fmt(r.crcl_below)}`;
                    // a confirmation is remembered for this creatinine result only: a new result asks again
                    const memo = `renal:${r.action}:${r.id}:${i.id}:${k.scrUmol}@${k.scrAt}`;
                    if (r.action === "avoid")
                        add({ key: `renal:avoid:${r.id}:${i.id}`, memo, kind: "renal", level: "critical", itemId: i.id, itemName: name,
                            message: `Kidney function: avoid ${iso(name)} — ${band}`, advice: r.note });
                    else if (r.action === "review")
                        add({ key: `renal:review:${r.id}:${i.id}`, memo, kind: "renal", level: "warning", itemId: i.id, itemName: name,
                            message: `Kidney function: check the dose and interval of ${iso(name)} — ${band}`, advice: r.note });
                    else if (input.doses !== false) {
                        const u = i.dose_unit;
                        const over = (what, v, max, perKg) => add({ key: `renal:${what}${perKg == null ? "" : ` (${fmt(perKg)} ${u}/kg)`}:${i.id}:${c.orderId ?? idx}`, kind: "renal", level: "critical",
                            itemId: i.id, itemName: name, message: perKg == null ? (what === "per day" ? `Kidney dose: ${iso(name)} per day ${fmt(v)} ${u} is above the limit of ${fmt(max)} ${u} at ${band}` : `Kidney dose: ${iso(name)} per dose ${fmt(v)} ${u} is above the limit of ${fmt(max)} ${u} at ${band}`)
                                : what === "per day" ? `Kidney dose: ${iso(name)} per day (${fmt(perKg)} ${u}/kg) ${fmt(v)} ${u} is above the limit of ${fmt(max)} ${u} at ${band}`
                                    : `Kidney dose: ${iso(name)} per dose (${fmt(perKg)} ${u}/kg) ${fmt(v)} ${u} is above the limit of ${fmt(max)} ${u} at ${band}`, advice: r.note });
                        if (!u || single == null)
                            add({ key: `renal:unknown:${i.id}`, kind: "renal", level: "warning", itemId: i.id, itemName: name,
                                message: `Kidney dose: ${iso(name)} has a dose limit at ${band}, but the dose could not be read${u ? ` in ${u}` : ""} — check it by hand`, advice: r.note });
                        else {
                            if (r.max_single_dose != null && single > r.max_single_dose + 1e-9)
                                over("per dose", single, r.max_single_dose);
                            if (r.max_daily_dose != null && daily > r.max_daily_dose + 1e-9)
                                over("per day", daily, r.max_daily_dose);
                            if (r.max_daily_per_kg != null && k.weightKg && daily > r.max_daily_per_kg * k.weightKg + 1e-9)
                                over("per day", daily, r.max_daily_per_kg * k.weightKg, daily / k.weightKg);
                        }
                    }
                }
        }
        // interactions: with the running orders and with the other medicines of this list
        const partners = [
            ...others.map((o) => ({ item: o, ref: `o${o.order_id}` })),
            ...input.candidates.slice(idx + 1).map((c2) => items.get(c2.itemId)).filter((x) => !!x).map((x) => ({ item: x, ref: `n${x.id}` })),
        ];
        const SEV = { contraindicated: 0, major: 1, moderate: 2, minor: 3 };
        for (const pt of partners) {
            if (pt.item.id === i.id)
                continue;
            const hits = rules.filter((r) => (matches(i, r.a_kind, r.a_value, k) && matches(pt.item, r.b_kind, r.b_value, k))
                || (matches(i, r.b_kind, r.b_value, k) && matches(pt.item, r.a_kind, r.a_value, k)));
            // (1.74) the hospital's own rules for a pair win over the starter pack's; of the pack's, the most severe one speaks
            const own = hits.filter((r) => r.own);
            const use = own.length ? own : hits.sort((x, y) => (SEV[x.severity] ?? 9) - (SEV[y.severity] ?? 9)).slice(0, 1);
            for (const r of use) {
                const full = r.severity === "contraindicated" || r.severity === "major" ? "critical" : r.severity === "moderate" ? "warning" : "info";
                // (1.75) a pack rule for a cream or eye drops is a note (little reaches the blood); the hospital's own rule stands
                const local = !r.own && (i._local || pt.item._local);
                const level = local ? "info" : full;
                const pair = [i.id, pt.item.id].sort().join("+");
                add({ key: `interaction:${r.id}:${pair}`, memo: `interaction:${r.id}:${r.severity}:${pair}`, kind: "interaction", level, itemId: i.id, itemName: name,
                    message: `Interaction (${r.severity}): ${iso(name)} with ${iso(shownName(pt.item))} — ${iso(r.message)}`,
                    advice: local ? ["Used on the skin or in the eye: little of it reaches the blood.", r.advice].filter(Boolean).join(" ") : r.advice,
                    ...(r.severity === "contraindicated" && !local ? { tier: true } : {}) });
            }
        }
        // (1.74) pregnancy and breastfeeding (feature "Pregnancy and breastfeeding checks")
        if (p && featureOn("pregnancy_checks"))
            pregnancyAlerts(p, i, k, add);
        // (1.74) the route against the item's form (feature "Route against form")
        if (c.route && featureOn("route_check")) {
            const f = formKind(i), r = routeKind(c.route);
            const msg = r === "neuraxial" ? `Route: ${iso(name)} is ordered ${iso(c.route)} (into the spine) — only medicines made for intrathecal or epidural use may go this way`
                : f === "oral" && r === "parenteral" ? `Route: ${iso(name)} is a form taken by mouth, but it is ordered ${iso(c.route)}`
                    : f === "parenteral" && (r === "oral" || r === "enteral") ? `Route: ${iso(name)} is an injection, but it is ordered ${iso(c.route)}` : null;
            if (msg)
                add({ key: `route:${i.id}:${c.orderId ?? idx}`, memo: `route:${i.id}:${r}`, kind: "route", level: "warning", itemId: i.id, itemName: name, message: msg,
                    advice: r === "neuraxial" ? "Check the product's labelling and the prescriber's intention before it goes" : "Check the form and the route with the prescriber" });
        }
    });
    const rank = { critical: 0, warning: 1, info: 2 };
    const shown = out.filter(featureAllows);
    const arabic = new Map(k?.arabic ?? []);
    for (const r of rules) {
        if (r.message_ar)
            arabic.set(r.message, r.message_ar);
        if (r.advice && r.advice_ar)
            arabic.set(r.advice, r.advice_ar);
    }
    if (arabic.size)
        for (const a of shown) {
            const said = arabicIn(arabic, a.message, a.advice);
            if (said)
                a.ar = said;
        }
    if (p && settingBool("safety.remember_confirmed"))
        remembered(d, p.id, shown);
    return shown.sort((a, b) => rank[a.level] - rank[b.level]);
}
/**
 * (1.74) A medicine for a pregnant or breastfeeding patient: the item's own pregnancy caution (critical), else the approved
 * pack's caution for its ingredient or group. A woman of child-bearing age whose status is not recorded gets a note.
 */
function pregnancyAlerts(p, i, k, add) {
    const name = shownName(i);
    const entry = i._local ? undefined : k?.pregnancy.find((x) => onSide(x, i._inns ?? [], i._groups ?? new Set()));
    const status = p.pregnancy === "pregnant" || p.pregnancy === "breastfeeding" ? p.pregnancy : null;
    if (!status) {
        const age = p.dob ? (clockNow().getTime() - new Date(p.dob).getTime()) / (365.25 * 864e5) : null;
        if (p.pregnancy == null && p.sex === "F" && age != null && age >= 12 && age < 55 && (i.pregnancy_risk || entry?.pregnancy))
            add({ key: `missing:pregnancy:${i.id}`, kind: "missing", level: "info", itemId: i.id, itemName: name,
                message: `${iso(name)} must be avoided in pregnancy, and this patient's pregnancy status is not recorded — ask and record it in the patient's details` });
        return;
    }
    const level = status === "pregnant" && i.pregnancy_risk ? "critical" : entry?.[status === "pregnant" ? "pregnancy" : "breastfeeding"] ?? null;
    if (!level)
        return;
    const own = status === "pregnant" && !!i.pregnancy_risk;
    add({ key: `pregnancy:${status}:${i.id}`, memo: `pregnancy:${status}:${i.id}`, kind: "pregnancy", level, itemId: i.id, itemName: name,
        message: own ? `Pregnancy: the patient is pregnant — ${iso(name)} is marked to be avoided in pregnancy`
            : status === "pregnant" ? `Pregnancy: the patient is pregnant — ${iso(name)}: ${iso(entry.reason)}`
                : `Breastfeeding: the patient is breastfeeding — ${iso(name)}: ${iso(entry.reason)}`,
        advice: own ? "Marked in Safety → Items: confirm with the prescriber" : entry.action });
}
/** The memo of a finding about two items (the same item twice, or two that share an ingredient): the pair, in order. */
const pairMemo = (a, b) => `duplicate:${[a, b].sort().join("+")}`;
/**
 * Doses a day: one for a single dose or an order without a frequency, 24 ÷ frequency otherwise; an infusion with its
 * bag volume and rate: the bags a day takes (24 h × rate ÷ volume), each bag being one dose of its drug amount.
 */
export function dosesPerDay(c) {
    const v = c.infusion?.volumeMl, r = c.infusion?.rateMlH;
    if (v && v > 0 && r && r > 0)
        return (24 * r) / v;
    return c.orderType === "once" || !c.frequencyHours ? 1 : Math.max(1, 24 / c.frequencyHours);
}
/** The other active items of an item's look-alike group (at most 4 names). */
function lasaOthers(d, i) {
    return d.all(`SELECT COALESCE(NULLIF(TRIM(tall_man_name), ''), NULLIF(TRIM(selection_name), ''), name) n FROM items
    WHERE active = 1 AND id <> ? AND TRIM(lasa_group) = TRIM(?) COLLATE NOCASE ORDER BY name LIMIT 4`, [i.id, i.lasa_group ?? ""]).map((r) => r.n);
}
/**
 * (1.74) A day of one ingredient across the patient's orders: this medicine's day, and that of each other running order
 * (and each other medicine of this list) whose only ingredient is the same, read in this item's dose unit. Null when this
 * item is a combination, or nothing else has the ingredient. Orders whose dose cannot be read are counted in `unread`.
 */
function ingredientTotal(i, c, idx, others, list, items, weight) {
    const own = ingredients(i.active_ingredient);
    if (own.length !== 1)
        return null;
    const sameOnly = (it) => { const a = ingredients(it.active_ingredient); return a.length === 1 && sameIngredient(a[0], own[0]); };
    const partners = [];
    for (const o of others)
        if (sameOnly(o))
            partners.push({ item: o, cand: orderCandidate({ itemId: o.item_id, dose: o.dose, drugAmount: o.drug_amount, bagVolumeMl: o.bag_volume_ml, dripRate: o.drip_rate,
                    qtyPerDose: o.qty_per_dose, frequencyHours: o.frequency_hours, orderType: o.order_type, orderId: o.order_id }) });
    list.forEach((c2, j) => { const it = items.get(c2.itemId); if (j !== idx && !c2.additive && it && sameOnly(it))
        partners.push({ item: it, cand: c2 }); });
    if (!partners.length)
        return null;
    // the limit: this item's, else the lowest a day among the others (each in its own dose unit, compared in mg / units)
    const limited = [i, ...partners.map((x) => x.item)].filter((x) => x.dose_unit && (x.max_daily_dose != null || x.max_daily_per_kg != null));
    if (!limited.length)
        return null;
    const ref = limited.includes(i) ? i : limited.sort((a, b) => (a.max_daily_dose ?? Infinity) - (b.max_daily_dose ?? Infinity))[0];
    const inRef = (it) => ({ ...it, dose_unit: ref.dose_unit });
    const mine = doseAmount(inRef(i), c, weight);
    if (mine == null)
        return null;
    const parts = [{ name: shownName(i), daily: mine * dosesPerDay(c) }];
    let unread = 0;
    for (const x of partners) {
        const v = doseAmount(inRef(x.item), x.cand, weight);
        if (v == null)
            unread++;
        else
            parts.push({ name: shownName(x.item), daily: v * dosesPerDay(x.cand) });
    }
    if (parts.length < 2)
        return null;
    return { ingredient: own[0], unit: ref.dose_unit, total: parts.reduce((t, w) => t + w.daily, 0), parts, unread,
        maxDaily: ref.max_daily_dose, maxDailyPerKg: ref.max_daily_per_kg, limitOf: shownName(ref) };
}
/**
 * Alert memory: the alerts this patient's pharmacists already went ahead despite in this stay (the same memo) become
 * notes that say who confirmed them and when. A stay starts again when the patient is restored or admitted again: an
 * allergy overridden at an earlier admission asks again.
 */
function remembered(d, patientId, alerts) {
    const asked = alerts.filter((a) => a.memo && a.level !== "info");
    if (!asked.length)
        return;
    const since = stayStart(d, patientId);
    const memos = [...new Set(asked.map((a) => a.memo))];
    const rows = d.all(`SELECT a.alert_key AS memo, a.at, u.display_name AS by FROM safety_alerts a LEFT JOIN users u ON u.id = a.user_id
     WHERE a.patient_id = ? AND a.action = 'overridden' AND a.at >= ? AND a.alert_key IN (${memos.map(() => "?").join(",")})
     ORDER BY a.at DESC, a.id DESC`, [patientId, since, ...memos]);
    const latest = new Map();
    for (const r of rows)
        if (!latest.has(r.memo))
            latest.set(r.memo, r);
    for (const a of asked) {
        const c = latest.get(a.memo);
        if (c) {
            a.confirmed = { by: c.by, at: c.at, level: a.level };
            a.level = "info";
        }
    }
}
/** When the patient's current stay began (restored, or admitted again from the hospital system); "" for the first. */
function stayStart(d, patientId) {
    return d.get(`SELECT MAX(at) at FROM audit_log WHERE entity = 'patient' AND entity_id = ? AND (action IN ('patient.reactivate', 'his.admit')
       OR (action = 'his.transfer' AND json_extract(details, '$.wasActive') = 0))`, [patientId])?.at ?? "";
}
/** Each kind of check is a feature of its own (core/features.ts): one switched off gives no alerts of its kind. */
function featureAllows(a) {
    const feature = a.kind === "allergy" || a.key === "missing:allergies" || a.key.startsWith("missing:ingredient:") ? "allergies"
        : a.kind === "renal" || a.key.startsWith("missing:renal:") ? "renal_doses"
            : a.kind === "high_alert" || a.kind === "lasa" ? "high_alert" : a.kind === "duplicate" ? "duplicates"
                : a.kind === "dose" || a.key.startsWith("missing:weight:") ? "dose_limits" : a.kind === "interaction" ? "interactions"
                    : a.kind === "pregnancy" || a.key.startsWith("missing:pregnancy:") ? "pregnancy_checks" : a.kind === "route" ? "route_check" : null;
    return feature == null || featureOn(feature);
}
// ---- confirming and logging
export const zSafetyAck = z.object({
    ack: z.array(z.string().max(200)).max(200).default([]),
    reason: z.string().trim().max(500).nullish().transform((v) => v || null),
    checker: z.object({ username: z.string().trim().max(100), password: z.string().max(200).optional() }).nullish(),
    // (1.74) "Senior overrides": the prescriber who confirmed, the senior pharmacist who signs when the pharmacist may not
    // override a contraindicated interaction or a severe allergy themselves, and "Record as intervention"
    prescriber: z.string().trim().max(120).nullish().transform((v) => v || null),
    senior: z.object({ username: z.string().trim().max(100), password: z.string().max(200).optional() }).nullish(),
    intervention: z.object({ outcome: z.enum(["pending", "accepted", "modified", "rejected"]).default("pending") }).nullish(),
}).nullish();
/** Whether a gate's outcome has anything for the safety alert log. */
export const hasLog = (r) => r.alerts.length > 0 || !!r.notSeen?.length || !!r.remembered?.length;
export function gateSafety(req, d, alerts, ack) {
    const replay = req.ctx.token === "replay";
    const need = alerts.filter((a) => a.level !== "info");
    const remembered = alerts.filter((a) => a.confirmed);
    const highAlert = settingBool("safety.high_alert_double_check") && alerts.some((a) => a.kind === "high_alert");
    if (replay) {
        // The PC's copy may have been older than the main server's (an allergy recorded here after its last copy): what the
        // pharmacist confirmed there is logged as confirmed, anything else as "not seen" for the pharmacy to check.
        const who = ack?.checker?.username ? d.get("SELECT id FROM users WHERE username = ? COLLATE NOCASE", [ack.checker.username])?.id ?? null : null;
        const seen = new Set(ack?.ack ?? []);
        const senior = ack?.senior?.username ? d.get("SELECT id FROM users WHERE username = ? COLLATE NOCASE", [ack.senior.username])?.id ?? null : null;
        return { alerts: need.filter((a) => seen.has(a.key)), notSeen: need.filter((a) => !seen.has(a.key)), reason: ack?.reason ?? null,
            checkedBy: who != null && who !== req.ctx.userId ? who : null, remembered, prescriber: ack?.prescriber ?? null, approvedBy: senior };
    }
    const acked = new Set(ack?.ack ?? []);
    const missing = need.filter((a) => !acked.has(a.key));
    const needReason = need.some((a) => a.level === "critical");
    const tier = featureOn("tiered_override") && need.some((x) => x.tier);
    const needSenior = tier && !can(req.ctx, "safety.override");
    // (1.75) everything the dialog must ask, from the first time: the prescriber and the senior's sign-in were asked only
    // after a reason and "Override and go ahead", in a second dialog that looked like the first
    const base = { code: "safety_alerts", alerts, needReason, needChecker: highAlert, ...(tier ? { needPrescriber: true, needSenior } : {}) };
    // (1.74) a reason the log can be checked by: "." or "1" went through a critical allergy override
    const weakReason = needReason && !!ack?.reason && !reasonGiven(ack.reason);
    if (missing.length || (needReason && !ack?.reason) || weakReason) {
        throw new HttpError(409, missing.length ? "Check the safety alerts before going ahead"
            : weakReason ? "Write the reason in a few words (for example: doctor confirmed, tolerated before)" : "Give the reason for going ahead despite the critical alerts", { ...base, ...(weakReason ? { reasonError: true } : {}) });
    }
    let checkedBy = null;
    if (highAlert) {
        const c = ack?.checker;
        if (!c?.username || !c.password)
            throw new HttpError(409, "A second pharmacist checks this high-alert medicine: enter their username and password", base);
        const u = d.get("SELECT id, username, password_hash, role, role_id, active FROM users WHERE username = ? COLLATE NOCASE", [c.username]);
        // the same guessing limit as signing in (a wrong second-pharmacist password is a wrong sign-in password)
        let ok;
        try {
            ok = throttledCheck("login", req.ip, c.username, () => checkUserPassword(c.password, u?.active ? u.password_hash : null));
        }
        catch (e) {
            if (e instanceof HttpError && e.status === 429)
                throw new HttpError(409, e.message, { ...base, checkerError: true });
            throw e;
        }
        if (!ok || !u)
            throw new HttpError(409, "The second pharmacist's username or password is wrong", { ...base, checkerError: true });
        if (u.id === req.ctx.userId)
            throw new HttpError(409, "The second check must be done by another pharmacist", { ...base, checkerError: true });
        const perms = accessOf(u).perms;
        if (!perms.has("dispense") && !perms.has("orders"))
            throw new HttpError(409, "The second pharmacist's role does not include dispensing or orders", { ...base, checkerError: true });
        checkedBy = u.id;
    }
    // (1.74) "Senior overrides": a contraindicated interaction or a severe allergy is gone ahead despite only by a holder of
    // "Override contraindicated interactions and severe allergies" — or with one signing — and the prescriber is named
    let approvedBy = null;
    if (tier) {
        if (!reasonGiven(ack?.prescriber))
            throw new HttpError(409, "Name the prescriber who confirmed going ahead", { ...base, prescriberError: true });
        if (needSenior) {
            const c = ack?.senior;
            if (!c?.username || !c.password)
                throw new HttpError(409, "Only a senior pharmacist may override a contraindicated interaction or a severe allergy: they enter their username and password", base);
            const u = d.get("SELECT id, password_hash, role, role_id, active FROM users WHERE username = ? COLLATE NOCASE", [c.username]);
            let ok;
            try {
                ok = throttledCheck("login", req.ip, c.username, () => checkUserPassword(c.password, u?.active ? u.password_hash : null));
            }
            catch (e) {
                if (e instanceof HttpError && e.status === 429)
                    throw new HttpError(409, e.message, { ...base, seniorError: true });
                throw e;
            }
            if (!ok || !u)
                throw new HttpError(409, "The senior pharmacist's username or password is wrong", { ...base, seniorError: true });
            if (u.id === req.ctx.userId)
                throw new HttpError(409, "The override must be signed by another pharmacist", { ...base, seniorError: true });
            if (!accessOf(u).perms.has("safety.override"))
                throw new HttpError(409, "That user's role does not include overriding contraindicated interactions and severe allergies", { ...base, seniorError: true });
            approvedBy = u.id;
        }
    }
    return { alerts: need, reason: ack?.reason ?? null, checkedBy, remembered, prescriber: ack?.prescriber ?? null, approvedBy };
}
/** (1.74) A reason for going ahead despite a critical alert says something: at least three letters. */
export const reasonGiven = (r) => ((r ?? "").match(/\p{L}/gu) ?? []).length >= 3;
/**
 * (1.74) The patient's active orders whose medicine they are allergic to, and nobody went ahead despite it in this stay —
 * an allergy recorded after the order was written. Such an order was dispensed and run every day with no alert: the
 * checks ran only when an order was saved. Runs leave these orders out, a mid-day dispense refuses them, and saving the
 * order (even unchanged) shows the allergy to confirm or cancel. Keyed by order id; the message says what was found.
 */
export function allergyConflicts(d, patientId, orderIds) {
    const out = new Map();
    if (!settingBool("safety.enabled") || !featureOn("allergies"))
        return out;
    const allergies = d.all("SELECT kind, value, severity FROM patient_allergies WHERE patient_id = ? AND active = 1", [patientId]);
    if (!allergies.length)
        return out;
    const orders = d.all(`SELECT id AS order_id, item_id, sec_item_id FROM medication_orders WHERE patient_id = ? AND status = 'active'
     ${orderIds ? `AND id IN (${orderIds.map(() => "?").join(",") || "NULL"})` : ""}`, [patientId, ...(orderIds ?? [])]);
    if (!orders.length)
        return out;
    const ids = [...new Set(orders.flatMap((o) => [o.item_id, o.sec_item_id].filter((x) => !!x)))];
    const items = new Map(d.all(`SELECT ${ITEM_SAFETY_COLS} FROM items WHERE id IN (${ids.map(() => "?").join(",")})`, ids).map((i) => [i.id, i]));
    const k = checkKnowledge(d);
    enrich(items.values(), k);
    const since = stayStart(d, patientId);
    // what was gone ahead despite in this stay: by finding (memo), or — logged before 1.67 kept findings — by patient and item
    const confirmed = d.all(`SELECT alert_key AS memo, item_id FROM safety_alerts WHERE patient_id = ? AND kind = 'allergy' AND action IN ('overridden', 'remembered') AND at >= ?`, [patientId, since]);
    const memos = new Set(confirmed.map((r) => r.memo).filter(Boolean));
    const oldItems = new Set(confirmed.filter((r) => !r.memo).map((r) => r.item_id));
    for (const o of orders)
        for (const id of [o.item_id, o.sec_item_id]) {
            const i = id ? items.get(id) : undefined;
            if (!i || out.has(o.order_id))
                continue;
            // (1.74) a group the allergy names or belongs to counts too (an amoxicillin allergy and piperacillin); a cross-sensitivity does not stop the run
            const a = allergies.find((x) => allergyFinding(i, x, k)?.level === "critical"
                && !memos.has(`allergy:${x.kind}:${norm(x.value)}:${x.severity}:${i.id}`) && !oldItems.has(i.id));
            if (a)
                out.set(o.order_id, `Allergy recorded after this order: the patient is allergic to ${iso(a.value)} — ${iso(shownName(i))} contains it or belongs to it`);
        }
    return out;
}
/**
 * Writes the confirmed alerts to the safety alert log, each with its memo (alert memory); the remembered ones as
 * "remembered" (gone ahead on an earlier confirmation), at the level they had.
 */
export function logSafety(req, d, g, r, action = "overridden") {
    const rows = [...r.alerts.map((x) => [x, action]), ...(r.notSeen ?? []).map((x) => [x, "not_seen"]),
        ...(r.remembered ?? []).map((x) => [x, "remembered"])];
    for (const [a, act] of rows)
        d.run(`INSERT INTO safety_alerts(at, user_id, location_id, patient_id, item_id, kind, level, message, context, action, reason, checked_by, ref, alert_key, prescriber, approved_by)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [nowIso(), req.ctx.userId, req.ctx.locationId, g.patientId ?? null, a.itemId, a.kind, a.confirmed?.level ?? a.level, a.message, g.context, act,
            act === "not_seen" || act === "remembered" ? null : r.reason, act === "remembered" ? null : r.checkedBy, g.ref ?? null, a.memo ?? null,
            act === "remembered" ? null : r.prescriber ?? null, act === "remembered" ? null : r.approvedBy ?? null]);
}
/** (1.74) The intervention kind of the alerts a pharmacist recorded as an intervention (Records → Interventions). */
const INTERVENTION_OF = { allergy: "allergy", interaction: "interaction", duplicate: "duplicate", dose: "dose", renal: "renal", route: "route", age: "dose" };
/**
 * (1.74) "Record as intervention" in the safety check: one record of the pharmacist's intervention for these alerts, with
 * the prescriber and the outcome chosen. Only with "Senior overrides" and "Pharmacist interventions" on, for a user who
 * keeps the records.
 */
export function recordIntervention(req, d, g, alerts, o) {
    if (!featureOn("tiered_override") || !featureOn("interventions") || !can(req.ctx, "records") || !alerts.length)
        return null;
    const first = alerts.find((a) => a.level === "critical") ?? alerts[0];
    const orderId = g.ref?.startsWith("order:") ? Number(g.ref.slice(6)) : null;
    const plain = (t) => t.replace(/[\u2068\u2069]/g, "");
    return d.run(`INSERT INTO interventions(at, location_id, patient_id, order_id, item_id, kind, problem, recommendation, prescriber, outcome, significance, user_id, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`, [nowIso(), req.ctx.locationId, g.patientId ?? null, orderId && Number.isFinite(orderId) ? orderId : null, first.itemId,
        INTERVENTION_OF[first.kind] ?? "other", alerts.map((a) => plain(a.message)).join("\n").slice(0, 1000),
        [...new Set(alerts.map((a) => a.advice).filter(Boolean))].map((x) => plain(x)).join(" ").slice(0, 1000) || null, o.prescriber ?? null, o.outcome,
        alerts.some((a) => a.level === "critical") ? "major" : "moderate", req.ctx.userId, nowIso()]).lastId;
}
/** gateSafety + logSafety around `work` (which runs only when allowed); the info alerts come back for the screen. */
export function withSafety(req, d, g, alerts, ack, work) {
    const r = gateSafety(req, d, alerts, ack);
    const out = work(r.checkedBy);
    if (hasLog(r))
        logSafety(req, d, { ...g, ref: out?.ref ?? g.ref }, r);
    if (ack?.intervention && req.ctx.token !== "replay")
        recordIntervention(req, d, { ...g, ref: out?.ref ?? g.ref }, r.alerts, { outcome: ack.intervention.outcome, prescriber: ack.prescriber });
    const shown = alerts.filter((a) => a.level === "info");
    return shown.length ? { ...out, safety: shown } : out;
}
/** Runs `add` (which creates a patient's orders) and records the second pharmacist on the high-alert orders it made. */
export function markChecked(d, patientId, checkedBy, add) {
    const before = d.get("SELECT MAX(id) m FROM medication_orders WHERE patient_id = ?", [patientId])?.m ?? 0;
    const r = add();
    if (checkedBy)
        d.run(`UPDATE medication_orders SET double_checked_by = ? WHERE patient_id = ? AND id > ?
                        AND item_id IN (SELECT id FROM items WHERE high_alert = 1)`, [checkedBy, patientId, before]);
    return r;
}
/**
 * The body a pharmacy PC queues for later replay: the second pharmacist's password is never stored (it was checked
 * here; the main server does not check replayed work again, it records the username).
 */
export function scrubSafetyBody(body) {
    // also a controlled-medicine count's witness (modules/records): checked here, recorded by username on replay
    if (!body.includes("\"checker\"") && !body.includes("\"witness\"") && !body.includes("\"senior\""))
        return body;
    try {
        const j = JSON.parse(body);
        let changed = false;
        for (const c of [j?.safety?.checker, j?.safety?.senior, j?.witness])
            if (c && typeof c === "object" && "password" in c) {
                delete c.password;
                changed = true;
            }
        return changed ? JSON.stringify(j) : body;
    }
    catch {
        return body;
    }
}
