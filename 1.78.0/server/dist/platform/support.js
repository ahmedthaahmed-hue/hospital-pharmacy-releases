// (1.74) Who the hospital calls when something is wrong: the seller's name, phone, WhatsApp, email and support hours.
// They come from the owner's signed control file (control.json `support`, tools/release/sign-release.mjs
// `--support-name` …, the Publish workflow's repository variables SUPPORT_*), so a reseller sets them once for every
// hospital and nobody at a hospital can change them. Until a control file names them, the author's own contact is
// used (the values the app always showed). The main server keeps the last one in schema_meta.support_contact and says it
// in /api/local/info (About, the sign-in screen's help, the locked and read-only screens); a pharmacy PC hears it in its
// heartbeat's answer (hub.ts) and keeps it the same way. System health's "contact support" hints name it too.
import { db } from "../db/index.js";
/** The built-in default: the author, as About always named him (replaced as soon as a control file names a contact). */
export const DEFAULT_SUPPORT = { name: "Pharmacist Ahmad Tharwat Ahmad", phone: null, whatsapp: null, email: "ahmed.tha.ahmed@gmail.com", hours: null, from: "default" };
const KEY = "support_contact";
const clean = (v, max, re) => {
    if (typeof v !== "string")
        return null;
    const t = v.replace(/[\u0000-\u001f\u007f<>]/g, "").replace(/\s+/g, " ").trim().slice(0, max);
    return t && (!re || re.test(t)) ? t : null;
};
const PHONE = /^\+?[0-9 ()-]{5,24}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
/** A contact as read from anywhere (a control file, a heartbeat's answer, the kept one): checked, or null when it names nothing. */
export function contactOf(v, from = "control") {
    if (!v || typeof v !== "object")
        return null;
    const o = v;
    const c = { name: clean(o.name, 80), phone: clean(o.phone, 24, PHONE), whatsapp: clean(o.whatsapp, 24, PHONE),
        email: clean(o.email, 120, EMAIL), hours: clean(o.hours, 80), from };
    return c.name || c.phone || c.whatsapp || c.email ? c : null;
}
const META = () => { try {
    return db().get("SELECT value FROM schema_meta WHERE key = ?", [KEY])?.value;
}
catch {
    return undefined;
} };
/** From the owner's signed control file only (updater.ts applyControl): a file that names none keeps the last one. */
export function setSupportContact(v) {
    const c = contactOf(v);
    if (!c)
        return;
    const next = JSON.stringify(c);
    if (next === META())
        return;
    db().untracked(() => db().run("INSERT OR REPLACE INTO schema_meta(key, value) VALUES (?, ?)", [KEY, next]));
}
/** A pharmacy PC: what its main server said in the heartbeat's answer (kept, so it holds while the server is out of reach). */
export const takeSupportContact = (v) => setSupportContact(v);
/** The contact to show: the owner's, else the built-in default. */
export function supportContact() {
    try {
        return contactOf(JSON.parse(META() ?? "null")) ?? DEFAULT_SUPPORT;
    }
    catch {
        return DEFAULT_SUPPORT;
    }
}
/** One line for a hint: "Contact support: Name, 0100…, mail" (System health). */
export function supportLine(c = supportContact()) {
    const how = [c.phone, c.whatsapp && c.whatsapp !== c.phone ? `WhatsApp ${c.whatsapp}` : null, c.email].filter(Boolean).join(", ");
    return `contact support${c.name ? ` (${c.name}${how ? `: ${how}` : ""}${c.hours ? `, ${c.hours}` : ""})` : how ? ` (${how})` : ""}`;
}
