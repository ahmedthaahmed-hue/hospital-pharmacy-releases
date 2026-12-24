// The owner's remote access (release 1.58, docs/OWNER.md): the system's owner administers any installation from far
// away — the catalogue, kits and templates, stock, settings, features, accounts, updates — without ever seeing a
// patient. It rides on the phones' sealed connection (platform/phone.ts, the owner's relay), so the hospital opens no
// port and the relay reads nothing.
//
//   Who     A request sealed with one of the owner's keys. Only the owner's signed control file names them
//           (control.json ownerKeys and, since 1.69, ownerDevices: releases.ts), so nobody at a hospital, and no relay,
//           can add one. (1.69) A key is an owner's (everything below) or a support engineer's: by name, at the
//           installations it names only, until a day, and without the work kept for the owner (ENGINEER_NEVER).
//   As      The hospital's own owner account (the first active one), in a session marked as remote (sessions.device_id
//           OWNER_REMOTE), one per device. It needs no PC to be signed in, and is not stopped by the phone app's switch.
//   What    Only the routes in ALLOWED: each was read and found to carry no patient's data. Everything else — patients,
//           orders, dispensing, the daily run, walk-ins, reports, records, messages, the audit log, backups — answers
//           403 before any route runs. The session's permissions leave the same out (REMOTE_NEVER), and an answer that
//           still carries a patient's field is not sent (carriesPatientData): three fences, each enough on its own.
//   Seen    Everything done is in the hospital's audit log, marked ownerRemote (an engineer's with his name, remoteBy);
//           Admin → Updates shows when the owner last connected, and (1.69) every screen says so while the owner or an
//           engineer is working in it (ownerConnected). The hospital can turn it off: Admin → Settings → Security.
import { randomBytes } from "node:crypto";
import { statfsSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { recentChecks } from "../modules/admin/backup-check.js";
import { lastOutcome } from "./update-progress.js";
import { db } from "../db/index.js";
import { isDemo } from "../db/demo.js";
import { accessOf } from "../auth/access.js";
import { featureOn } from "../core/feature-gate.js";
import { DEFS, settingBool, settingNum, settingStr } from "../core/settings.js";
import { nowIso, toLocalIso } from "../lib/time.js";
import { displayCode, licenceStatus, machineCodeOrNull, overCapNodes } from "./licence.js";
import { usage } from "./usage.js";
import { reportCounts } from "../modules/support/counts.js";
import { lastBackupAt } from "../modules/admin/backup.js";
import { offsiteStatus } from "../modules/admin/offsite.js";
import { lockState, updateStatus } from "./updater.js";
import { ownerNotice } from "./owner-notice.js";
import { nodeConfig } from "./node-config.js";
import { remotePath } from "./remote-path.js";
import { appVersion } from "./version.js";
import { movedHere } from "./server-move.js";
import { isTablesPath, patientsUntil } from "../modules/tables/remote.js";
/** sessions.device_id of the owner's remote session (a linked phone's is its phone_devices id, a PC's is NULL). */
export const OWNER_REMOTE = -1;
const META = (k) => db().get("SELECT value FROM schema_meta WHERE key = ?", [k])?.value;
const SET = (k, v) => db().run("INSERT OR REPLACE INTO schema_meta(key, value) VALUES (?, ?)", [k, v]);
/** A P-256 public key as the phone app writes it (65 bytes, base64url). */
const KEY_RE = /^[A-Za-z0-9_-]{86,88}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const cleanName = (v) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 60) : "") || null;
const codeOf = (v) => (typeof v === "string" ? v.toLowerCase().replace(/[^0-9a-f]/g, "") : "");
/** One `ownerDevices` line, checked; null when it is not one (a line that cannot be read is left out, never widened). */
export function parseOwnerDevice(v) {
    if (!v || typeof v !== "object")
        return null;
    const o = v;
    if (typeof o.key !== "string" || !KEY_RE.test(o.key))
        return null;
    if (o.role !== undefined && o.role !== "owner" && o.role !== "engineer")
        return null;
    const role = o.role === "engineer" ? "engineer" : "owner";
    let machines = null;
    if (o.machines != null) {
        if (!Array.isArray(o.machines))
            return null;
        machines = [...new Set(o.machines.map(codeOf).filter((c) => c.length >= 8))];
        if (!machines.length)
            return null; // a list that names no installation reaches none: never "every one"
    }
    if (o.until != null && (typeof o.until !== "string" || !DATE_RE.test(o.until)))
        return null;
    return { key: o.key, name: cleanName(o.name), added: typeof o.added === "string" && DATE_RE.test(o.added) ? o.added : null, role,
        ...(role === "engineer" ? { machines, until: o.until ?? null } : { machines: null, until: null }) };
}
/** The devices a control file names: its `ownerDevices`, then the keys of `ownerKeys` it has no line for (owners). */
export function devicesFrom(keys, devices) {
    const out = new Map();
    const bad = new Set();
    if (Array.isArray(devices))
        for (const d of devices) {
            const x = parseOwnerDevice(d);
            if (x && !out.has(x.key))
                out.set(x.key, x);
            // a line the file has but this version cannot read: its key is not taken from ownerKeys as an owner's either
            else if (!x && d && typeof d === "object" && typeof d.key === "string")
                bad.add(d.key);
        }
    if (Array.isArray(keys))
        for (const k of keys)
            if (typeof k === "string" && KEY_RE.test(k) && !out.has(k) && !bad.has(k))
                out.set(k, { key: k, name: null, added: null, role: "owner", machines: null, until: null });
    return [...out.values()].slice(0, 40);
}
/** Today, here (YYYY-MM-DD): an engineer's access ends after its `until` day. */
const today = () => nowIso().slice(0, 10);
export const deviceEnded = (d, day = today()) => d.until != null && day > d.until;
/** Every device the last signed control file named. */
export function ownerDevices() {
    try {
        const stored = META("owner_devices");
        if (stored != null) {
            const v = JSON.parse(stored);
            return Array.isArray(v) ? devicesFrom([], v) : [];
        }
        return devicesFrom(JSON.parse(META("owner_keys") ?? "[]"), []); // kept by a version before 1.69
    }
    catch {
        return [];
    }
}
export const ownerDevice = (key) => ownerDevices().find((d) => d.key === key) ?? null;
/** The keys that may reach this installation now (an engineer's whose access has ended is left out); the relay's list too. */
export function ownerKeys() { return ownerDevices().filter((d) => !deviceEnded(d)).map((d) => d.key); }
/**
 * From the signed control file only (updater.ts checkControl): `ownerKeys` and (1.69) `ownerDevices`. A device no longer
 * named, or named differently, stops working at once: its session ends.
 */
