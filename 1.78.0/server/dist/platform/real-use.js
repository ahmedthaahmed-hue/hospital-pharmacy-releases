// (1.75) "Start real use": the demo hospital becomes the hospital's own system, from its own screen. Until 1.75 the
// program had to be removed and its data folder deleted by hand. Three starts (docs/TUTORIAL.md → Leaving the demo):
//   keep    what was set up here stays (pharmacies, catalogue, templates, …), without a single patient, order,
//           dispense, batch, record, message or audit row of the demo;
//   access  the old Access system's data (first-run.ts, as in the setup wizard);
//   empty   one pharmacy and the usual lookups (the same).
// In all three the hospital's own accounts and roles, its settings, its logo and its screen and label layouts stay, and
// so do the licence, the keys, this server's identity and the pharmacy PCs. The demo's own accounts and badges, and
// what the demo made up (db/demo.ts removeDemoMadeUp), never do.
//
// How: the new database is built whole in a file beside the live one, checked, and put in the live one's place in one
// step (db/index.ts swapDb). Power lost at any point leaves the demo or the finished new database, and nothing to
// repair. The demo's database is kept first as demo-hospital-<time>.sqlite in the data folder.
//
// Pharmacy PCs: the work they did on the demo must never reach the real database. A PC says with its work whether its
// copy is the demo's (hub.ts /replay drops that), and forgets the demo's work itself as soon as the main server says it
// is no longer a demo (pharmacy-agent.ts leaveDemo).
import { closeSync, existsSync, fsyncSync, openSync, renameSync, rmSync, statfsSync, statSync } from "node:fs";
import { Db, db, swapDb } from "../db/index.js";
import { DEMO_PASSWORD, dropDemoBadges, isDemo, isDemoAccount, removeDemoMadeUp } from "../db/demo.js";
import { hashShort, verifyPassword } from "../auth/passwords.js";
import { HttpError } from "../lib/http.js";
import { fold } from "../lib/fold.js";
import { nowIso, toLocalIso } from "../lib/time.js";
import { randomUUID } from "node:crypto";
import { withScope } from "./clock.js";
import { copyRows, replacingDemo } from "./demo-reset.js";
import { loadFirstData } from "./first-run.js";
import { writeMark } from "./generation.js";
import { nodeConfig, updateNodeConfig } from "./node-config.js";
import { dataDir, dataPath } from "./paths.js";
/**
 * Every table, and what becomes of its rows when real use starts. A new table must be added here (real-use.test.ts
 * fails until it is): ask whether a row in it could be about a demo patient, its stock or its records ("gone"), or is
 * something the hospital set up ("setup").
 *   always  copied in all three starts
 *   setup   copied when the setup made here is kept; made anew by the other two
 *   gone    never copied
 */
