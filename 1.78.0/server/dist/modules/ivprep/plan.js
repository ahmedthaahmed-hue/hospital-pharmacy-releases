// The arithmetic of a preparation, against the hospital's approved card. No figure here is the system's own: without an
// approved card nothing is compared, and the worksheet says so.
import { convert } from "../../core/safety.js";
/** A volume to measure: 2 decimals from half a millilitre up, 3 below, and never rounded away to nothing. */
export function roundMl(v) {
    const p = v >= 0.5 ? 100 : 1000, r = Math.round(v * p) / p;
    return r > 0 ? r : v;
}
const round = (v) => Number(v.toPrecision(6));
export function planOf(card, i) {
    const out = { drawMl: null, vials: null, conc: null, concUnit: null, hours: null, findings: [] };
    const amount = i.doseAmount != null && i.doseAmount > 0 ? i.doseAmount : null;
    if (!card) {
        if (amount != null && i.finalMl) {
            out.conc = round(amount / i.finalMl);
            out.concUnit = i.doseUnit;
        }
        return out;
    }
    out.hours = i.storage === "room" ? card.roomHours : card.fridgeHours;
    // the dose in the unit of the card's vial
    const same = !!card.vialUnit && !!i.doseUnit && i.doseUnit.trim().toLowerCase() === card.vialUnit.trim().toLowerCase();
    const dose = amount == null || !card.vialUnit || !i.doseUnit ? null : same ? amount : convert(amount, i.doseUnit, card.vialUnit);
    if (amount != null && dose == null)
        out.findings.push({ code: "unit", outside: false, text: card.vialUnit ? `The dose is not in ${card.vialUnit}, the card's unit: the volume and the concentration were not worked out` : "The card does not say how much drug a vial holds: the volume and the concentration were not worked out" });
    if (dose != null && card.vialAmount) {
        out.vials = round(dose / card.vialAmount);
        if (card.vialMl)
            out.drawMl = roundMl((dose / card.vialAmount) * card.vialMl);
    }
    if (dose != null && i.finalMl) {
        out.conc = round(dose / i.finalMl);
        out.concUnit = card.vialUnit;
    }
    const limited = card.concMin != null || card.concMax != null;
    if (limited && out.conc == null && dose != null)
        out.findings.push({ code: "no_volume", outside: false, text: "Without the final volume the concentration was not checked against the card" });
    const eps = 1e-6;
    if (out.vials != null && i.qty != null && i.qty > 0) {
        const need = round(out.vials * (i.bags ?? 1));
        if (i.qty < need * (1 - eps) || i.qty >= need + 1)
            out.findings.push({ code: "qty", outside: false, text: `By the card the dose takes ${need} vials for all of it, and ${i.qty} are written: check the dose and the quantity` });
    }
    if (out.conc != null && card.concMax != null && out.conc > card.concMax * (1 + eps))
        out.findings.push({ code: "conc_high", outside: true, text: `Too concentrated: ${out.conc} ${card.vialUnit}/mL, and the card allows at most ${card.concMax}` });
    if (out.conc != null && card.concMin != null && out.conc < card.concMin * (1 - eps))
        out.findings.push({ code: "conc_low", outside: true, text: `Too dilute: ${out.conc} ${card.vialUnit}/mL, and the card asks for at least ${card.concMin}` });
    const dil = i.diluent && (i.diluent.itemId || i.diluent.name?.trim()) ? i.diluent : null;
    if (dil && card.diluents.length) {
        const n = (s) => (s ?? "").trim().toLowerCase();
        if (!card.diluents.some((x) => (x.itemId && x.itemId === dil.itemId) || (n(x.name) !== "" && n(x.name) === n(dil.name))))
            out.findings.push({ code: "diluent", outside: true, text: `This diluent is not on the card: it allows ${card.diluents.map((x) => x.name).join(", ")}` });
    }
    return out;
}