export function setOwnerKeys(keys, devices) {
    const list = devicesFrom(keys, devices);
    const next = JSON.stringify(list), nextKeys = JSON.stringify(list.filter((d) => d.role === "owner").map((d) => d.key));
    if (next === META("owner_devices") && nextKeys === (META("owner_keys") ?? "[]"))
        return;
    db().untracked(() => { SET("owner_keys", nextKeys); SET("owner_devices", next); db().run("DELETE FROM sessions WHERE device_id = ?", [OWNER_REMOTE]); });
    sessions.clear();
    actors.clear();
    active = null;
}
/** The owner can reach this installation: a main server, and the owner has named at least one key. */
export const ownerRemoteOn = () => nodeConfig().role === "server" && ownerKeys().length > 0;
/** (1.69) The hospital's own switch (Admin → Settings → Security, owner.remote_allowed): the owner's remote access may come in, or not. */
export const remoteAllowedHere = () => settingBool("owner.remote_allowed");
/* ---------------- what the remote session may do ---------------- */
/** Permissions the remote session never has: the work with patients, what shows them, and what copies the data. */
export const REMOTE_NEVER = new Set(["dispense", "runs", "orders", "orders.verify", "walkin", "patients", "reports", "records", "admin.backups", "phone",
    "admin.export"]); // (1.74) every patient, as CSV files: like a backup, never from far away
/** (1.69) And an engineer's never: staff accounts and their sessions, installing updates, the pharmacy PCs. */
// (1.74.1) Nor the clinical safety rules (interactions, high-alert and look-alike flags, dose limits, the starter pack,
// drug groups), nor overriding a contraindication: the owner decided these are his alone from far away. The hospital's
// own pharmacists keep them as their roles give.
export const ENGINEER_NEVER_PERMS = new Set(["admin.users", "admin.updates", "admin.network", "safety.rules", "safety.override", "admin.tables"]);
/** The account's permissions as the remote session has them; an engineer's is never the owner's (roles, licence). */
export function remoteAccess(a, device, lent) {
    const engineer = device?.role === "engineer";
    // (1.78) lent: one permission, for the one call being made (lentFor); only one the account has
    return { ...a, owner: engineer ? false : a.owner,
        perms: new Set([...a.perms].filter((p) => (p === lent || !REMOTE_NEVER.has(p)) && !(engineer && ENGINEER_NEVER_PERMS.has(p)))) };
}
const ID = "\\d+", ANY = "[^/]+";
const r = (methods, path) => [methods, new RegExp(`^/api/${path}/?$`)];
/**
 * Every route the remote session may call. Each was read, handler and helpers, for patients' data (release 1.58; the
 * review's outcome is in docs/OWNER.md). A route not here is refused: a new route stays closed until someone reads it
 * and adds it. Numeric ids are matched as numbers, so a route that acts on a patient (apply, from-patient,
 * from-ticket, apply-kit) can never pass as an id. Left out on purpose, though they hold no patient: what copies the
 * database (backups), bulk TEMP stock, moving a department's patients, renaming a patient status, badges, signing in
 * or out, and the account's own password, PIN and two-step sign-in.
 */