export const TABLES = {
    // this server, its pharmacy PCs, the accounts, how the system looks and works
    schema_meta: "always", nodes: "always", fleet_hospitals: "always",
    settings: "always", ui_layouts: "always", roles: "always", users: "always", sessions: "always", phone_devices: "always",
    // the hospital's setup
    locations: "setup", departments: "setup", dispense_types: "setup", order_types: "setup", dose_times: "setup", frequencies: "setup",
    routes: "setup", patient_statuses: "setup", chat_rooms: "setup",
    items: "setup", item_barcodes: "setup", item_renal_rules: "setup", interaction_rules: "setup", knowledge_rules: "setup", knowledge_decisions: "setup",
    suppliers: "setup", operations: "setup", operation_kits: "setup", operation_kit_lines: "setup", operation_kit_exclusions: "setup",
    rx_templates: "setup", rx_template_lines: "setup", order_templates: "setup", order_template_lines: "setup",
    fridges: "setup", carts: "setup", cart_items: "setup", his_maps: "setup",
    formulary_versions: "setup", formulary_items: "setup", formulary_changes: "setup", safety_list_approvals: "setup", ddd_items: "setup",
    inspection_areas: "setup", inspection_items: "setup",
    lab_tests: "setup", lab_monitor_rules: "setup", iv_cards: "setup",
    // patients and their care
    patients: "gone", patient_allergies: "gone", medication_orders: "gone", order_edits_after_dispense: "gone", dispensed_slots: "gone",
    dispenses: "gone", dispense_runs: "gone", walkin_tickets: "gone", walkin_lines: "gone", safety_alerts: "gone", interventions: "gone",
    abx_approvals: "gone", abx_reviews: "gone", med_recs: "gone", med_rec_lines: "gone",
    lab_results: "gone", lab_monitor_skips: "gone", iv_preps: "gone", iv_prep_lines: "gone", iv_prep_outcomes: "gone",
    // stock, and what is counted from it (the minimum and maximum levels are the demo's, set from its own stock)
    batches: "gone", stock_movements: "gone", batch_holds: "gone", stock_levels: "gone", stock_owed: "gone",
    transfers: "gone", transfer_lines: "gone", transfer_batches: "gone",
    purchase_orders: "gone", purchase_order_lines: "gone", supplier_returns: "gone",
    supplier_invoices: "gone", supplier_invoice_lines: "gone", supplier_invoice_receipts: "gone", supplier_payments: "gone",
    need_plans: "gone", need_plan_lines: "gone", item_requests: "gone",
    // records, messages, the audit log
    cd_checks: "gone", cd_waste: "gone", fridge_readings: "gone", cart_checks: "gone", cart_check_lines: "gone",
    adr_reports: "gone", adr_medicines: "gone", med_errors: "gone", med_error_items: "gone", inspections: "gone", inspection_results: "gone",
    // (1.78) the pharmacy desk: the policies are the hospital's own setup (the demo's examples go: removeDemoPolicies)
    policies: "setup", policy_versions: "setup", policy_files: "setup", policy_reads: "gone", training_records: "gone",
    shift_handovers: "gone", shift_notes: "gone", tasks: "gone", task_done: "gone", drug_questions: "gone", drug_question_items: "gone",
    destruction_records: "gone", destruction_lines: "gone", shortage_notices: "gone", shortage_notice_lines: "gone",
    chat_messages: "gone", chat_presence: "gone", problem_reports: "gone", audit_log: "gone",
    his_files: "gone", his_messages: "gone",
    // bookkeeping about the demo's rows and its backups
    applied_ops: "gone", replay_ids: "gone", id_aliases: "gone", press_ids: "gone", outbox: "gone", sent_ops: "gone",
    care_days: "gone", error_log: "gone", // (1.78)
    table_edits: "gone", table_views: "gone", sync_failures: "gone", sync_issues: "gone", backup_checks: "gone", offsite_backups: "gone",
};
/** Lines of schema_meta that are about the demo's data, not about this server. */
const META_GONE = /^(migration:|demo_day$|legacy_|snapshot_revision$|label_size_|his_export_|real_use)/;
export const REAL_USE_KEY = "real_use";
/** Which PCs have been given a copy since real use started (hub.ts). */
const SERVED_KEY = "real_use_served";
/** When and how this server left the demo, or null. */
export function realUse(d = db()) {
    try {
        return JSON.parse(d.get("SELECT value FROM schema_meta WHERE key = ?", [REAL_USE_KEY])?.value ?? "null");
    }
    catch {
        return null;
    }
}
/** The same for the screens, with the kept demo's full path (null: never the demo, or the file is gone). */
export function keptDemo() {
    const u = nodeConfig().role === "server" ? realUse() : null;
    return u && { at: u.at, start: u.start, file: existsSync(dataPath(u.demoFile)) ? dataPath(u.demoFile) : null };
}
function accounts(d) {
    const all = d.all(`SELECT u.id, u.username, u.display_name, u.password_hash, u.active, r.name AS role_name FROM users u LEFT JOIN roles r ON r.id = u.role_id ORDER BY u.id`);
    const mine = [], demo = [];
    for (const u of all)
        (isDemoAccount(u) ? demo : mine).push({ id: u.id, username: u.username, displayName: u.display_name, roleName: u.role_name, active: u.active });
    return { mine, demo };
}
/** What the wizard shows before anything is done. */
export function realUsePreview(userId) {
    const d = db();
    const n = (t, where = "1 = 1") => d.get(`SELECT COUNT(*) n FROM ${t} WHERE ${where}`).n;
    const { mine, demo } = accounts(d);
    return {
        accounts: mine, demoAccounts: demo,
        /** the administrator doing this is signed in with a demo account */
        asDemoAccount: demo.some((u) => u.id === userId),
        goes: { patients: n("patients"), orders: n("medication_orders"), dispenses: n("dispenses"), batches: n("batches") },
        setup: { pharmacies: n("locations", "active = 1"), departments: n("departments", "active = 1"), items: n("items", "active = 1"),
            templates: n("rx_templates", "active = 1") + n("order_templates", "active = 1"), kits: n("operation_kits", "active = 1") },
        pcs: d.all(`SELECT n.name, l.name AS pharmacy, n.status, n.version, n.pending_ops AS pendingOps, n.last_seen_at AS lastSeenAt
      FROM nodes n LEFT JOIN locations l ON l.id = n.location_id ORDER BY n.name`),
        dataDir: dataDir(),
    };
}
const has = (d, t) => !!d.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", [t]);
/**
 * Copies what stays from the demo's database into the new one, which already holds its own starting data (all three
 * kinds; nothing for "keep"). Runs with foreign keys off; checked afterwards.
 */
