// (1.74) The starter knowledge pack and each item's drug group (docs/SAFETY.md → Starter knowledge pack).
//
// A new hospital had no clinical content at all: no interaction rule, no dose limit, no allergy group. The pack
// (server/src/knowledge/starter-pack.json, versioned, with a checksum, shipped inside the signed release) holds
// conservative starter content: an ingredient vocabulary (English INN → the catalogue's Arabic and English spellings,
// each in pharmacological groups, ATC-style), allergy groups with cross-sensitivity, interaction pairs by ingredient and
// by group, therapeutic-duplication groups, adult maximum doses, (1.75) limits by age and by kidney function, the ISMP high-alert classes and pregnancy and
// breastfeeding cautions.
//
// Nothing in it acts until the hospital approves it: a pharmacist with "Maintain clinical safety rules" approves it on
// the Safety screen, all at once, by section or one by one. Approved entries are copied into the hospital's own tables
// (interactions into interaction_rules, the rest into knowledge_rules) and from then on are the hospital's rules: they
// can be edited and switched off. A later pack shows only what changed (each entry carries a hash of its content). The
// hospital's own rules always win: an interaction rule the hospital wrote (or edited) for a pair of items silences the
// pack's for that pair; an item's own dose limits and high-alert flag come before the pack's.
//
// Items get their ingredient (INN) and group by matching their active ingredient against the vocabulary, the same
// spelling folds as the safety checks (core/safety.ts: Arabic letters written several ways, doubled letters, ة / ه),
// then a looser "close spelling" (vowels dropped, غ / ج): suggestions a pharmacist confirms on the Safety screen.
import { createHash } from "node:crypto";
import packFile from "../knowledge/starter-pack.json" with { type: "json" };
/** The checksum a pack's content has: sha256 of its JSON, as the file stores it. */
export const packChecksum = (content) => "sha256:" + createHash("sha256").update(JSON.stringify(content)).digest("hex");
const PACK = packFile;
/** The pack shipped with this release, and whether its checksum is right (a damaged file proposes nothing). */
export function shippedPack() {
    return { pack: PACK, ok: PACK.format === 1 && packChecksum(PACK.content) === PACK.checksum };
}
// ---- spelling
/** Names compared: NFKC, lower case, Arabic letters written several ways folded, a doubled letter written once (as core/safety.ts). */
/** (1.75) A group's name inside a sentence: "Proton pump inhibitors" in small letters, "NSAIDs" and "Vitamin K" as they are. */
export const inSentence = (name) => name.split(" ").map((w) => (/^[A-Z]$|[A-Z].*[A-Z]/.test(w) ? w : w.toLowerCase())).join(" ");
export const foldName = (s) => (s ?? "").normalize("NFKC").toLowerCase()
    .replace(/[\u064B-\u065F\u0670\u0640]/g, "").replace(/[أإآٱ]/g, "ا").replace(/ة/g, "ه").replace(/[ىی]/g, "ي").replace(/ک/g, "ك").replace(/پ/g, "ب")
    .replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim().replace(/(.)\1+/gu, "$1");
/**
 * A looser key for spellings that differ in their vowels ("سالبوتامول" / "سالبيوتامول", "تورساميد" / "تورسيميد") or in
 * a letter written two ways (غ / ج, ث / ت, ذ / د): only to suggest an ingredient, marked "close spelling" for a
 * pharmacist to check.
 */
