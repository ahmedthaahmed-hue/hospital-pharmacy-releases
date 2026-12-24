// Serum creatinine, said once (1.78): the patient's record keeps it in µmol/L (patients.creatinine_umol, creatinine_at),
// the kidney dose checks and the calculators read it there. Lab results (modules/labs) take it in µmol/L or mg/dL.
import { bad } from "../lib/http.js";
/** µmol/L in one mg/dL of creatinine (its molar mass, 113.12 g/mol). */
export const CREATININE_PER_MGDL = 88.4;
export const CREATININE_UNITS = ["µmol/L", "mg/dL"];
/** Why this value in µmol/L cannot be right, or null (the mg/dL notice of 1.76). */
export function creatinineProblem(umol) {
    if (umol >= 10)
        return umol > 3000 ? "Serum creatinine looks wrong (at most 3000)" : null;
    return umol > 0 ? `Serum creatinine ${umol} looks like mg/dL. In µmol/L it is ${Math.round(umol * CREATININE_PER_MGDL)}: write that number.` : "Serum creatinine looks wrong (at least 10)";
}
/** A creatinine as typed in Lab results, in µmol/L; refused when its size says it was written in the other unit. */
export function creatinineToUmol(value, unit) {
    if (unit === "µmol/L") {
        if (value > 0 && value < 10)
            throw bad(`Serum creatinine ${value} looks like mg/dL: choose mg/dL as its unit, or write it in µmol/L`);
        const p = creatinineProblem(value);
        if (p)
            throw bad(p);
        return Math.round(value * 10) / 10;
    }
    if (!(value > 0))
        throw bad("Serum creatinine must be greater than zero");
    if (value > 20)
        throw bad(`Serum creatinine ${value} looks like µmol/L: choose µmol/L as its unit`);
    // (below 10 µmol/L is refused on the patient's record: the same here)
    const umol = Math.round(value * CREATININE_PER_MGDL * 10) / 10;
    if (umol < 10)
        throw bad(`Serum creatinine ${value} mg/dL is too low to be right: check the result`);
    return umol;
}