export const ALLOWED = [
    r("GET", "auth/(branding|logo|locations|me)"), r("POST", "auth/(activity|location)"),
    r("GET", "lookups(/items)?"),
    // the catalogue (not the opening label, which can carry a patient)
    r("GET,POST", "items"), r("GET", "items/(facets|next-number|to-complete|standard-list)"), r("POST", "items/(fill-from-similar|standard-list)"),
    r("GET,PATCH,PUT,DELETE", `items/${ANY}`), r("GET", `items/${ANY}/card`), r("POST", `items/${ANY}/(activate|deactivate)`),
    // stock (not the movement ledgers or a recall's trace, which name patients; not the bulk TEMP stock)
    r("GET", "stock/(overview|count-sheet|expiring|expired|placeholders|holds|reconcile)"), r("GET", `stock/items/${ANY}/batches`), r("GET", `stock/batches/${ID}`),
    r("POST", "stock/(receive|count|holds)"), r("POST", `stock/batches/${ID}/adjust`), r("POST", `stock/holds/${ID}/release`),
    // templates (not from a patient's orders or a walk-in ticket, nor applying one to a patient)
    r("GET,POST", "rx-templates"), r("GET,PATCH,DELETE", `rx-templates/${ID}`), r("POST", `rx-templates/${ID}/(duplicate|lines)`), r("PATCH,DELETE", `rx-templates/${ID}/lines/${ID}`),
    r("GET,POST", "order-templates"), r("GET,PATCH,DELETE", `order-templates/${ID}`), r("POST", `order-templates/${ID}/(duplicate|lines)`),
    r("POST", `order-templates/${ID}/lines/${ID}/move`), r("PATCH,DELETE", `order-templates/${ID}/lines/${ID}`),
    // operations and their kits (not applying a kit to a patient)
    r("GET,POST", "operations"), r("GET,POST", "operations/(standard-kits|exclusions)"), r("PATCH,DELETE", `operations/exclusions/${ID}`),
    r("GET,PATCH,DELETE", `operations/${ID}`), r("GET,POST", `operations/${ID}/kit`), r("PATCH", `operations/kits/${ID}`),
    r("POST", `operations/kits/${ID}/lines`), r("PATCH,DELETE", `operations/kits/${ID}/lines/${ID}`),
    // administration (not the audit log, backups, badges, a department's move, or resetting every setting)
    r("GET,POST,DELETE", "admin/label-font"), r("POST", "admin/demo/reset"),
    r("GET,POST", "admin/users"), r("PATCH", `admin/users/${ID}`), r("POST", `admin/users/${ID}/(reset-password|reset-two-step)`),
    r("GET", "admin/sessions"), r("DELETE", `admin/sessions/${ANY}`),
    r("GET,POST", "admin/locations"), r("PATCH,DELETE", `admin/locations/${ID}`),
    r("GET,POST", "admin/departments"), r("PATCH,DELETE", `admin/departments/${ID}`),
    r("GET,POST", `admin/lookups/${ANY}`), r("DELETE", `admin/lookups/${ANY}/${ANY}`), r("PATCH", `admin/lookups/(?!statuses/)${ANY}/${ANY}`),
    r("GET", "admin/(settings|settings/schema|features|audit/facets|health|system|roles|roles/catalog|layouts)"),
    r("PUT", "admin/settings"), r("POST", "admin/health/check-database"),
    r("POST", "admin/roles"), r("PATCH,DELETE", `admin/roles/${ID}`), r("PUT,DELETE", `admin/layouts/${ANY}/${ANY}`),
    r("GET", "layouts"),
    // (1.69) what the owner's remote access did here, without a patient (owner-log below)
    r("GET", "admin/owner-log"),
    // safety rules and items' safety details (not a check for a patient, nor the alert log)
    r("GET,POST", "safety/rules"), r("PUT,DELETE", `safety/rules/${ID}`), r("GET", "safety/(vocabulary|items)"), r("GET,PATCH", `safety/items/${ANY}`),
    // barcodes of items (not the lookup, which also finds patients)
    r("GET", `barcodes/item/${ANY}`), r("POST", "barcodes"), r("DELETE", `barcodes/${ANY}`),
    // supply
    r("GET,POST", "transfers"), r("GET", `transfers/(${ID}|levels|suggestions|redistribution)`), r("POST", "transfers/send"),
    r("POST", `transfers/${ID}/(issue|receive|cancel|reject|refuse)`), r("PUT", `transfers/levels/${ANY}`),
    r("GET,POST", "purchasing/(suppliers|orders|returns)"), r("PUT", `purchasing/suppliers/${ID}`), r("GET,PUT", `purchasing/orders/${ID}`),
    r("POST", `purchasing/orders/${ID}/(send|cancel|close)`), r("GET", "purchasing/value"),
    // (1.78) suppliers' invoices and payments, the yearly need and the suppliers' performance: medicines, money and
    // suppliers. Never buying/requests: a doctor asks for a medicine for a patient. (An engineer: none of it, below.)
    // (The invoices themselves are in OPENED: a delivery's note is taken out of them.)
    r("GET", `buying/(invoices/total|accounts|accounts/${ID}|performance|prices|prices/${ANY})`), r("POST", "buying/payments"), r("POST", `buying/payments/${ID}/void`),
    r("GET,POST", "buying/needs"), r("GET,PATCH,DELETE", `buying/needs/${ID}`), r("POST", `buying/needs/${ID}/(use|approve)`), r("PUT", `buying/needs/${ID}/lines/${ANY}`),
    // totals only
    r("GET", "analytics/(overview|stock-health|reorder|alerts|values)"), r("GET", `analytics/item/${ANY}`),
    // updates
    r("GET", "update/status"), r("POST", "update/(check|apply)"),
    // (1.69) this installation's role, version, demo and lock state, for the demo ribbon and its "Start over now": the
    // remote session gets a slim answer of its own (ownerLocalInfo), not the PC's addresses or its licence code
    r("GET", "local/info"),
    // (1.71) the online backup from Control: its state (offsite.ts offsiteStatus: on, set up, times, sizes, how many days
    // fit, how long the copies are locked; no file, no key, no patient), sending the newest backup to the hospital's own
    // storage now, and checking the newest copy there. Not the settings, the list of copies or a download (the session
    // still has no admin.backups: admin/routes.ts lets exactly these three through for it).
    r("GET", "admin/backups/online/status"), r("POST", "admin/backups/online/(upload|test)"),
    // (1.71) a message to the staff of this installation (owner-notice.ts): plain text, an end time, nothing else read
    r("GET,PUT,DELETE", "admin/owner-notice"),
    // (1.74) the staff's problem reports and the owner's answers (modules/support/routes.ts): what happened in the staff
    // member's words, the screen without ids, the version, System health in counts and line names; never a record
    // (1.77) Tables (modules/tables): any table without patients, looked at and corrected; the ones that name a patient
    // answer 403 there until the hospital's administrator opens them for a time (tables/remote.ts). Not saving a table as
    // a file, nor that opening itself, which is only made at the hospital.
    r("GET", "admin/tables(/(history|checks|views))?"), r("GET", `admin/tables/checks/${ANY}`), r("POST", `admin/tables/checks/${ANY}/fix`), r("POST", "admin/tables/(views|undo)"), r("DELETE", `admin/tables/views/${ID}`),
    r("GET", `admin/tables/t/${ANY}(/options)?`), r("POST", `admin/tables/t/${ANY}/(query|summary|rows|delete|merge|renumber|bulk|bulk/preview)`), r("GET,PATCH", `admin/tables/t/${ANY}/row/${ANY}`),
    r("GET", "support/inbox"), r("POST", `support/inbox/${ID}/(read|reply)`),
    // (1.78) dead stock, the whole list (medicines and quantities), as the card on Analytics shows its first rows
    r("GET", "analytics/dead-stock"),
    // (1.78) turning a pharmacy PC off or on again, exactly as Admin → Network does. Not that screen's own list (its failed
    // work holds what was entered for a patient), nor registering, removing or moving a PC, a key, a code or a restore.
    r("POST", `network/nodes/${ID}/status`),
];
/* ---------------- (1.78) opened one by one, each in its own way ---------------- */
/** What a query may hold: a whole number, a day or a moment, a month, a list of short codes, a number with a fraction, a medicine's id. */
const N = /^\d{1,9}$/, DAY = /^\d{4}-\d{2}(-\d{2}(T\d{2}:\d{2}(:\d{2})?)?)?$/, CODES = /^[\w,-]{0,120}$/, DEC = /^[\d.,]{0,15}$/, ITEM = /^[^\s]{1,40}$/, JSON_ONLY = /^json$/;
const SCOPE = { locationId: N, scope: CODES, format: JSON_ONLY };
const PERIOD = { from: DAY, to: DAY };
export const OPENED = [
    // reports of medicines and totals (modules/reports: read whole; never dispense-summary, dispense-log or patient-totals)
    { rule: r("GET", "reports/(consumption|departments)"), perm: "reports", query: { start: DAY, end: DAY, types: CODES, itemId: ITEM, departmentId: N, page: N, pageSize: N, ...SCOPE } },
    { rule: r("GET", "reports/active-meds"), perm: "reports", query: { by: /^item$/, orderTypes: CODES, date: DAY, departmentId: N, ...SCOPE }, need: { by: /^item$/ } },
    { rule: r("GET", "reports/(waste|stock-outs)"), perm: "reports", query: { ...PERIOD, top: N, ...SCOPE } },
    { rule: r("GET", "reports/month-end"), perm: "reports", query: { month: DAY, ...SCOPE } },
    // the accreditation pack and the evidence for GAHAR: figures and tables of medicines, fridges, carts and places
    { rule: r("GET", "records/accreditation"), perm: "reports", query: { ...PERIOD, all: N }, blank: ["reason"] },
    { rule: r("GET", "gahar/evidence"), perm: "reports", query: { ...PERIOD, all: N } },
    // the statement of controlled medicines: what came in, went out and is left of each (never the book itself, whose
    // lines name who it went to)
    { rule: r("GET", "gahar/narcotic-statement"), perm: "reports", query: PERIOD },
    // the formulary, the lists, the shortage notices, defined daily doses
    { rule: r("GET", `gahar/formulary(/history|/versions/${ID})?`), query: {}, blank: ["reason", "note"] },
    { rule: r("GET", "gahar/lists"), query: {}, blank: ["note"] },
    { rule: r("GET", `gahar/shortages(/out|/${ID})?`), query: {}, blank: ["note"] },
    { rule: r("GET", `gahar/ddd(/rows|/items/${ANY})?`), query: { ...PERIOD, all: N, bedDays: DEC } },
    // antimicrobial days of therapy and the antimicrobials (never the approvals or the reviews: they are patients' orders)
    { rule: r("GET", "stewardship/(use|items)"), query: { ...PERIOD, all: N } },
    // levels from use, and ABC × VEN: totals of each medicine
    { rule: r("GET", "clinical/(levels|abc-ven)"), query: { days: N, leadDays: DEC, reviewDays: DEC, service: DEC } },
    // where medicines are kept: fridges, carts, storage inspections (staff's notes and what they did blanked)
    { rule: r("GET", `records/fridges(/${ID}/readings)?`), query: PERIOD, blank: ["action"] },
    { rule: r("GET", `records/carts(/${ID})?`), query: {}, blank: ["note"] },
    { rule: r("GET", `quality/inspections(/areas|/checklist|/${ID})?`), perm: "reports", query: { ...PERIOD, areaId: N }, blank: ["note", "action", "present", "closedNote"] },
    // the starter knowledge pack and the drug groups: the pack's own words and the catalogue's
    { rule: r("GET", "safety/(knowledge|knowledge/rules|groups|groups/items)"), query: { group: CODES, show: CODES, q: /^[\s\S]{0,100}$/ } },
    // an item's kidney rules (never a patient's kidney: safety/renal/patients)
    { rule: r("GET", `safety/renal/items/${ANY}`), query: {} }, { rule: r("PUT", `safety/renal/items/${ANY}`) },
    { rule: r("POST", "safety/(knowledge/decide|groups/confirm)") }, { rule: r("PATCH", `safety/knowledge/rules/${ID}`) },
    // suppliers' invoices, and the deliveries they charge for: a delivery's note is the staff's own words
    { rule: r("GET,POST", "buying/invoices"), blank: ["reference"] }, { rule: r("GET", "buying/receipts"), blank: ["reference"] },
    { rule: r("GET,PUT", `buying/invoices/${ID}`), blank: ["reference"] }, { rule: r("POST", `buying/invoices/${ID}/(void|costs)`), blank: ["reference"] },
    // the installation itself (modules/care: every answer there is made for reading from far away)
    { rule: r("GET", "admin/care/(pcs|backups|signins|days|errors)"), query: {} },
    { rule: r("POST", "admin/care/backups"), perm: "admin.backups" },
];
ALLOWED.push(...OPENED.map((o) => o.rule));
const openedFor = (method, path) => OPENED.find(({ rule: [methods, re] }) => methods.split(",").includes(method.toUpperCase()) && re.test(path));
/** Whether the address's own words (its query) are ones this route may be asked with from far away. */
function queryMay(o, url) {
    const at = url.indexOf("?"), said = new Set();
    if (at >= 0)
        for (const [k, v] of new URLSearchParams(url.slice(at + 1))) {
            if (o.query && !(Object.hasOwn(o.query, k) && o.query[k].test(v)))
                return false; // (every value of a word said twice)
            said.add(k);
        }
    return Object.keys(o.need ?? {}).every((k) => said.has(k));
}
/** The permission lent to the remote session for this one call, or null (auth/routes.ts loadSession). */
export function lentFor(method, url, device) {
    const path = remotePath(url);
    const o = path === null ? undefined : openedFor(method, path);
    return o?.perm && ownerMayCall(method, url, device) ? o.perm : null;
}
/** The staff's own words a table of the evidence shows under these headings: blanked in every opened answer. */
const FREE_COLUMN = /^(Reason|Note|Notes|Action)$/;
/** The answer as it may leave: free text the staff wrote is taken out of it (OPENED blank), and the columns of tables that hold it. */
export function withoutNotes(v, keys, depth = 0) {
    if (v == null || typeof v !== "object" || depth > 12)
        return v;
    if (Array.isArray(v))
        return v.map((x) => withoutNotes(x, keys, depth + 1));
    const o = v;
    const free = Array.isArray(o.columns) && Array.isArray(o.rows)
        ? o.columns.flatMap((c, i) => (c && typeof c === "object" && FREE_COLUMN.test(String(c.title ?? "")) ? [i] : [])) : [];
    return Object.fromEntries(Object.entries(o).map(([k, x]) => [k,
        k === "rows" && free.length ? x.map((row) => (Array.isArray(row) ? row.map((c, i) => (free.includes(i) ? null : c)) : row))
            : keys.has(k) && typeof x === "string" ? null : withoutNotes(x, keys, depth + 1)]));
}
/**
 * (1.69) The rule above as plain text, for the owner's screens (/auth/me `remoteAllowed`): they leave out a screen or an
 * Admin section whose calls would only be refused. The server still decides every call (ownerMayCall).
 */
