// The demo hospital starts every day afresh (release 1.17): at midnight a main server running the demo data goes back
// to the demo's patients and dispensing, with today's dates. A demo whose midnight was missed (the PC was off) catches
// up a minute after it starts.
//
// Since 1.55 the hospital's setup is kept (a hospital trying the demo sets it up as its own: the logo, settings, the
// catalogue and kits, the accounts, the phones): only patients, their orders and dispensing, walk-ins, stock and the
// day-to-day records start over (KEPT below lists what stays).
//
// How: a new, empty database (same key) is built next to the live one; what must be there before the demo is loaded
// is copied into it — the owner's accounts, this server's licence, keys and identity (schema_meta), and the pharmacy
// PCs connected to it (nodes) — it replaces the live database (the old one is kept as <file>.previous), and the demo
// data is loaded into it exactly as the first-run "Demo data" choice does. Then the hospital's setup is copied back
// from the old database over the demo's own. Requests that arrive meanwhile are told to try again in a minute. Never
// runs on anything but a demo main server.
import { writeMark } from "./generation.js";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Db, db, replaceDb } from "../db/index.js";
import { isDemo } from "../db/demo.js";
import { nowIso, toLocalDate } from "../lib/time.js";
import { loadFirstData } from "./first-run.js";
import { nodeConfig } from "./node-config.js";
import { appRoot } from "./paths.js";
/**
 * The setup kept through the nightly reset, copied back from the old database. "merge": its rows replace the demo's rows
 * with the same key and the demo's others stay (the demo's patients and history point at them); "replace": the old
 * database's rows only (so what was removed stays removed).
 */
export const KEPT = [
    ["settings", "merge"], // the hospital's name, logo, features, defaults
    ["roles", "merge"], ["users", "merge"], ["sessions", "replace"], // accounts and who is signed in (phones need it)
    ["phone_devices", "replace"], ["ui_layouts", "replace"], // linked phones; screen and label layouts
    ["locations", "merge"], ["departments", "merge"],
    ["dispense_types", "merge"], ["dose_times", "merge"], ["frequencies", "merge"], ["order_types", "merge"],
    ["routes", "merge"], ["patient_statuses", "merge"],
    ["items", "merge"], ["item_barcodes", "replace"], ["item_renal_rules", "replace"], ["interaction_rules", "replace"], ["knowledge_rules", "replace"], ["knowledge_decisions", "replace"], ["suppliers", "merge"],
    ["operations", "merge"], ["operation_kits", "merge"], ["operation_kit_lines", "replace"], ["operation_kit_exclusions", "replace"],
    ["rx_templates", "merge"], ["rx_template_lines", "replace"], ["order_templates", "merge"], ["order_template_lines", "replace"],
    // (1.75) the formulary, the lists' yearly approvals and the DDD corrections are the hospital's own setup
    ["formulary_versions", "replace"], ["formulary_items", "replace"], ["formulary_changes", "replace"], ["safety_list_approvals", "replace"], ["ddd_items", "replace"],
    ["fridges", "merge"], ["carts", "merge"], ["cart_items", "replace"], ["inspection_areas", "merge"], ["inspection_items", "merge"], ["his_maps", "replace"],
    // (1.78) policies the hospital wrote while trying the demo
    ["policies", "merge"], ["policy_versions", "merge"], ["policy_files", "merge"],
    // (1.78) the hospital's tests and limits, what it wants watched, and its IV preparation cards
    ["lab_tests", "merge"], ["lab_monitor_rules", "replace"], ["iv_cards", "replace"],
];
/** What is replacing the demo's database now: its reset, or the hospital's real one (real-use.ts); null: nothing. */
let rebuilding = null;
/** The answer to every request while the demo's database is being replaced (app.ts), or null. */
export const demoBusy = () => rebuilding === "reset" ? "The demo is being reset to its starting data — try again in a minute"
    : rebuilding === "real_use" ? "The system is being prepared for real use: try again in a minute" : null;
