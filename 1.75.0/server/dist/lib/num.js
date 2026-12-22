// (1.74) Numbers as staff type them, on the server: the same rules as the screens (web/src/lib/num.ts, kept in step by
// num.test.ts). The Excel import reads quantities, prices and levels from cells as text, and must read "0,5", "٠٫٥" and
// "½" as a half, refuse "1,000" (a thousand, or one?) and never turn a blank into 0.
/** Arabic-Indic (٠١٢…) and Eastern Arabic-Indic (۰۱۲…) digits as 0-9, and the Arabic decimal sign "٫" as ".". */
export function asciiDigits(s) {
    return s
        .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
        .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
        .replace(/٫/g, ".");
}
const VULGAR = { "½": 0.5, "¼": 0.25, "¾": 0.75 };
const PLAIN = /^[+-]?(\d+\.?\d*|\.\d+)$/;
/**
 * A number as typed: "0.5", ".5", "0,5", "٠٫٥", "1.", "½", "1/2", "1 1/2" → the number; blank → NaN, like anything
 * that is not a number ("abc", "1e3", "0x10", "Infinity" — Number() took those three). Callers test `> 0` / `>= 0`
 * as before (NaN fails both). A comma is a decimal sign unless it could be a thousands sign: "1,000" and "1,250" are
 * refused (NaN, the box shows it is wrong) rather than read as 1 or 1250 — a quantity off by a thousand times either
 * way; "0,125" and "1,5" are read as decimals. The Arabic thousands sign "٬" is dropped ("١٬٢٠٠" is 1200).
 */
export function parseNum(text) {
    if (typeof text === "number")
        return Number.isFinite(text) ? text : NaN;
    if (text == null)
        return NaN;
    let t = asciiDigits(String(text)).replace(/٬/g, "").replace(/،/g, ",").replace(/[−–]/g, "-").trim();
    if (t === "")
        return NaN;
    // fractions: "½", "1½", "1 ½", "1/2", "1 1/2" (a whole number and a fraction under one)
    const v = /^(\d+)?\s*([½¼¾])$/.exec(t);
    if (v)
        return (v[1] ? Number(v[1]) : 0) + VULGAR[v[2]];
    const f = /^(?:(\d+)\s+)?(\d+)\s*\/\s*(\d+)$/.exec(t);
    if (f) {
        const num = Number(f[2]), den = Number(f[3]);
        if (!(den > 0) || (f[1] && num >= den))
            return NaN;
        return Math.round(((f[1] ? Number(f[1]) : 0) + num / den) * 1e6) / 1e6;
    }
    if (t.includes(",")) {
        const c = /^([+-]?)(\d*),(\d+)$/.exec(t);
        if (!c)
            return NaN; // "1,000.5", "1,2,3": not one number
        if (c[3].length === 3 && c[2] !== "" && Number(c[2]) !== 0)
            return NaN; // "1,000": a thousand, or one? ask again
        t = `${c[1]}${c[2]}.${c[3]}`;
    }
    return PLAIN.test(t) ? Number(t) : NaN;
}
/** As parseNum, but a blank cell is null (an optional number left empty). */
export function numOrNull(text) {
    return text == null || String(text).trim() === "" ? null : parseNum(text);
}
/**
 * A number from a spreadsheet cell: Excel keeps a computed number to 17 digits (0.1 + 0.2 is stored as
 * 0.30000000000000004), and shows 15. Read as Excel shows it, so a sum of halves is the number on the screen.
 */
export function cellNum(text) {
    const n = numOrNull(text);
    return n === null || !Number.isFinite(n) ? n : Number(n.toPrecision(15));
}