export const allowedRules = () => ALLOWED.map(([m, re]) => [m, re.source]);
/** (1.78) And what of them this device never calls (an engineer's), so its screens leave those parts out. */
export const refusedRules = (device) => (device?.role === "engineer" ? ENGINEER_NEVER.map(([m, re]) => [m, re.source]) : []);
/**
 * (1.69) GET /api/local/info for the remote session: what the demo ribbon and the update screens read (role, version,
 * demo, locked), nothing else — not the PC's network addresses, its name or its licence code. No patient is in it.
 */
export function ownerLocalInfo() {
    const lock = lockState();
    return { app: "hospital-pharmacy", version: appVersion(), role: "server", name: "", needsSetup: false, online: true,
        killed: lock.locked, lockMessage: lock.message, lockedSince: lock.since, lockReason: lock.reason, demo: isDemo(db) };
}
/**
 * (1.69) Of ALLOWED, what an engineer's device never calls: the hospital's staff accounts, their sessions and the
 * roles (who may do what at the hospital is the owner's and the hospital's business), wiping a demo, and installing an
 * update (the owner decides when; an engineer may look and check). The licence and the off switch are never reachable
 * from far away at all: only the owner's private key signs them.
 */
export const ENGINEER_NEVER = [
    r("GET,POST,PUT,PATCH,DELETE", "admin/(users|sessions|roles)(/.*)?"), r("POST", "admin/demo/reset"), r("POST", "update/apply"),
    // (1.71) sending a copy of the whole database out of the building is the owner's decision (an engineer may look at the
    // online backup and check it), and so is speaking to the hospital's staff
    r("POST", "admin/backups/online/upload"), r("PUT,DELETE", "admin/owner-notice"),
    // (1.74.1) the clinical safety rules are the owner's alone from far away (and the permission is taken away too, above)
    r("POST", "safety/rules"), r("PUT,DELETE", `safety/rules/${ID}`), r("PATCH", `safety/items/${ANY}`),
    // (1.77) correcting the hospital's tables is the owner's alone from far away
    r("GET,POST,PATCH,DELETE", "admin/tables(/.*)?"),
    // (1.77) and so is what the medicines dispensed and in stock are worth (the Analytics card "Value in EGP")
    r("GET", "analytics/values"),
    // (1.78) the hospital's reports and its accreditation evidence are between the owner and the hospital, and the statement
    // of its controlled medicines too; turning a pharmacy PC off, a backup made now and who signs in are the owner's to
    // decide on. The starter pack and the drug groups an engineer may read, not approve.
    r("GET", "reports/.*"), r("GET", "records/accreditation"), r("GET", "gahar/(evidence|narcotic-statement)"),
    // what the hospital pays its suppliers and owes them
    r("GET,POST,PUT,PATCH,DELETE", "buying/.*"),
    r("POST", `network/nodes/${ID}/status`), r("POST", "admin/care/backups"), r("GET", "admin/care/signins"),
    r("POST", "safety/(knowledge/decide|groups/confirm)"), r("PATCH", `safety/knowledge/rules/${ID}`), r("PUT", `safety/renal/items/${ANY}`),
];
/** Settings the remote session never writes: they send the hospital's data to a folder (backups, the HIS exchange), or (1.69) they are the hospital's own fence. */
const SETTINGS_NEVER = /^(backup|his|owner)\./;
/**
 * (1.78) Of those, the owner's (never an engineer's) after all: how often a backup is made and how long it is kept, and
 * how often the hospital system's files are read and written. They are numbers and name no folder. Keeping backups for
 * fewer days deletes some at the next one, so from far away the number only goes up.
 */
