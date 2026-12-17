/**
 * (1.67) Text folded for searching: what is typed matches however the name was spelt. Lower case, NFKC, no tashkeel
 * or tatweel, the Arabic letters written in more than one way folded together (أ إ آ ٱ → ا, ة → ه, ى → ي), Arabic-Indic
 * digits as 0-9, and no spaces ("عبد الله" finds "عبدالله"). Registered in SQLite as hps_fold(text) (db/index.ts), so
 * a search is `hps_fold(column) LIKE ?` with the typed text folded the same way. The web has the same (lib/fold.ts).
 */
export function fold(s) {
    return (s ?? "").normalize("NFKC").toLowerCase()
        .replace(/[\u064B-\u065F\u0670\u0640]/g, "").replace(/[أإآٱ]/g, "ا").replace(/ة/g, "ه").replace(/ى/g, "ي")
        .replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x660)).replace(/[\u06F0-\u06F9]/g, (d) => String(d.charCodeAt(0) - 0x6F0))
        .replace(/\s+/g, "");
}
/** A LIKE pattern for a typed search, folded: % and _ are literal. Use with `hps_fold(col) LIKE ? ESCAPE '\'`. */
export const foldLike = (s) => `%${fold(s).replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
/**
 * (1.74) Arabic-Indic and Persian digits as 0-9, nothing else changed: for IDs typed on an Arabic keyboard. A patient ID
 * typed as "٩٠٠٠٠٠٠١٧" was a different patient from 900000017 (no "already registered", a second record, a label
 * barcode of Arabic digits that no scanner finds).
 */
export function asciiDigits(s) {
    return s.replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x660)).replace(/[\u06F0-\u06F9]/g, (d) => String(d.charCodeAt(0) - 0x6F0));
}
