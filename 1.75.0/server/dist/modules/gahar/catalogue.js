import { buildVocab, formKind, mainGroup, shippedPack, splitInn, suggestItem } from "../../core/knowledge.js";
let packVocab = null;
export function vocabulary() {
    if (!packVocab) {
        const { pack } = shippedPack();
        packVocab = buildVocab(pack.content.groups, pack.content.ingredients);
    }
    return packVocab;
}
export const catalogue = (d, where = "1=1", params = []) => d.all(`SELECT id, name, selection_name, active_ingredient, strength, strength_unit, form, unit, class, type, active, high_alert, tall_man_name, lasa_group, controlled,
     ven, abx, abx_restricted, inn, drug_group, inn_confirmed_at, indications, side_effects, concentrated_electrolyte, unit_price
   FROM items WHERE TRIM(COALESCE(name, '')) <> '' AND name <> id AND ${where} ORDER BY name COLLATE NOCASE`, params);
const SUPPLY = /مستلزمات|خيوط|supplies|consumable|suture/i;
/** Supplies and sutures are not medicines: they are never asked for on the formulary. */
export const isSupply = (i) => [i.form, i.class, i.type].some((x) => SUPPLY.test(x ?? ""));
export function ingredientsOf(i) {
    const v = vocabulary();
    if (i.inn_confirmed_at && i.inn) {
        const inns = splitInn(i.inn);
        return { inns, confirmed: true, close: false, group: i.drug_group ?? mainGroup(v, inns) };
    }
    const s = suggestItem(v, i);
    // an ingredient it could not read makes the whole reading incomplete
    return { inns: s.unknown.length ? [] : s.inns, confirmed: false, close: s.close || s.fromName, group: i.drug_group ?? s.group };
}
const OTHER = { key: "other", atc: null, name: "Not in a group", ar: "بدون مجموعة" };
/** The therapeutic group an item is listed under: the pharmacological one, else the hospital's own class. */
export function groupOf(i, ing = ingredientsOf(i)) {
    const g = ing.group ? vocabulary().groups.get(ing.group) : undefined;
    if (g)
        return { key: g.key, atc: g.atc ?? null, name: g.name, ar: g.ar };
    const c = i.class?.trim();
    return c && c !== "-" ? { key: `class:${c}`, atc: null, name: c, ar: c } : OTHER;
}
/** Groups in ATC order, then the hospital's own classes by name, then the items in none. */
export const byGroup = (a, b) => Number(a.key === "other") - Number(b.key === "other") || Number(!a.atc) - Number(!b.atc)
    || (a.atc ?? "").localeCompare(b.atc ?? "") || a.name.localeCompare(b.name);
/** Injections that are concentrated electrolytes by their ingredient; a pharmacist decides (concentrated_electrolyte). */
const ELECTROLYTES = ["potassium chloride", "potassium phosphate", "magnesium sulfate"];
export function looksConcentrated(i, ing = ingredientsOf(i)) {
    if (formKind(i) !== "parenteral")
        return false;
    if (ing.inns.length === 1 && ELECTROLYTES.includes(ing.inns[0]))
        return true;
    // sodium chloride above 0.9 %, when the name says so
    if (ing.inns.length === 1 && ing.inns[0] === "sodium chloride") {
        const m = /(\d+(?:[.,]\d+)?)\s*%/.exec(`${i.name} ${i.selection_name ?? ""} ${i.strength ?? ""}${i.strength_unit ?? ""}`);
        return !!m && Number(m[1].replace(",", ".")) > 0.9;
    }
    return false;
}