/** Runs one replacement of the demo's database at a time. */
export async function replacingDemo(what, work) {
    if (rebuilding)
        throw new Error(rebuilding === "reset" ? "The demo is already being reset" : "The system is already being prepared for real use");
    rebuilding = what;
    try {
        return await work();
    }
    finally {
        rebuilding = null;
    }
}
/** Copies the rows of `table` matching `where` from one database to another (the columns both have; `set` overrides some). */
export function copyRows(from, to, table, where = "1 = 1", args = [], set = {}, verb = "INSERT OR IGNORE") {
    const cols = (d) => new Set(d.all(`PRAGMA table_info(${table})`).map((c) => c.name));
    const theirs = cols(to);
    const shared = [...cols(from)].filter((c) => theirs.has(c));
    if (!shared.length)
        return 0;
    let n = 0;
    for (const r of from.all(`SELECT ${shared.join(",")} FROM ${table} WHERE ${where}`, args)) {
        to.run(`${verb} INTO ${table}(${shared.join(",")}) VALUES (${shared.map(() => "?").join(",")})`, shared.map((c) => (c in set ? set[c] : r[c]) ?? null));
        n++;
    }
    return n;
}
const quoted = (n) => `"${n.replace(/"/g, '""')}"`;
/** Every column that points at another table's id: [table, column, the table it points at]. */
function links(d) {
    return d.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
        .flatMap(({ name }) => d.all(`PRAGMA foreign_key_list(${quoted(name)})`).map((f) => [name, f.from, f.table]));
}
/**
 * (1.78) The fresh demo may number the same row differently: an account made before the demo's own moves theirs up. The
 * hospital's row then takes the place of the demo's with the same name and brings its own number, so whatever points at
 * the demo's number is pointed at the hospital's first. Without this, the demo's history named people who were gone.
 */