const SETTINGS_OPEN = new Set(["backup.interval_hours", "backup.keep_days", "his.poll_seconds", "his.export_minutes"]);
/** (1.69) And an engineer's never: sign-in and session rules, the server's names, what pharmacy PCs keep, and the feature switches.
 *  (1.73) And the announcement bar on every screen: speaking to the hospital's staff is the owner's (owner-notice above). */
const ENGINEER_SETTINGS_NEVER = /^(auth|net|sync|feature)\.|^ui\.announcement/;
/**
 * (1.73) Nor the patient-safety settings: every one in the settings' "safety" group (the safety checks, the second
 * pharmacist for high-alert medicines, the check of orders, scanning before dispensing, the kidney checks' creatinine
 * age, remembered alerts, and any added there later). The discharge leaflet's advice is text the pharmacists approve,
 * not a check: an engineer may still set it.
 */
const ENGINEER_SAFETY_OPEN = new Set(["leaflet.general_advice"]);
const engineerSafetyNever = (k) => DEFS.get(k)?.group === "safety" && !ENGINEER_SAFETY_OPEN.has(k);
/** (1.78) Whether a setting cannot be changed from this device at all: Settings shows it, and does not offer it (admin/routes.ts). */
export const settingLocked = (k, device) => device?.role === "engineer"
    ? SETTINGS_NEVER.test(k) || ENGINEER_SETTINGS_NEVER.test(k) || engineerSafetyNever(k)
    : SETTINGS_NEVER.test(k) && !SETTINGS_OPEN.has(k);