function copyWhatStays(from, to, start, adminId) {
    const keep = start.kind === "keep";
    const { mine, demo } = accounts(from);
    const gone = new Set(demo.map((u) => u.id));
    const copied = [];
    const copy = (t, where = "1 = 1") => {
        if (!has(from, t) || !has(to, t))
            return;
        to.run(`DELETE FROM ${t}`);
        copyRows(from, to, t, where, [], {}, "INSERT OR REPLACE");
        copied.push(t);
    };
    // this server's own lines of schema_meta; the new database's bookkeeping (its migrations) is its own
    for (const r of from.all("SELECT key, value FROM schema_meta"))
        if (!META_GONE.test(r.key))
            to.run("INSERT OR IGNORE INTO schema_meta(key, value) VALUES (?, ?)", [r.key, r.value]);
    copy("nodes");
    copy("fleet_hospitals");
    copy("roles");
    copy("ui_layouts");
    const ids = mine.map((u) => u.id).join(",") || "0";
    copy("users", `id IN (${ids})`);
    copy("sessions", `user_id IN (${ids})`);
    copy("phone_devices", `user_id IN (${ids})`);
    if (gone.size)
        to.run(`DELETE FROM ui_layouts WHERE scope = 'user' AND scope_id IN (${[...gone].join(",")})`);
    copyRows(from, to, "settings", "key <> 'system.demo'", [], {}, "INSERT OR REPLACE");
    // the opening stock (and, on an empty start, everything else) comes in from Excel
    to.run("INSERT INTO settings(key, value) VALUES ('feature.data_import', '1') ON CONFLICT(key) DO UPDATE SET value = '1'");
    if (keep)
        for (const [t, how] of Object.entries(TABLES))
            if (how === "setup")
                copy(t);
    // another set of pharmacies: accounts, PCs and screen layouts follow theirs by name, and with one pharmacy only, go to it
    if (!keep) {
        const theirs = to.all("SELECT id, name FROM locations WHERE active = 1");
        const target = new Map();
        for (const l of from.all("SELECT id, name FROM locations"))
            target.set(l.id, theirs.length === 1 ? theirs[0].id : theirs.find((t) => fold(t.name) === fold(l.name))?.id ?? null);
        for (const t of ["users", "nodes", "phone_devices", "sessions"])
            for (const r of to.all(`SELECT rowid AS rid, location_id AS loc FROM ${t} WHERE location_id IS NOT NULL`)) {
                const loc = target.get(r.loc) ?? null;
                if (loc == null && t === "sessions")
                    to.run("DELETE FROM sessions WHERE rowid = ?", [r.rid]); // (he signs in again)
                else
                    to.run(`UPDATE ${t} SET location_id = ? WHERE rowid = ?`, [loc, r.rid]);
            }
        const own = from.all("SELECT scope_id, key, data, updated_at, updated_by FROM ui_layouts WHERE scope = 'location'");
        to.run("DELETE FROM ui_layouts WHERE scope = 'location'");
        for (const l of own)
            if (target.get(l.scope_id) != null)
                to.run("INSERT OR IGNORE INTO ui_layouts(scope, scope_id, key, data, updated_at, updated_by) VALUES ('location',?,?,?,?,?)", [target.get(l.scope_id), l.key, l.data, l.updated_at, l.updated_by]);
    }
    // PCs: what was waiting on them was demo work; one connected by a demo account is the administrator's now
    to.run("UPDATE nodes SET pending_ops = 0, failed_ops = 0, last_work_at = NULL, clock_back = NULL");
    to.run(`UPDATE nodes SET registered_by = ? WHERE registered_by IS NOT NULL AND registered_by NOT IN (SELECT id FROM users)`, [adminId]);
    // "made by" a demo account: nobody
    for (const t of copied) {
        if (t === "users" || t === "nodes")
            continue;
        // (an account by a reference to users, or an old column without one; a name written as text, "approved_by", is not one)
        const refs = new Set(to.all(`PRAGMA foreign_key_list(${t})`).filter((f) => f.table === "users").map((f) => f.from));
        for (const c of to.all(`PRAGMA table_info(${t})`))
            if (!c.pk && (refs.has(c.name) || (/_by$/.test(c.name) && /INT/i.test(c.type))))
                to.run(`UPDATE ${t} SET ${c.name} = ? WHERE ${c.name} IS NOT NULL AND ${c.name} NOT IN (SELECT id FROM users)`, [c.notnull ? adminId : null]);
    }
    const madeUp = keep ? removeDemoMadeUp(to) : {};
    dropDemoBadges(to);
    // an account the hospital made, with the demo's published password: nobody signs in with that any more
    const needPassword = [];
    for (const u of to.all("SELECT id, username, password_hash FROM users"))
        if (verifyPassword(DEMO_PASSWORD, u.password_hash)) {
            to.run("UPDATE users SET password_hash = ?, must_change_password = 1 WHERE id = ?", [hashShort(randomUUID()), u.id]);
            to.run("DELETE FROM sessions WHERE user_id = ?", [u.id]);
            needPassword.push(u.username);
        }
    // New rows get numbers the demo never used: nothing that still remembers a demo row by its number (a screen left
    // open, a pharmacy PC, the hospital system's export) can take a real one for it.
    for (const s of from.all("SELECT name, seq FROM sqlite_sequence")) {
        if (!has(to, s.name))
            continue;
        if (to.get("SELECT 1 FROM sqlite_sequence WHERE name = ?", [s.name]))
            to.run("UPDATE sqlite_sequence SET seq = MAX(seq, ?) WHERE name = ?", [s.seq, s.name]);
        else
            to.run("INSERT INTO sqlite_sequence(name, seq) VALUES (?, ?)", [s.name, s.seq]);
    }
    // a setup row that points at something no longer there (a kit of a department removed long ago): left out
    const copiedSet = new Set(copied);
    for (let i = 0; i < 5; i++) {
        const bad = to.all("PRAGMA foreign_key_check").filter((v) => copiedSet.has(v.table) && v.rowid != null);
        if (!bad.length)
            break;
        for (const v of bad)
            to.run(`DELETE FROM ${v.table} WHERE rowid = ?`, [v.rowid]);
    }
    return { mine, demo, madeUp, needPassword };
}
/** Refuses a new database that is not whole, or that still holds anything of the demo. */
function check(d, adminId) {
    const bad = (why) => { throw new Error(`The new database is not right (${why}): nothing was changed`); };
    if (isDemo(() => d))
        bad("it is still the demo");
    if (d.all("PRAGMA foreign_key_check").length)
        bad("a record points at nothing");
    if (d.get("PRAGMA quick_check")?.quick_check !== "ok")
        bad("damaged");
    if (!d.get("SELECT 1 FROM locations WHERE active = 1"))
        bad("no pharmacy");
    if (!d.get("SELECT 1 FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = ? AND u.active = 1 AND r.key = 'owner'", [adminId]))
        bad("no administrator");
    for (const u of d.all("SELECT username, display_name, password_hash FROM users"))
        if (isDemoAccount(u))
            bad("a demo account");
    if (d.get("SELECT 1 FROM batches WHERE batch_no LIKE 'DEMO-%'"))
        bad("demo stock");
}
const stamp = () => toLocalIso(new Date()).slice(0, 16).replace("T", "-").replace(":", "");
/** Starts real use. `adminId`: the hospital administrator doing it (his password and confirmation checked by the route). */
export async function startRealUse(start, adminId, at = () => { }) {
    if (nodeConfig().role !== "server")
        throw new HttpError(409, "Start real use on the main server");
    if (!isDemo(db))
        throw new HttpError(409, "This is not the demo hospital: it is already in real use");
    if (accounts(db()).demo.some((u) => u.id === adminId))
        throw new HttpError(409, "You are signed in with a demo account, which does not stay. Sign in with your own administrator account first");
    const size = statSync(db().file).size;
    const disk = statfsSync(dataDir());
    if (disk.bavail * disk.bsize < size * 2.5 + 200 * 1024 * 1024)
        throw new HttpError(507, "The disk is almost full: make room on this PC first, then try again");
    return replacingDemo("real_use", async () => {
        const cur = db();
        const tmp = `${cur.file}.real-use`;
        const clean = () => { for (const ext of ["", "-wal", "-shm"])
            rmSync(tmp + ext, { force: true }); };
        clean();
        try {
            const now = nowIso();
            let demoFile = `demo-hospital-${stamp()}.sqlite`;
            for (let i = 2; existsSync(dataPath(demoFile)); i++)
                demoFile = `demo-hospital-${stamp()}-${i}.sqlite`;
            const next = new Db(tmp, cur.key);
            let result;
            try {
                next.migrate();
                const first = start.kind === "keep" ? null
                    // (in a scope of its own: the old system's orders were written by nobody here, not by who presses the button)
                    : await withScope({}, () => loadFirstData(start, next));
                next.raw.pragma("foreign_keys = OFF");
                const r = next.tx(() => copyWhatStays(cur, next, start, adminId));
                next.raw.pragma("foreign_keys = ON");
                const use = { at: now, start: start.kind, demoFile };
                next.run("INSERT OR REPLACE INTO schema_meta(key, value) VALUES (?, ?)", [REAL_USE_KEY, JSON.stringify(use)]);
                result = {
                    start: start.kind === "accdb" ? "access" : start.kind, demoFile: dataPath(demoFile), counts: first?.counts ?? null, standard: first?.standard ?? null,
                    accounts: r.mine.map((u) => u.username), removedAccounts: r.demo.map((u) => u.username), needPassword: r.needPassword,
                    // (another set of pharmacies: accounts and PCs whose own has no namesake in it)
                    noPharmacy: start.kind === "keep" ? [] : next.all("SELECT username FROM users WHERE location_id IS NULL AND id <> ?", [adminId]).map((u) => u.username),
                    pcsNoPharmacy: next.all("SELECT name FROM nodes WHERE location_id IS NULL").map((n) => n.name),
                    pcs: next.get("SELECT COUNT(*) n FROM nodes").n, madeUp: r.madeUp,
                };
                next.run("INSERT INTO audit_log(at, user_id, action, entity, details) VALUES (?,?,?,?,?)", [now, adminId, "setup.real_use", "system",
                    JSON.stringify({ start: start.kind, demoFile, accounts: result.accounts, removedAccounts: result.removedAccounts, madeUp: r.madeUp })]);
                check(next, adminId);
                next.raw.exec("VACUUM");
            }
            finally {
                next.close();
            }
            at("built");
            // the demo's database, whole, under its own name (the same key: Admin → Network → Recovery key opens it elsewhere)
            const kept = dataPath(`${demoFile}.tmp`);
            cur.snapshotTo(kept);
            const fd = openSync(kept, "r+");
            try {
                fsyncSync(fd);
            }
            finally {
                closeSync(fd);
            }
            renameSync(kept, dataPath(demoFile));
            at("demo_kept");
            swapDb(tmp);
            at("swapped");
            noteRealUse();
            return result;
        }
        finally {
            clean();
        }
    });
}
/**
 * After the swap, and at every start (the PC may have stopped right after it): real use is remembered in node.json too,
 * where a demo database put back later cannot undo it. The database is a new one, not a backup put back by hand: its
 * high-water mark starts again (generation.ts), so the PCs are not asked for the work they kept.
 */