export const skeleton = (s) => {
    const f = foldName(s).replace(/[\s.]/g, "").replace(/غ/g, "ج").replace(/ث/g, "ت").replace(/ذ/g, "د").replace(/ظ/g, "ض").replace(/ه$/u, "");
    return /[\u0600-\u06ff]/.test(f) ? f.charAt(0) + f.slice(1).replace(/[اويءئؤ]/g, "") : f.replace(/(?!^)[aeiouy]/g, "").replace(/ph/g, "f");
};
export function buildVocab(groups, ingredients) {
    const g = new Map(groups.map((x) => [x.key, x]));
    const up = (key, seen = new Set()) => {
        if (seen.has(key))
            return seen;
        seen.add(key);
        for (const p of g.get(key)?.parents ?? [])
            up(p, seen);
        return seen;
    };
    const ing = new Map(ingredients.map((x) => [x.inn, x]));
    const innGroups = new Map();
    for (const i of ingredients) {
        const s = new Set();
        for (const k of i.groups)
            for (const x of up(k))
                s.add(x);
        innGroups.set(i.inn, s);
    }
    const names = new Map(), skeletons = new Map();
    const put = (m, k, c) => {
        if (!k)
            return;
        const l = m.get(k) ?? [];
        if (!l.some((x) => x.inn === c.inn && x.group === c.group))
            l.push(c);
        m.set(k, l);
    };
    const putSk = (n, c) => {
        const k = skeleton(n);
        if (!k)
            return;
        const l = skeletons.get(k) ?? [];
        const had = l.find((x) => x.inn === c.inn && x.group === c.group);
        if (had)
            had.len.push(foldName(n).length);
        else
            l.push({ ...c, len: [foldName(n).length] });
        skeletons.set(k, l);
    };
    for (const i of ingredients)
        for (const n of [i.inn, ...i.names]) {
            put(names, foldName(n), { inn: i.inn });
            putSk(n, { inn: i.inn });
        }
    for (const x of groups)
        for (const n of [x.key.replace(/_/g, " "), x.name, x.ar, ...(x.aliases ?? [])]) {
            put(names, foldName(n), { group: x.key });
            if (foldName(n).length >= 5)
                putSk(n, { group: x.key });
        }
    return { groups: g, ingredients: ing, innGroups, names, skeletons };
}
/** The ingredient or group a text names ("بنسلين", "Penicillin", "أموكسيسيلين"), if one and only one. */
export function resolveName(v, text, loose = false) {
    // (1.75) "فيتامين ب12", "ب6": the number is part of the name, not a strength
    const whole = foldName(text), named = whole.length >= 2 && /\d$/.test(whole) ? v.names.get(whole) : undefined;
    if (named?.length === 1)
        return named[0];
    const f = whole.replace(/\s*\d[\d.,]*\s*(%|[a-zµμ\u0600-\u06ff]{0,6})?\s*$/u, "").trim();
    if (f.length < 3)
        return null;
    const exact = v.names.get(f);
    if (exact?.length === 1)
        return exact[0];
    if (exact && exact.length > 1)
        return exact.find((c) => c.inn) ?? exact[0];
    // "penicillins", "البنسلين": a plural or the article
    for (const t of [f.replace(/s$/, ""), f.replace(/^ال/, ""), f.replace(/ات$/, ""), f.replace(/^ال/, "").replace(/ات$/, "")]) {
        const c = t !== f ? v.names.get(t) : undefined;
        if (c?.length)
            return c[0];
    }
    if (!loose)
        return null;
    const sk = v.skeletons.get(skeleton(f));
    if (sk?.length !== 1 || skeleton(f).length < 4 || !sk[0].len.some((n) => Math.abs(n - f.length) <= 1))
        return null;
    return { ...(sk[0].inn ? { inn: sk[0].inn } : { group: sk[0].group }), close: true };
}
/** INNs written together ("amoxicillin + clavulanic acid"). */
export const splitInn = (s) => (s ?? "").split(/\s*\+\s*/).map((x) => x.trim().toLowerCase()).filter(Boolean);
/** Every group an item is in: its INNs' groups, and the group a pharmacist gave it, with their parent groups. */
export function itemGroups(v, inn, drugGroup) {
    const out = new Set();
    for (const i of splitInn(inn))
        for (const g of v?.innGroups.get(i) ?? [])
            out.add(g);
    const up = (k) => { if (out.has(k) && k !== drugGroup)
        return; out.add(k); for (const p of v?.groups.get(k)?.parents ?? [])
        up(p); };
    if (drugGroup)
        up(drugGroup);
    return out;
}
/** Whether an item (its INNs and groups) is on a side of a rule. */
export const onSide = (s, inns, groups) => (s.inn ? inns.includes(s.inn) : !!s.group && groups.has(s.group));
/** The item's pharmacological group: that of its main ingredient (an inhibitor given with it, clavulanic acid, is not). */
export function mainGroup(v, inns) {
    const main = inns.map((i) => v.ingredients.get(i)).filter((x) => !!x);
    const pick = main.find((x) => !x.adjunct && x.groups.length) ?? main.find((x) => x.groups.length);
    return pick?.groups[0] ?? null;
}
export function suggestItem(v, i) {
    // a strength written in the ingredient ("فنتانيل 100مكجم/ 2مل") is not an ingredient
    const parts = (i.active_ingredient ?? "").split(/\s*(?:\+|,|\/|&|،|\s-\s|\sو\s|\band\b)\s*/).map((x) => x.trim())
        .filter((x) => x.length > 1 && !/^[\d.,٠-٩]+\s*[^\s\d]{0,6}$/u.test(x));
    const inns = [], unknown = [];
    let close = false;
    const add = (inn) => { if (!inns.includes(inn))
        inns.push(inn); };
    for (const p of parts) {
        let c = resolveName(v, p);
        // "إيميبينيم سيلاستاتين", "سيفوبيرازون سالباكتام": two ingredients written with a space, or with hyphens
        if (!c?.inn && foldName(p).includes(" ")) {
            const words = foldName(p).split(" ").map((w) => resolveName(v, w, true)).filter((x) => x?.inn);
            if (words.length >= 2) {
                for (const w of words) {
                    add(w.inn);
                    if (w.close)
                        close = true;
                }
                continue;
            }
        }
        if (!c?.inn) {
            const l = resolveName(v, p, true);
            if (l?.inn)
                c = l;
        }
        if (c?.inn) {
            add(c.inn);
            if (c.close)
                close = true;
        }
        else
            unknown.push(p);
    }
    let fromName = false;
    if (!parts.length) {
        for (const n of [i.name, i.selection_name])
            for (const w of foldName(n).split(/[\s/()-]+/)) {
                const c = w.length >= 5 ? resolveName(v, w) : null;
                if (c?.inn) {
                    add(c.inn);
                    fromName = true;
                }
            }
    }
    return { inns, group: mainGroup(v, inns), unknown, close, fromName };
}
/** The words of an entry that have an Arabic, in pairs. */
export function arabicOf(x) {
    const own = ["reason", "action", "note"].filter((f) => x[f] && x[f + "Ar"]).map((f) => [x[f], x[f + "Ar"]]);
    return [...own, ...[...(x.cross ?? []), ...(x.bands ?? [])].flatMap(arabicOf)];
}
/** The approved dose limit for an ingredient: its own, or that of a group it is in. */
export const doseLimitOf = (k, inn) => k.doses.get(inn) ?? [...(k.vocab.innGroups.get(inn) ?? [])].map((g) => k.doses.get(`group:${g}`)).find(Boolean);
const cache = new WeakMap();
/** The approved, switched-on knowledge of this database (null when none was ever approved). */
export function knowledge(d) {
    if (!d.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'knowledge_rules'"))
        return null;
    const s = d.get(`SELECT COUNT(*) || ':' || IFNULL(MAX(updated_at), '') || ':' || IFNULL(SUM(id * active), 0) || ':' || IFNULL(SUM(LENGTH(data)), 0) s FROM knowledge_rules`).s;
    const hit = cache.get(d);
    if (hit && hit.stamp === s)
        return hit.k;
    const rows = d.all("SELECT id, section, data FROM knowledge_rules WHERE active = 1 ORDER BY id");
    let k = null;
    if (rows.length) {
        const of = (sec) => rows.filter((r) => r.section === sec).map((r) => ({ ...JSON.parse(r.data), id: r.id }));
        k = { vocab: buildVocab(of("group"), of("ingredient")), allergy: of("allergy"), duplicates: of("duplicate"),
            doses: new Map(of("dose").map((x) => [x.inn ?? `group:${x.group}`, x])), high: of("high_alert"), pregnancy: of("pregnancy"),
            age: of("age"), renal: new Map(of("renal").map((x) => [x.inn, x])),
            arabic: new Map(rows.filter((r) => r.data.includes('Ar":')).flatMap((r) => arabicOf(JSON.parse(r.data)))) };
    }
    cache.set(d, { stamp: s, k });
    return k;
}
// ---- forms and routes (the route check)
/** An item's form, from its form, unit and names: oral, parenteral, or neither / unknown. */
export function formKind(i) {
    const t = foldName([i.form, i.unit, i.name, i.selection_name].filter(Boolean).join(" "));
    const parenteral = /امبول|امبولات|فيال|حقن|سرنج|محلول وريدي|وريد|\b(amp|ampoule|vial|inj|injection|infusion|syringe|iv)\b/.test(t);
    const oral = /اقراص|قرص|كبسول|شراب|معلق|فوار|اكياس|\b(tab|tabs|tablet|tablets|cap|caps|capsule|syrup|susp|suspension|sachet|oral)\b/.test(t);
    return parenteral && !oral ? "parenteral" : oral && !parenteral ? "oral" : null;
}
/**
 * (1.75) A form used where it is put (a cream, an ointment, a gel, eye or ear drops): little of it reaches the blood, so the
 * pack's rules about swallowed and injected medicines are notes for it, not alarms (gentamicin cream beside furosemide,
 * moxifloxacin eye drops beside ondansetron). The exceptions reach the blood enough to matter and keep the full rules:
 * miconazole (warfarin), timolol (beta-blocker eye drops), the nitrates and the opioids. Inhalers, sprays, patches and
 * suppositories are not local.
 */
const NOT_LOCAL = new Set(["miconazole", "timolol", "testosterone", "estradiol"]);
export function localForm(i) {
    if (i._inns?.some((x) => NOT_LOCAL.has(x)) || i._groups?.has("nitrates") || i._groups?.has("opioids") || formKind(i))
        return false;
    const kind = foldName([i.form, i.unit].filter(Boolean).join(" ")), names = foldName([i.name, i.selection_name].filter(Boolean).join(" ")), cls = foldName(i.class);
    if (/بخاخ|باتش|لصقه|لبوس|spray|inhal|patch|supp/.test(`${kind} ${names}`) || /فم|شرجي|\b(oral|rectal|mouth)\b/.test(names))
        return false;
    return /كريم|مرهم|دهان|غسول|قطره|(^|[\s-])جل(?=$|[\s-])|\b(cream|ointment|oint|lotion|gel|eye drops?|ear drops?)\b/.test(`${kind} ${names}`)
        || /مستح?ج?ضرات (العين|الجلد|الاذن)/.test(cls);
}
/** A route as written: by mouth (or a feeding tube), an injection, into the spine, or something else. */
export function routeKind(route) {
    const t = foldName(route);
    if (!t)
        return null;
    if (/نخاع|شوكي|intrathecal|epidural|\bit\b|فوق الجافيه|حول الجافيه/.test(t))
        return "neuraxial";
    if (/رايل|انبوب|tube|\bngt?\b|peg/.test(t))
        return "enteral";
    if (/وريد|عضل|تحت الجلد|حقن|\b(iv|im|sc|sq|ivp|intravenous|intramuscular|subcutaneous|injection)\b/.test(t))
        return "parenteral";
    if (/فم|بلع|تحت اللسان|\b(po|oral|by mouth|sl|sublingual)\b/.test(t))
        return "oral";
    return null;
}
/** The sections approved together on the screen: the vocabulary is the groups and ingredients. */
export const SECTION_OF = { group: "vocabulary", ingredient: "vocabulary", allergy: "allergy", interaction: "interaction",
    duplicate: "duplicate", dose: "dose", high_alert: "high_alert", pregnancy: "pregnancy", age: "age", renal: "renal" };
/** The sections in the order they are shown. */
export const SECTIONS = ["vocabulary", "allergy", "interaction", "duplicate", "dose", "age", "renal", "high_alert", "pregnancy"];
const hashOf = (x) => createHash("sha256").update(JSON.stringify(x)).digest("hex").slice(0, 16);
export function packEntries(p) {
    const c = p.content;
    const e = (section, key, data) => ({ section, key, data, hash: hashOf(data) });
    return [
        ...c.groups.map((x) => e("group", `group:${x.key}`, x)), ...c.ingredients.map((x) => e("ingredient", `inn:${x.inn}`, x)),
        ...c.allergyGroups.map((x) => e("allergy", x.key, x)), ...c.interactions.map((x) => e("interaction", `x:${x.key}`, x)),
        ...c.duplicates.map((x) => e("duplicate", x.key, x)), ...c.doseLimits.map((x) => e("dose", x.key, x)),
        ...c.highAlert.map((x) => e("high_alert", x.key, x)), ...c.pregnancy.map((x) => e("pregnancy", x.key, x)),
        ...(c.ageRules ?? []).map((x) => e("age", x.key, x)), ...(c.renalRules ?? []).map((x) => e("renal", x.key, x)),
    ];
}
/** Limits in words: "500 mg a dose, 20 mg/kg a day". */
const limitWords = (d) => [d.maxSingle != null && `${d.maxSingle} ${d.unit} a dose`, d.maxDaily != null && `${d.maxDaily} ${d.unit} a day`,
    d.maxSinglePerKg != null && `${d.maxSinglePerKg} ${d.unit}/kg a dose`, d.maxDailyPerKg != null && `${d.maxDailyPerKg} ${d.unit}/kg a day`].filter(Boolean).join(", ");
/** An age rule's age in words: "under 8 years", "newborns up to 28 days", "from 65 years". */
export const ageWords = (d) => d.belowDays != null ? `newborns up to ${d.belowDays - 1} days`
    : d.belowMonths != null ? (d.belowMonths === 1 ? "under 1 month" : `under ${d.belowMonths} months`)
        : d.belowYears != null ? (d.belowYears === 1 ? "under 1 year" : `under ${d.belowYears} years`) : `from ${d.fromYears} years`;
/** An entry in a few English words, for the approval list (names of groups as the vocabulary has them). */
export function describe(v, e) {
    const g = (k) => v.groups.get(k)?.name ?? k;
    const s = (x) => (x.group ? g(x.group) : x.inn ?? "");
    const low = (k) => inSentence(g(k));
    const d = e.data;
    switch (e.section) {
        case "group": return `${d.name}${d.atc ? ` (${d.atc})` : ""}`;
        case "ingredient": return `${d.inn}${d.groups?.length ? ` — ${d.groups.map(g).join(", ")}` : ""}`;
        case "allergy": return `Allergy to ${low(d.group)}${d.cross?.length ? `; cross-sensitivity: ${d.cross.map((x) => low(x.group)).join(", ")}` : ""}`;
        case "interaction": return `${s(d.a)} with ${s(d.b)}`;
        case "duplicate": return `Two ${low(d.group)}`;
        case "dose": return `${s(d)}: ${[limitWords(d), d.oralEveryHours && `by mouth no more often than every ${d.oralEveryHours} hours`].filter(Boolean).join(", ")}`;
        case "age": return `${s(d)}${d.with ? ` with ${s(d.with)}` : ""}, ${ageWords(d)}${limitWords(d) ? `: at most ${limitWords(d)}` : ""}`;
        case "renal": return `${d.inn}: ${d.bands.map((b) => `below ${b.below} mL/min ${b.do === "limit" ? `at most ${limitWords(b)}` : b.do === "avoid" ? "avoid" : "check the dose"}`).join("; ")}`;
        case "high_alert": return `${d.sides.map(s).join(", ")}${d.parenteralOnly ? " (injections)" : ""}`;
        case "pregnancy": return `${s(d)}: ${[d.pregnancy && `pregnancy (${d.pregnancy})`, d.breastfeeding && `breastfeeding (${d.breastfeeding})`].filter(Boolean).join(", ")}`;
    }
}
const AR_UNIT = { mg: "مجم", units: "وحدة", mcg: "ميكروجرام", g: "جم" };
const arLimits = (d) => {
    const u = AR_UNIT[d.unit] ?? d.unit;
    return [d.maxSingle != null && `${d.maxSingle} ${u} للجرعة`, d.maxDaily != null && `${d.maxDaily} ${u} في اليوم`,
        d.maxSinglePerKg != null && `${d.maxSinglePerKg} ${u}/كجم للجرعة`, d.maxDailyPerKg != null && `${d.maxDailyPerKg} ${u}/كجم في اليوم`].filter(Boolean).join("، ");
};
/** "سنتين", "8 سنوات", "18 سنة": the noun follows the number in Arabic. */
const arCount = (n, one, two, few, many) => (n === 1 ? one : n === 2 ? two : `${n} ${n <= 10 ? few : many}`);
const arAge = (d) => d.belowDays != null ? `حديثو الولادة حتى ${arCount(d.belowDays - 1, "يوم", "يومين", "أيام", "يوماً")}`
    : d.belowMonths != null ? `أقل من ${arCount(d.belowMonths, "شهر", "شهرين", "أشهر", "شهراً")}`
        : d.belowYears != null ? `أقل من ${arCount(d.belowYears, "سنة", "سنتين", "سنوات", "سنة")}` : `من عمر ${arCount(d.fromYears, "سنة", "سنتين", "سنوات", "سنة")}`;
/** (1.76) describe() in Arabic, for the Arabic interface: the names are the vocabulary's own (its Arabic group names and spellings). */
export function describeAr(v, e) {
    const g = (k) => v.groups.get(k)?.ar || v.groups.get(k)?.name || k;
    const inn = (k) => v.ingredients.get(k)?.names?.find((n) => /[\u0600-\u06ff]/.test(n)) ?? k;
    const s = (x) => (x.group ? g(x.group) : x.inn ? inn(x.inn) : "");
    const d = e.data;
    const danger = (l) => (l === "critical" ? "خطر" : "تحذير");
    switch (e.section) {
        case "group": return `${g(d.key)}${d.atc ? ` (${d.atc})` : ""}`;
        case "ingredient": return `${inn(d.inn)}${d.groups?.length ? ` — ${d.groups.map(g).join("، ")}` : ""}`;
        case "allergy": return `حساسية من ${g(d.group)}${d.cross?.length ? `؛ حساسية متقاطعة: ${d.cross.map((x) => g(x.group)).join("، ")}` : ""}`;
        case "interaction": return `${s(d.a)} مع ${s(d.b)}`;
        case "duplicate": return `دواءان من مجموعة: ${g(d.group)}`;
        case "dose": return `${s(d)}: ${[arLimits(d), d.oralEveryHours && `بالفم كل ${d.oralEveryHours} ساعة على الأقل`].filter(Boolean).join("، ")}`;
        case "age": return `${s(d)}${d.with ? ` مع ${s(d.with)}` : ""}، ${arAge(d)}${arLimits(d) ? `: بحد أقصى ${arLimits(d)}` : ""}`;
        case "renal": return `${inn(d.inn)}: ${d.bands.map((b) => `أقل من ${b.below} مل/دقيقة ${b.do === "limit" ? `بحد أقصى ${arLimits(b)}` : b.do === "avoid" ? "تجنّبه" : "راجع الجرعة"}`).join("؛ ")}`;
        case "high_alert": return `${d.sides.map(s).join("، ")}${d.parenteralOnly ? " (الحقن)" : ""}`;
        case "pregnancy": return `${s(d)}: ${[d.pregnancy && `الحمل (${danger(d.pregnancy)})`, d.breastfeeding && `الرضاعة (${danger(d.breastfeeding)})`].filter(Boolean).join("، ")}`;
    }
}
/** (1.76) The Arabic of every rule the hospital holds, on or off, by its English: the alert log also shows alerts of rules since switched off. */
export function heldArabic(d) {
    const out = new Map();
    for (const r of d.all("SELECT data FROM knowledge_rules WHERE data LIKE '%Ar\":%'"))
        for (const [en, ar] of arabicOf(JSON.parse(r.data)))
            out.set(en, ar);
    for (const r of d.all("SELECT message, advice, message_ar, advice_ar FROM interaction_rules WHERE message_ar IS NOT NULL OR advice_ar IS NOT NULL")) {
        if (r.message_ar)
            out.set(r.message, r.message_ar);
        if (r.advice && r.advice_ar)
            out.set(r.advice, r.advice_ar);
    }
    return out;
}
/** The Arabic for the rule words found in a text (web i18n inUi), or undefined when it holds none. */
export function arabicIn(words, ...texts) {
    const said = [...words].filter(([en]) => texts.some((t) => t?.includes(en)));
    return said.length ? Object.fromEntries(said) : undefined;
}
/** What the hospital holds of the pack's entries (approved before), by section and key. */
function held(d) {
    const out = new Map();
    for (const r of d.all("SELECT id, section, pack_key, pack_hash, pack_version, active, edited, data FROM knowledge_rules WHERE pack_key IS NOT NULL"))
        out.set(`${r.section}|${r.pack_key}`, { id: r.id, key: r.pack_key, hash: r.pack_hash, version: r.pack_version, active: r.active, edited: r.edited, data: JSON.parse(r.data) });
    for (const r of d.all(`SELECT id, pack_key, pack_hash, pack_version, active, edited, a_kind, a_value, b_kind, b_value, severity, message, advice, message_ar, advice_ar
                              FROM interaction_rules WHERE pack_key IS NOT NULL`))
        out.set(`interaction|${r.pack_key}`, { id: r.id, key: r.pack_key, hash: r.pack_hash, version: r.pack_version, active: r.active, edited: r.edited,
            data: { a: { [r.a_kind === "group" ? "group" : "inn"]: r.a_value }, b: { [r.b_kind === "group" ? "group" : "inn"]: r.b_value }, severity: r.severity, reason: r.message, action: r.advice,
                ...(r.message_ar ? { reasonAr: r.message_ar } : {}), ...(r.advice_ar ? { actionAr: r.advice_ar } : {}) } });
    return out;
}
const levelOf = (e) => e.section === "interaction" ? e.data.severity : e.section === "duplicate" ? e.data.level
    : e.section === "pregnancy" ? (e.data.pregnancy ?? e.data.breastfeeding) : e.section === "allergy" ? "critical" : e.section === "dose" ? e.data.severity ?? "critical"
        : e.section === "age" ? e.data.level : e.section === "renal" ? (e.data.bands.some((b) => b.do === "avoid") ? "critical" : "warning") : e.section === "high_alert" ? "warning" : null;
/** An entry without its Arabic, its keys in order: two of them alike say and do the same. */
const plainOf = (x) => JSON.stringify(x, (k, v) => /Ar$/.test(k) ? undefined
    : v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v);
/** The same without its source: naming the publication behind a figure changes nothing the rule does. */
const checkOf = (x) => plainOf(x && typeof x === "object" ? { ...x, source: undefined } : x);
/** An entry's data as held() gives it back (an interaction's row keeps no key and no source). */
const entryAsHeld = (e) => (e.section === "interaction" ? { ...e.data, key: undefined, source: undefined } : e.data);
/** What the pack proposes that the hospital has not decided yet: new entries, changed ones and ones the pack dropped. */
export function proposals(d, p = PACK) {
    return undecided(d, p, new Set(d.all("SELECT section || '|' || pack_key || '|' || pack_hash k FROM knowledge_decisions WHERE decision = 'declined'").map((r) => r.k)));
}
/** (1.75) What was declined of this pack: it would be proposed again if the decision were taken back (reconsider). */
export function declinedProposals(d, p = PACK) {
    const open = new Set(proposals(d, p).map((x) => `${x.section}|${x.key}`));
    return undecided(d, p, new Set()).filter((x) => !open.has(`${x.section}|${x.key}`));
}
/** Takes declines back, so the entries wait for a decision again: one pressed by mistake was gone until a later pack. */
export function reconsider(d, p, groups) {
    const back = declinedProposals(d, p).filter((x) => !groups || groups.includes(x.group));
    d.tx(() => { for (const x of back)
        d.run("DELETE FROM knowledge_decisions WHERE section = ? AND pack_key = ? AND pack_hash = ? AND decision = 'declined'", [x.section, x.key, x.hash]); });
    return { again: back.length };
}
function undecided(d, p, declined) {
    const h = held(d);
    const v = buildVocab(p.content.groups, p.content.ingredients);
    const out = [];
    const entries = packEntries(p);
    const inPack = new Set(entries.map((e) => `${e.section}|${e.key}`));
    for (const e of entries) {
        const mine = h.get(`${e.section}|${e.key}`);
        if (mine?.hash === e.hash || declined.has(`${e.section}|${e.key}|${e.hash}`))
            continue;
        out.push({ section: e.section, group: SECTION_OF[e.section], key: e.key, hash: e.hash, change: mine ? "changed" : "new", title: describe(v, e), titleAr: describeAr(v, e), data: e.data,
            ...(mine ? { was: mine.data, edited: !!mine.edited, ...(plainOf(entryAsHeld(e)) === plainOf(mine.data) ? { arabicOnly: true } : checkOf(entryAsHeld(e)) === checkOf(mine.data) ? { sameCheck: true } : {}) } : {}), level: levelOf(e), reason: e.data.reason ?? null, action: e.data.action ?? null });
    }
    for (const [k, mine] of h) {
        const [section] = k.split("|");
        if (inPack.has(k) || !mine.active || declined.has(`${k}|removed`))
            continue;
        const e = { section, key: mine.key, data: mine.data, hash: "removed" };
        out.push({ section, group: SECTION_OF[section], key: mine.key, hash: "removed", change: "removed", title: describe(v, e), titleAr: describeAr(v, e), data: mine.data, edited: !!mine.edited,
            level: levelOf(e), reason: mine.data.reason ?? null, action: mine.data.action ?? null });
    }
    return out;
}
/**
 * Approves or declines proposals (those of the given sections, or keys; every one when neither is given). Approving a
 * rule's section approves the vocabulary waiting too: the rules are written in its groups and ingredients. A rule the
 * hospital edited is not replaced by the pack's new version unless that key is named (its edit wins).
 */
export function decide(d, p, who, at, o) {
    const all = proposals(d, p);
    const named = (x) => (o.keys ? o.keys.includes(`${x.section}|${x.key}`) : o.groups ? o.groups.includes(x.group) : true);
    let pick = all.filter(named);
    if (o.decision === "approve" && pick.some((x) => x.group !== "vocabulary"))
        pick = [...new Set([...pick, ...all.filter((x) => x.group === "vocabulary" && x.change !== "removed")])];
    const res = { approved: 0, declined: 0, kept: 0 };
    d.tx(() => {
        for (const x of pick) {
            if (o.decision === "decline") {
                d.run(`INSERT OR REPLACE INTO knowledge_decisions(section, pack_key, pack_hash, pack_version, decision, decided_by, decided_at) VALUES (?,?,?,?, 'declined', ?, ?)`, [x.section, x.key, x.hash, p.version, who, at]);
                res.declined++;
                continue;
            }
            // the hospital's edit wins over a bulk approval of the pack's new version
            if (x.change === "changed" && x.edited && !o.keys?.includes(`${x.section}|${x.key}`)) {
                res.kept++;
                continue;
            }
            apply(d, p, x, who, at);
            d.run(`INSERT OR REPLACE INTO knowledge_decisions(section, pack_key, pack_hash, pack_version, decision, decided_by, decided_at) VALUES (?,?,?,?, 'approved', ?, ?)`, [x.section, x.key, x.hash, p.version, who, at]);
            res.approved++;
        }
    });
    return res;
}
function apply(d, p, x, who, at) {
    if (x.section === "interaction") {
        if (x.change === "removed") {
            d.run("UPDATE interaction_rules SET active = 0, updated_at = ? WHERE pack_key = ?", [at, x.key]);
            return;
        }
        const r = x.data;
        const kind = (s) => (s.group ? "group" : "ingredient");
        const val = (s) => s.group ?? s.inn;
        const cur = d.get("SELECT id FROM interaction_rules WHERE pack_key = ?", [x.key]);
        if (cur)
            d.run(`UPDATE interaction_rules SET a_kind=?, a_value=?, b_kind=?, b_value=?, severity=?, message=?, advice=?, message_ar=?, advice_ar=?, active=1, pack_hash=?, pack_version=?, edited=0, updated_at=? WHERE id=?`, [kind(r.a), val(r.a), kind(r.b), val(r.b), r.severity, r.reason, r.action, r.reasonAr ?? null, r.actionAr ?? null, x.hash, p.version, at, cur.id]);
        else
            d.run(`INSERT INTO interaction_rules(a_kind, a_value, b_kind, b_value, severity, message, advice, message_ar, advice_ar, active, created_by, created_at, updated_at, pack_key, pack_hash, pack_version, edited)
      VALUES (?,?,?,?,?,?,?,?,?,1,?,?,?,?,?,?,0)`, [kind(r.a), val(r.a), kind(r.b), val(r.b), r.severity, r.reason, r.action, r.reasonAr ?? null, r.actionAr ?? null, who, at, at, x.key, x.hash, p.version]);
        return;
    }
    if (x.change === "removed") {
        d.run("UPDATE knowledge_rules SET active = 0, updated_at = ?, updated_by = ? WHERE section = ? AND pack_key = ?", [at, who, x.section, x.key]);
        return;
    }
    const cur = d.get("SELECT id FROM knowledge_rules WHERE section = ? AND pack_key = ?", [x.section, x.key]);
    if (cur)
        d.run("UPDATE knowledge_rules SET data = ?, pack_hash = ?, pack_version = ?, active = 1, edited = 0, updated_by = ?, updated_at = ? WHERE id = ?", [JSON.stringify(x.data), x.hash, p.version, who, at, cur.id]);
    else
        d.run(`INSERT INTO knowledge_rules(section, pack_key, pack_hash, pack_version, data, active, edited, updated_by, created_at, updated_at) VALUES (?,?,?,?,?,1,0,?,?,?)`, [x.section, x.key, x.hash, p.version, JSON.stringify(x.data), who, at, at]);
}