export function ownerMayCall(method, url, device) {
    const path = remotePath(url); // decoded as the routes see it; null when spelled to be read as another
    if (path === null)
        return false;
    const m = method.toUpperCase();
    const hit = (rules) => rules.some(([methods, re]) => (methods === "*" || methods.split(",").includes(m)) && re.test(path));
    const opened = openedFor(m, path);
    if (opened && !queryMay(opened, url))
        return false; // (1.78)
    return hit(ALLOWED) && !(device?.role === "engineer" && hit(ENGINEER_NEVER));
}
/** Names of fields that hold a patient's data: an answer with one of them filled in is not sent. */
const PATIENT_KEY = /^(patient|patients|patient_?(id|name|no|code|ref)|mrn|dispenseId|ticketId)$/i;
const EXEMPT_KEY = new Set(["patientStatuses"]);
/** True when the answer holds a patient's field (a number alone, a count, is not one). Looked at to a sane depth. */
export function carriesPatientData(v, depth = 0) {
    if (v == null || typeof v !== "object" || depth > 12)
        return false;
    if (Array.isArray(v))
        return v.some((x) => carriesPatientData(x, depth + 1));
    for (const [k, x] of Object.entries(v)) {
        if (EXEMPT_KEY.has(k))
            continue;
        if (PATIENT_KEY.test(k)) {
            const filled = typeof x === "string" ? x.trim() !== "" : typeof x === "object" ? x != null && (Array.isArray(x) ? x.length > 0 : Object.keys(x).length > 0)
                : typeof x === "number" ? /id$/i.test(k) : false;
            if (filled)
                return true;
        }
        if (carriesPatientData(x, depth + 1))
            return true;
    }
    return false;
}
/* ---------------- the sessions ---------------- */
/** (1.69) One remote session per device: its key → the session's token, and the token → the device it is. */
const sessions = new Map();
const actors = new Map();
/** (tests) */
export function resetOwnerRemote() { sessions.clear(); actors.clear(); active = null; seenNoted.clear(); }
/** The device a remote session's token belongs to; null for a token this server did not hand out since it started. */
export const remoteActor = (token) => actors.get(token) ?? null;
/** The owner as a device with no name (tests, and a session asked for without one). */
const ANY_OWNER = { key: "", name: null, added: null, role: "owner", machines: null, until: null };
/** The remote session's token for `device`: the hospital's own owner account, at its pharmacy. Null when it has no owner account. */
export function ownerSession(device = ANY_OWNER) {
    const u = db().all("SELECT id, role, role_id, location_id FROM users WHERE active = 1 ORDER BY id").find((x) => accessOf(x).owner);
    if (!u)
        return null;
    const expires = toLocalIso(new Date(Date.now() + 12 * 3600_000));
    const token = sessions.get(device.key);
    const s = token ? db().get("SELECT token FROM sessions WHERE token = ? AND device_id = ? AND user_id = ? AND expires_at > ?", [token, OWNER_REMOTE, u.id, nowIso()]) : undefined;
    let made = null;
    db().untracked(() => {
        if (s && token) {
            db().run("UPDATE sessions SET expires_at = ?, last_seen_at = ?, locked_at = NULL WHERE token = ?", [expires, nowIso(), token]);
            made = token;
            return;
        }
        const loc = (u.location_id != null && db().get("SELECT id FROM locations WHERE id = ? AND active = 1", [u.location_id])?.id)
            || db().get("SELECT id FROM locations WHERE active = 1 ORDER BY id LIMIT 1")?.id;
        if (token) {
            actors.delete(token);
            sessions.delete(device.key);
        }
        if (!loc)
            return;
        made = randomBytes(32).toString("hex");
        // remote sessions this server no longer hands out (another start, an old token) go
        const live = [...actors.keys()];
        db().run(`DELETE FROM sessions WHERE device_id = ?${live.length ? ` AND token NOT IN (${live.map(() => "?").join(",")})` : ""}`, [OWNER_REMOTE, ...live]);
        db().run("INSERT INTO sessions(token,user_id,location_id,created_at,expires_at,last_seen_at,device_id) VALUES (?,?,?,?,?,?,?)", [made, u.id, loc, nowIso(), expires, nowIso(), OWNER_REMOTE]);
        sessions.set(device.key, made);
        actors.set(made, device);
    });
    return made;
}
/** When the owner last connected (shown to the hospital's admins), or null. */
export const ownerLastSeen = () => META("owner_remote_seen") || null;
/** The name the hospital's audit log gives an engineer's work (the owner's carries none: it is "the owner"). */
export const remoteByOf = (d) => (d?.role === "engineer" ? d.name || "A support engineer" : undefined);
const seenNoted = new Map();
function noteSeen(d) {
    db().untracked(() => SET("owner_remote_seen", nowIso()));
    // once a session of work (an hour) per device, in the audit log too: the hospital sees who connected
    if (Date.now() - (seenNoted.get(d.key) ?? 0) < 3600_000)
        return;
    seenNoted.set(d.key, Date.now());
    const by = remoteByOf(d);
    db().run("INSERT INTO audit_log(at, action, entity, details) VALUES (?,?,?,?)", [nowIso(), "owner.remote.connect", "system",
        JSON.stringify({ ownerRemote: true, ...(by ? { remoteBy: by, remoteRole: "engineer" } : {}) })]);
}
/* ---------------- (1.69) the hospital sees it while it happens ---------------- */
/** Working in the installation (not the control room's look every two minutes): since when, who, and the last call. */
let active = null;
/** How long after the last call the owner still counts as connected (an open screen calls at least every minute). */
const CONNECTED_FOR_MS = 3 * 60_000;
function noteActive(d, now = Date.now()) {
    const by = remoteByOf(d) ?? null;
    if (!active || now - active.last > CONNECTED_FOR_MS || active.by !== by)
        active = { since: now, last: now, by, role: d.role };
    else
        active.last = now;
}
/**
 * While the owner (or an engineer) works in this installation: since when and who (every screen shows it; /api/local/info
 * on the main server, the heartbeat's answer on a pharmacy PC). Null when nobody is connected.
 */
export function ownerConnected(now = Date.now()) {
    if (!active || now - active.last > CONNECTED_FOR_MS)
        return null;
    return { since: toLocalIso(new Date(active.since)), role: active.role, by: active.by };
}
/**
 * (1.59) The control room's line for this installation (the owner app, docs/OWNER.md): how it is doing — its licence,
 * its pharmacy PCs, its last backup, whether it is locked. Counts and times only: nothing about any patient or person.
 */