export function noteRealUse() {
    const u = realUse();
    if (!u || nodeConfig().realUseSince)
        return;
    writeMark();
    updateNodeConfig({ realUseSince: u.at });
}
/** Whether a database file may take the place of this server's: the demo's never does once real work is in it. */
export function refuseDemoOver(d) {
    if (!isDemo(() => d) || isDemo(db))
        return;
    if (nodeConfig().realUseSince || db().get("SELECT 1 FROM patients") || db().get("SELECT 1 FROM items"))
        throw new HttpError(409, "This is a copy of the demo hospital, with made-up patients. This server is in real use, so it was not restored. To look at the demo again, use another PC");
}
/* ---------------- the pharmacy PCs' demo work (hub.ts) ---------------- */
/** Remembers that this PC was given a copy of the real database (only needed for PCs that do not say what they hold). */
export function noteServed(nodeId) {
    if (!realUse())
        return;
    const m = served();
    if (m[nodeId])
        return;
    db().untracked(() => db().run("INSERT OR REPLACE INTO schema_meta(key, value) VALUES (?, ?)", [SERVED_KEY, JSON.stringify({ ...m, [nodeId]: toLocalIso(new Date()) })]));
}
const served = () => { try {
    return JSON.parse(db().get("SELECT value FROM schema_meta WHERE key = ?", [SERVED_KEY])?.value ?? "{}");
}
catch {
    return {};
} };
/**
 * Whether the work a pharmacy PC sends was done on the demo's copy: it says so itself (`copy`, 1.75). A PC on an older
 * version says nothing: its work is the demo's until it has been given a copy of the real database; work it did before
 * it was given one is not taken either, but said to be so ("unsure": its clock may be behind).
 */
export function isDemoWork(copy, nodeId, at) {
    if (isDemo(db))
        return null;
    if (copy === "demo" || copy === "real")
        return copy === "demo" ? "demo" : null;
    const u = realUse();
    if (!u)
        return null;
    const n = db().get("SELECT registered_at FROM nodes WHERE id = ?", [nodeId]);
    if (!n || n.registered_at >= u.at)
        return null;
    const given = served()[nodeId];
    return !given ? "demo" : at < given ? "unsure" : null;
}
