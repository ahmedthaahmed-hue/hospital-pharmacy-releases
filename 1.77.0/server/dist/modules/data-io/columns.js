// (1.74) What each Excel import reads (Admin → Import & export, docs/SUPPLY.md → Getting data in and out). The screen
// builds each kind's template from this list (the heading in English and Arabic, one example row, and a notes sheet with
// each column's hint), so the template and the import never disagree. A heading in a hospital's own file is matched
// by any of its names, in either language, ignoring case, spaces and Arabic spelling variants (lib/fold.ts).
import { fold } from "../../lib/fold.js";
export const IMPORT_KINDS_LIST = ["items", "departments", "users", "stock"];
const PHARMACY_ALSO = ["pharmacy", "location", "store", "pharmacy name", "الصيدليه", "المخزن", "المكان"];
export const IMPORT_KINDS = {
    items: {
        title: "Drug catalogue", perm: "items", sheet: "Catalogue",
        match: "A row changes the item with its item no., else the item with its barcode, else the item with exactly its name; otherwise it adds a new item.",
        columns: [
            { key: "itemNo", en: "Item no.", ar: "رقم الصنف", also: ["item no", "item number", "item code", "code", "id", "كود", "كود الصنف", "الكود"],
                hint: "The item's number or code (A00012). Leave it empty for a new item: it gets the next free number.", example: null },
            { key: "barcode", en: "Barcode", ar: "الباركود", also: ["gtin", "ean", "barcode no", "باركود"],
                hint: "The pack's barcode (GTIN). It is linked to the item, so a scan finds it.", example: "6221234567890" },
            { key: "name", en: "Name", ar: "الاسم", also: ["item name", "drug name", "trade name", "item", "اسم الصنف", "الاسم التجاري", "الصنف"], required: "new",
                hint: "The item's name as the pharmacy writes it.", example: "Panadol 500 mg" },
            { key: "arabicName", en: "Arabic name", ar: "الاسم بالعربي", also: ["arabic", "name in arabic", "الاسم العربي", "اسم العرض", "selection name"],
                hint: "The name in the order lists and on the labels. Empty: the name is used.", example: "بنادول ٥٠٠ مجم - اقراص" },
            { key: "ingredient", en: "Active ingredient", ar: "المادة الفعالة", also: ["generic", "generic name", "ingredient", "الاسم العلمي"],
                hint: "What the allergy and duplicate checks compare.", example: "باراسيتامول" },
            { key: "form", en: "Form", ar: "الشكل الصيدلي", also: ["dosage form", "الشكل"], hint: "Tablets, vial, syrup…", example: "اقراص" },
            { key: "strength", en: "Strength", ar: "التركيز", also: ["conc", "concentration", "التركيز - الحجم"], hint: "The number: 500, 1, 5/5.", example: "500" },
            { key: "strengthUnit", en: "Strength unit", ar: "وحدة التركيز", also: ["conc unit", "unit of strength"], hint: "mg, g, ml…", example: "مجم" },
            { key: "unit", en: "Unit", ar: "الوحدة", also: ["dispensing unit", "وحده الصرف", "وحدة الصرف"], hint: "What one is counted in when it is dispensed: قرص, أمبول, فيال.", example: "قرص" },
            { key: "packSize", en: "Pack size", ar: "عدد الوحدات في العبوة", also: ["units per pack", "pack", "العبوة", "عدد العبوة"],
                hint: "How many units one pack holds (a box of 20 tablets: 20).", example: 20 },
            { key: "class", en: "Class", ar: "التصنيف", also: ["category", "الفئة"], hint: "The group it is listed under.", example: "الأقراص" },
            { key: "ven", en: "VEN", ar: "VEN", also: ["ven class", "الأهمية"], hint: "V (vital), E (essential) or N (non-essential).", example: "E" },
            { key: "highAlert", en: "High alert", ar: "عالي الخطورة", also: ["high-alert", "high alert medicine", "دواء عالي الخطورة"], hint: "Yes or No.", example: "No" },
            { key: "indications", en: "Indications", ar: "دواعي الاستعمال", also: ["indication", "uses", "الاستعمال", "دواعى الاستعمال"], hint: "What it is used for, as the formulary says it.", example: null },
            { key: "sideEffects", en: "Side effects", ar: "الآثار الجانبية", also: ["side effect", "risks", "adverse effects", "risks / side effects", "الاثار الجانبية", "الأعراض الجانبية"], hint: "Risks and side effects, as the formulary says them.", example: null },
            { key: "price", en: "Unit price (EGP)", ar: "سعر الوحدة", also: ["price", "unit price", "السعر", "سعر"], hint: "The price of one unit, in pounds: 2.5 or 2,5.", example: 1.25 },
            { key: "pharmacy", en: "Pharmacy (levels)", ar: "الصيدلية", also: PHARMACY_ALSO,
                hint: "Where the minimum and maximum apply. Empty: the pharmacy you are working in.", example: null },
            { key: "min", en: "Minimum", ar: "الحد الأدنى", also: ["min", "min level", "minimum level", "reorder level", "حد الطلب"], hint: "Ask for more below this quantity.", example: 100 },
            { key: "max", en: "Maximum", ar: "الحد الأقصى", also: ["max", "max level", "maximum level"], hint: "Fill up to this quantity.", example: 500 },
        ],
    },
    departments: {
        title: "Departments and wards", perm: "admin.pharmacies", sheet: "Departments",
        match: "A row changes the department with exactly its name; otherwise it adds it. A pharmacy not yet in the system is added.",
        columns: [
            { key: "name", en: "Department", ar: "القسم", also: ["department name", "ward", "العنبر", "اسم القسم"], required: true,
                hint: "The department's or ward's name, as on its patients' records.", example: "باطنة رجال" },
            { key: "pharmacy", en: "Pharmacy", ar: "الصيدلية", also: PHARMACY_ALSO, required: "new",
                hint: "The pharmacy that serves it: its patients are that pharmacy's.", example: "صيدلية الدور الثالث" },
        ],
    },
    users: {
        title: "User accounts", perm: "admin.users", sheet: "Users",
        match: "A row changes the account with its username; otherwise it adds it. A password is never read from the file: each new account gets a first password here, to be changed at the first sign-in.",
        columns: [
            { key: "username", en: "Username", ar: "اسم المستخدم", also: ["user", "login", "user name", "اسم الدخول"], required: true,
                hint: "English letters, digits and . _ - (what they type to sign in).", example: "mona.ali" },
            { key: "name", en: "Full name", ar: "الاسم", also: ["name", "display name", "الاسم بالكامل", "الاسم الكامل"], required: "new",
                hint: "The name the screens and the audit log show.", example: "د. منى علي" },
            { key: "role", en: "Role", ar: "الدور", also: ["job", "الوظيفه", "الوظيفة", "الصلاحية"], required: "new",
                hint: "A role from Admin → Roles: Pharmacist, Senior pharmacist, Pharmacy manager, Viewer.", example: "Pharmacist" },
            { key: "pharmacy", en: "Pharmacy", ar: "الصيدلية", also: PHARMACY_ALSO,
                hint: "Their home pharmacy. Empty: none (for roles that work in every pharmacy).", example: "صيدلية الدور الثالث" },
        ],
    },
    stock: {
        title: "Opening stock", perm: "stock.adjust", sheet: "Opening stock",
        match: "A row finds the item by its item no., barcode or exact name, and the batch by its number and expiry. A new batch is received; a batch already there is counted to the file's quantity, so the same file read again changes nothing.",
        columns: [
            { key: "pharmacy", en: "Pharmacy", ar: "الصيدلية", also: PHARMACY_ALSO, hint: "Where the stock is. Empty: the pharmacy you are working in.", example: null },
            { key: "itemNo", en: "Item no.", ar: "رقم الصنف", also: ["item no", "item number", "item code", "code", "كود", "كود الصنف", "الكود"],
                hint: "The item's number or code. Or give its barcode, or its exact name.", example: "A00001" },
            { key: "barcode", en: "Barcode", ar: "الباركود", also: ["gtin", "ean", "باركود"], hint: "The pack's barcode, when there is no item no.", example: null },
            { key: "name", en: "Item name", ar: "اسم الصنف", also: ["name", "item", "drug name", "الصنف", "الاسم"], hint: "The item's exact name, when there is no item no. or barcode.", example: null },
            { key: "batch", en: "Batch", ar: "رقم التشغيلة", also: ["batch no", "lot", "lot no", "batch number", "التشغيلة", "التشغيله"], required: true,
                hint: "The batch (lot) number on the pack.", example: "LOT123" },
            { key: "expiry", en: "Expiry", ar: "تاريخ الصلاحية", also: ["expiry date", "exp", "exp date", "الصلاحية", "الصلاحيه"], required: true,
                hint: "Day first: 31/12/2027, or 12/2027 for the end of that month, or 2027-12-31.", example: "31/12/2027" },
            { key: "qty", en: "Quantity", ar: "الكمية", also: ["qty", "on hand", "balance", "الرصيد", "الكميه"], required: true,
                hint: "In the item's unit; halves are fine: 0.5 or 0,5. No thousands sign: write 1000, not 1,000.", example: 120.5 },
            { key: "cost", en: "Unit cost (EGP)", ar: "تكلفة الوحدة", also: ["cost", "price", "unit price", "unit cost", "السعر", "التكلفة"],
                hint: "What one unit cost, in pounds (for the stock value).", example: 1.25 },
        ],
    },
};
/** A heading as compared: folded (Arabic spelling, case, digits, no spaces: lib/fold.ts), without punctuation. */
export const normHeading = (s) => fold(s).replace(/[.:*()[\]{}#_\-–'"]+/g, "");
/**
 * Which column each heading of the file is: a heading may hold both languages ("Name / الاسم", "Name (الاسم)"), and
 * each part is tried. Returns the column index per key, and the headings that mean nothing here.
 */
export function mapHeadings(def, heads) {
    const names = new Map();
    for (const c of def.columns)
        for (const n of [c.en, c.ar, c.key, ...(c.also ?? [])]) {
            const k = normHeading(n);
            if (k && !names.has(k))
                names.set(k, c.key);
        }
    const at = {};
    const ignored = [];
    let passwords = false;
    heads.forEach((h, i) => {
        const text = String(h ?? "").trim();
        if (!text)
            return;
        const parts = [text, ...text.split(/[/|\n(),]+/)].map(normHeading).filter(Boolean);
        const key = parts.map((p) => names.get(p)).find(Boolean);
        if (key && at[key] === undefined)
            at[key] = i;
        else if (!key) {
            if (parts.some((p) => /password|passcode|كلمه(ال)?سر|كلمهالمرور|^pin$|^pincode$/.test(p)))
                passwords = true;
            ignored.push(text);
        }
    });
    return { at, ignored, passwords };
}