function followNumbers(from, to, table, all) {
    const cols = to.all(`PRAGMA table_info(${quoted(table)})`);
    if (cols.filter((c) => c.pk).length !== 1 || !cols.some((c) => c.pk && c.name === "id" && /INT/i.test(c.type)))
        return;
    const theirs = new Set(from.all(`PRAGMA table_info(${quoted(table)})`).map((c) => c.name));
    const keys = to.all(`PRAGMA index_list(${quoted(table)})`).filter((i) => i.unique && !i.partial)
        .map((i) => to.all(`PRAGMA index_info(${quoted(i.name)})`).map((c) => c.name))
        .filter((k) => k.length > 0 && k.every((c) => c !== null && theirs.has(c)));
    const moved = new Map();
    for (const k of keys) {
        const list = k.map(quoted).join(","), at = new Map();
        const said = (r) => (k.some((c) => r[c] == null) ? null : JSON.stringify(k.map((c) => r[c])));
        for (const r of from.all(`SELECT id, ${list} FROM ${quoted(table)}`)) {
            const v = said(r);
            if (v)
                at.set(v, r.id);
        }
        for (const r of to.all(`SELECT id, ${list} FROM ${quoted(table)}`)) {
            const v = said(r), id = v ? at.get(v) : undefined;
            if (id !== undefined && id !== r.id && !moved.has(r.id))
                moved.set(r.id, id);
        }
    }
    if (!moved.size)
        return;
    // in one statement for each column: a number that is both an old one and a new one is not moved twice
    const map = JSON.stringify([...moved]);
    for (const [t, c] of all.filter(([, , parent]) => parent === table))
        to.run(`WITH m(a, b) AS (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?))
      UPDATE ${quoted(t)} SET ${quoted(c)} = (SELECT b FROM m WHERE a = ${quoted(c)}) WHERE ${quoted(c)} IN (SELECT a FROM m)`, [map]);
}
/** Copies the hospital's setup (KEPT) from the database before the reset into the fresh demo. */
function keepSetup(from, to) {
    const kept = {};
    const has = (d, t) => !!d.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", [t]);
    // rows are replaced whole: no cascades meanwhile (the result is checked below)
    to.raw.pragma("foreign_keys = OFF");
    try {
        const all = links(to);
        to.tx(() => {
            for (const [t, how] of KEPT) {
                if (!has(from, t) || !has(to, t))
                    continue;
                if (how === "merge")
                    followNumbers(from, to, t, all);
                if (how === "replace")
                    to.run(`DELETE FROM ${t}`);
                kept[t] = copyRows(from, to, t, "1 = 1", [], {}, "INSERT OR REPLACE");
            }
            // the demo's flag and day are the fresh database's own
            to.run("INSERT INTO settings(key,value) VALUES ('system.demo','1') ON CONFLICT(key) DO UPDATE SET value = excluded.value");
            // anything kept that now points nowhere (a demo pharmacy removed, ...) goes, rather than break the database
            for (const v of to.all("PRAGMA foreign_key_check")) {
                if (KEPT.some(([t]) => t === v.table) && v.rowid != null)
                    to.run(`DELETE FROM ${v.table} WHERE rowid = ?`, [v.rowid]);
            }
        });
    }
    finally {
        to.raw.pragma("foreign_keys = ON");
    }
    return kept;
}
/** Rebuilds the demo hospital from the demo data, keeping the hospital's setup. Returns what the fresh demo holds. */
export async function resetDemo(now = new Date()) {
    if (nodeConfig().role !== "server" || !isDemo(db))
        throw new Error("Only a demo main server resets itself");
    if (!existsSync(join(appRoot(), "db", "pharmacy_demo.sqlite")))
        throw new Error("The demo data is not part of this install");
    // (1.75) a demo database put back on a server in real use is looked at, not run: its midnight would write over the
    // real database that was put aside for it (<file>.previous)
    if (nodeConfig().realUseSince)
        throw new Error("This server is in real use: the demo does not start over here");
    return replacingDemo("reset", async () => {
        const cur = db();
        const tmp = `${cur.file}.demo-reset`;
        for (const ext of ["", "-wal", "-shm"])
            rmSync(tmp + ext, { force: true });
        const fresh = new Db(tmp, cur.key);
        let keptOwners = 0;
        try {
            fresh.migrate();
            // the rows kept point at pharmacies and accounts the demo import brings back with the same IDs: checked by then
            fresh.raw.pragma("foreign_keys = OFF");
            fresh.tx(() => {
                // this server's identity, licence, keys and update state; the new database's own bookkeeping wins
                copyRows(cur, fresh, "schema_meta");
                copyRows(cur, fresh, "nodes");
                copyRows(cur, fresh, "fleet_hospitals");
                // (1.78) how this server itself did, day by day, and its last errors: about the PC, not the demo's work
                copyRows(cur, fresh, "care_days");
                copyRows(cur, fresh, "error_log");
                // the owner's accounts, with the owner role of the new database (everyone signs in again afterwards)
                const ownerRole = (d) => d.get("SELECT id FROM roles WHERE key = 'owner'")?.id ?? null;
                const owners = cur.all("SELECT id FROM users WHERE role_id = ?", [ownerRole(cur)]).map((u) => u.id);
                for (const id of owners) {
                    copyRows(cur, fresh, "users", "id = ?", [id], { role_id: ownerRole(fresh) });
                }
                keptOwners = owners.length;
            });
        }
        finally {
            fresh.close();
        }
        replaceDb(tmp);
        // (1.74) a fresh demo is not a restore: its high-water mark starts again (its generation is kept, so the PCs do not
        // send their kept work into it)
        writeMark();
        const r = await loadFirstData({ kind: "demo" });
        const before = new Db(`${db().file}.previous`, db().key);
        let kept = {};
        try {
            kept = keepSetup(before, db());
        }
        finally {
            before.close();
        }
        db().run("INSERT INTO audit_log(at, action, entity, details) VALUES (?,?,?,?)", [nowIso(), "demo.reset", "system", JSON.stringify({ day: toLocalDate(now), keptOwners, counts: r.counts, kept })]);
        const patients = db().get("SELECT COUNT(*) AS n FROM patients WHERE active = 1")?.n ?? 0;
        return { patients, keptOwners, kept };
    });
}
/** Milliseconds to the next local midnight (plus half a minute, clear of the day change). */
export function msToMidnight(now = new Date()) {
    const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 30);
    return next.getTime() - now.getTime();
}
/** Whether the demo was last made current on an earlier day than today (a missed midnight). */
export function demoIsStale(now = new Date()) {
    const day = db().get("SELECT value FROM schema_meta WHERE key = 'demo_day'")?.value;
    return day !== toLocalDate(now);
}
/** Main server: reset the demo each midnight, and once soon after starting if a midnight was missed. */
export function startDemoResetSchedule() {
    const run = () => { if (isDemo(db) && !nodeConfig().realUseSince)
        void resetDemo().catch((e) => console.error("demo reset failed:", e?.message ?? e)); };
    const schedule = () => setTimeout(() => { run(); schedule(); }, msToMidnight()).unref();
    schedule();
    setTimeout(() => { if (isDemo(db) && demoIsStale())
        run(); }, 60_000).unref();
}