export async function ownerHealth() {
    const l = licenceStatus(), lock = lockState();
    const since = toLocalIso(new Date(Date.now() - 15 * 60_000));
    const pcs = db().get(`SELECT COUNT(*) total, COALESCE(SUM(CASE WHEN last_seen_at >= ? THEN 1 ELSE 0 END), 0) online,
       COALESCE(SUM(pending_ops), 0) waiting, COALESCE(SUM(failed_ops), 0) failed FROM nodes WHERE status = 'active'`, [since]);
    const backup = lastBackupAt();
    // (1.71) each pharmacy PC by the pharmacy it serves (not the PC's own name or address): version, last seen, its work waiting
    const pcList = db().all(`SELECT l.name pharmacy, n.version, n.last_seen_at lastSeen, n.pending_ops waiting, n.failed_ops failed
       FROM nodes n LEFT JOIN locations l ON l.id = n.location_id WHERE n.status = 'active' ORDER BY l.name, n.id LIMIT 30`)
        .map((p) => ({ ...p, online: !!p.lastSeen && p.lastSeen >= since }));
    const u = updateStatus();
    return {
        // (1.69) graceUntil: the last day of the grace period, so the owner knows how long is left (FINDINGS #10)
        licence: { state: l.state, expires: l.expires, pharmacyPcs: l.pharmacyPcs, graceUntil: l.graceUntil },
        pcs: { total: pcs?.total ?? 0, online: pcs?.online ?? 0 },
        lastBackup: backup ? toLocalIso(backup) : null,
        // (1.70) the online backup: on, set up, and when the last copy went up (times only)
        offsite: (() => {
            const o = offsiteStatus();
            return { on: o.on, set: o.set, lastUpload: o.lastUpload?.at ?? null, ok: o.lastTry?.ok ?? null,
                // (1.71) the size, the room and the lock against ransomware; copies someone deleted (counts and times only)
                size: o.size, daysThatFit: o.daysThatFit, lockDays: o.lockDays, lockedUntil: o.lockedUntil, lockAvailable: o.lockAvailable, hidden: o.hidden };
        })(),
        // (1.69) lockMessage / lockedSince: what the hospital's screens say while it is locked, and since when (the owner's
        // off switch shows "Locked ✓" only once the installation itself says so)
        locked: lock.locked, lockReason: lock.reason, lockMessage: lock.locked ? (lock.message ?? null) : null, lockedSince: lock.locked ? (lock.since ?? null) : null,
        system: await systemVerdict({ waiting: pcs?.waiting ?? 0, failed: pcs?.failed ?? 0 }),
        update: lastOutcome(),
        // (1.71) a newer version waiting to be installed (the control file's word at the last check), and that check
        updates: { latest: u.latestVersion, available: u.updateAvailable, lastCheckAt: u.lastCheckAt ?? null, lastResult: u.lastResult ?? null, lastError: u.lastError ?? null },
        // (1.71) the licence's hospital name and how many days a pharmacy PC may work without the main server (Move the licence)
        licenceDetails: { hospital: l.hospital ?? null, offlineDays: l.offlineDays ?? null, required: l.required },
        // (1.71) the pharmacy PCs one by one, and the owner's message to the staff while it is on (owner-notice.ts)
        pcList,
        notice: ownerNotice(),
        // (1.71) moved here from another PC (Admin → Network → Move the main server): the old PC's machine code and when,
        // so the owner knows to move the licence to this PC's code
        moved: movedHere(),
        // (1.74) how much it is used, per calendar month (usage.ts: counts only), and the staff's problem reports waiting
        usage: (() => { try {
            return usage();
        }
        catch {
            return null;
        } })(),
        reports: reportCounts(),
        // (1.77) Tables switched on here: the card then opens it in one press
        tables: featureOn("table_editor"),
        // (1.74) the pharmacy PCs over the licence's cap (the newest over it are read only)
        licenceExtra: { overCap: (() => { try {
                return overCapNodes().length;
            }
            catch {
                return 0;
            } })() },
        // the installation's clock, so the control room can tell when it is wrong
        now: Date.now(),
    };
}
/**
 * (1.69) The hospital's own Admin → System health, as counts (FINDINGS #11, comparison #6): its verdict, how many lines
 * are green, amber and red, which lines are not green (their fixed names only: a pharmacy PC's line is "Pharmacy PC",
 * never its name), and a few numbers. Nothing a line's text says (paths, PC names, error text) is sent.
 */
let verdictKept = null;
/** Worked out at most once a minute (a backup folder on a PC that is off takes seconds to give up on). */
function systemVerdict(work) {
    if (!verdictKept || Date.now() - verdictKept.at > 60_000)
        verdictKept = { at: Date.now(), v: systemVerdictNow(work).catch(() => null) };
    return verdictKept.v;
}
async function systemVerdictNow(work) {
    // (imported when asked: the health page reads the phone relay's state, and phone.ts imports this file)
    const { healthReport } = await import("../modules/admin/health.js");
    const r = await healthReport();
    const count = { ok: 0, warn: 0, danger: 0 };
    for (const i of r.items)
        if (i.level !== "info")
            count[i.level]++;
    const problems = r.items.filter((i) => i.level === "warn" || i.level === "danger")
        .map((i) => ({ key: i.key.startsWith("node_") ? "node" : i.key, label: i.key.startsWith("node_") ? "Pharmacy PC" : i.label, level: i.level }))
        .slice(0, 30);
    const check = recentChecks(1)[0];
    const syncIssues = db().get("SELECT COUNT(*) n FROM sync_issues WHERE resolved_at IS NULL")?.n ?? 0;
    return {
        overall: r.overall, at: r.at, count, problems,
        diskFree: freeDiskBytes(), dbBytes: dbFileBytes(),
        syncIssues, waitingWork: work.waiting, failedWork: work.failed,
        backupCheck: check ? { at: check.at, ok: check.ok } : null,
    };
}
/** (tests) */
export function resetOwnerHealth() { verdictKept = null; }
/**
 * (1.74) This PC's System health in counts and line names only (the scrubbing the owner's Control gets: a pharmacy PC's
 * line is "Pharmacy PC", never its name, and no line's text): what a problem report carries (modules/support).
 */
export function healthCounts() {
    const w = db().get("SELECT COALESCE(SUM(pending_ops), 0) waiting, COALESCE(SUM(failed_ops), 0) failed FROM nodes WHERE status = 'active'");
    return systemVerdict({ waiting: w?.waiting ?? 0, failed: w?.failed ?? 0 });
}
const dbPath = () => (db().file === ":memory:" ? null : resolve(process.cwd(), db().file));
const freeDiskBytes = () => { const p = dbPath(); try {
    if (!p)
        return null;
    const s = statfsSync(dirname(p));
    return s.bavail * s.bsize;
}
catch {
    return null;
} };
const dbFileBytes = () => { const p = dbPath(); try {
    return p ? statSync(p).size : null;
}
catch {
    return null;
} };
/**
 * (1.69) What the owner's remote access did in this installation, for the owner's Control and the hospital's admins:
 * the audit log's ownerRemote lines only, and only those that hold nothing about a patient (carriesPatientData, and
 * never a line about a patient, an order or a dispense), each with its plain sentence.
 */
const PATIENT_ENTITY = /patient|order|dispens|walkin|ticket|run|admission|stay/i;
export function ownerLog(limit = 100, describe) {
    const rows = db().all(`SELECT id, at, action, entity, entity_id AS entityId, details, user_id AS userId, location_id AS locationId FROM audit_log
     WHERE details LIKE '%"ownerRemote":true%' ORDER BY id DESC LIMIT ?`, [Math.min(500, Math.max(1, limit)) * 3]);
    const safe = rows.filter((r) => {
        if (r.entity && PATIENT_ENTITY.test(r.entity))
            return false;
        let d;
        try {
            d = r.details ? JSON.parse(r.details) : null;
        }
        catch {
            return false;
        }
        return !carriesPatientData(d);
    }).slice(0, limit);
    const said = describe ? describe(safe) : [];
    return safe.map((r, i) => {
        const d = JSON.parse(r.details ?? "{}");
        return { id: r.id, at: r.at, action: r.action, entity: r.entity, entityId: r.entityId, summary: said[i] ?? null,
            by: typeof d.remoteBy === "string" ? { role: "engineer", name: d.remoteBy } : { role: "owner", name: null } };
    });
}
const refuse = (status, error, code) => ({ status, body: { error, code } });
/** (1.69) Why this device may not come in here now (an engineer's: another installation, or his time is over), or null. */
export function deviceRefusal(d, machine = machineCodeOrNull(), day = today()) {
    if (d.role !== "engineer")
        return null;
    if (deviceEnded(d, day))
        return refuse(403, `This engineer's access ended on ${d.until}`, "access_ended");
    if (d.machines && !(machine && d.machines.includes(machine)))
        return refuse(403, "This engineer's access does not include this installation", "not_your_installation");
    return null;
}
/**
 * One request sealed with `key` (the envelope opened with it, so whoever sent it holds that key). `forward` runs an
 * allowed call in the device's remote session and gives its answer (phone.ts).
 */
export async function ownerAct(key, req, forward) {
    const device = nodeConfig().role === "server" ? ownerDevice(key) : null;
    if (!device)
        return refuse(403, "Refused", "refused");
    const no = deviceRefusal(device);
    if (no)
        return no;
    const allowed = remoteAllowedHere();
    if (allowed)
        noteSeen(device);
    if (req.m == null) {
        // hello: which installation this is, as it says itself; and whether the hospital lets the owner's remote access in
        const code = machineCodeOrNull();
        const hello = { hospital: settingStr("hospital.name") || null, machine: code ? displayCode(code) : null, version: appVersion(), demo: isDemo(db), health: await ownerHealth(), remoteAllowed: allowed };
        // (the same fence as every answer: should a count's name ever look like a patient's field, it is not sent)
        if (carriesPatientData(hello))
            return refuse(403, "This answer holds a patient's data: it is not sent to the owner's remote access", "patient_data");
        return { status: 200, body: hello };
    }
    if (!allowed)
        return refuse(403, "The hospital has turned off the owner's remote access (its Admin → Settings → Security)", "hospital_off");
    const method = String(req.m).toUpperCase(), url = String(req.u ?? "");
    if (!ownerMayCall(method, url, device))
        return device.role === "engineer" && ownerMayCall(method, url)
            ? refuse(403, "Kept for the system's owner: an engineer's access does not include it", "not_engineer")
            : refuse(403, "Not part of the owner's remote access: it is kept to what holds no patient's data", "not_remote");
    if (method === "PUT" && /^\/api\/admin\/settings\/?$/.test(remotePath(url) ?? "") && req.b && typeof req.b === "object") {
        const keys = Object.keys(req.b);
        if (keys.some((k) => SETTINGS_NEVER.test(k) && !(SETTINGS_OPEN.has(k) && device.role === "owner")))
            return refuse(403, "The owner's remote access does not change where backups or the hospital system's files go, nor the hospital's own switch for it", "not_remote");
        const kept = req.b["backup.keep_days"];
        if (kept !== undefined && !(Number(kept) >= settingNum("backup.keep_days")))
            return refuse(403, "From far away backups are only kept for longer, not for fewer days: that would delete some of them", "not_remote");
        if (device.role === "engineer" && keys.some((k) => ENGINEER_SETTINGS_NEVER.test(k)))
            return refuse(403, "Kept for the system's owner: an engineer's access does not change sign-in, network or feature settings, nor the announcement to the staff", "not_engineer");
        if (device.role === "engineer" && keys.some(engineerSafetyNever))
            return refuse(403, "Kept for the system's owner: an engineer's access does not change the patient-safety settings", "not_engineer");
    }
    if (method === "GET" && /^\/api\/local\/info\/?$/.test(remotePath(url) ?? ""))
        return { status: 200, body: ownerLocalInfo() };
    const t = ownerSession(device);
    if (!t)
        return refuse(409, "This installation has no active owner account (or no pharmacy) to work as", "no_owner_account");
    noteActive(device);
    let a = await forward(t, method, url, req.b);
    // (1.78) an opened report or record: its staff's free text is taken out, and only an answer that can be looked through
    // leaves (a file is the hospital's to make)
    const opened = openedFor(method, remotePath(url) ?? "");
    if (opened && a.status < 400) {
        if (a.body && typeof a.body === "object" && "$file" in a.body)
            return refuse(403, "Not part of the owner's remote access: it is kept to what holds no patient's data", "not_remote");
        a = { ...a, body: withoutNotes(a.body, new Set(opened.blank)) };
    }
    // (1.77) the one exception: Tables, while the hospital's administrator has opened patients' tables to the owner
    if (a.status < 400 && carriesPatientData(a.body) && !(isTablesPath(remotePath(url) ?? "") && patientsUntil()))
        return refuse(403, "This answer holds a patient's data: it is not sent to the owner's remote access", "patient_data");
    return a;
}
