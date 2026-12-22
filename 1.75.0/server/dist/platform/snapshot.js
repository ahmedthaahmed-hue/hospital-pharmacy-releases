// A pharmacy PC's copy of the database (GET /api/sync/snapshot, platform/hub.ts). Making one rewrites the whole
// database file several times — seconds on years of history — so the sync route makes it in a worker thread, one copy
// at a time, and the main server keeps answering everyone meanwhile (release 1.35). The plan (whose secrets stay, which
// pharmacy) is worked out on the main thread, from the live database and its roles; the worker only works on files.
import Database from "better-sqlite3-multiple-ciphers";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { db, encryptInPlace, openEncrypted } from "../db/index.js";
import { accessOf } from "../auth/access.js";
import { keyPragma } from "./keys.js";
import { dataPath } from "./paths.js";
import { runWorker } from "./workers.js";
/** Whose secrets stay in the copy, read on the live database (by their roles). */
export function planSnapshot(live, syncKey, locationId) {
    const users = live.all("SELECT id, role, role_id, location_id FROM users");
    return {
        liveFile: live.file, liveKey: live.key, syncKey, locationId,
        anywhere: users.filter((u) => accessOf(u).perms.has("pharmacies.all")).map((u) => u.id),
        keep: locationId === undefined ? [] : users
            .filter((u) => (u.location_id == null || u.location_id === locationId) && (() => { const a = accessOf(u); return !a.owner && ![...a.perms].some((p) => p.startsWith("admin.") || p === "pharmacies.all"); })())
            .map((u) => u.id),
        trim: live.get("SELECT value AS v FROM settings WHERE key = 'sync.trim_copies'")?.v !== "0",
    };
}
/**
 * Writes the copy into `tmp`: from `source` (an open connection to the live database) or, in the worker, from its own
 * read-only connection. Re-keyed with the PC's sync key. PCs' credentials, sign-ins and the main server's sync
 * bookkeeping are removed first, and so are the password hashes of users pinned to another pharmacy than the PC's
 * (their work there could never be applied, see hub.ts internalCtx, so the PC has no reason to hold what an offline
 * guesser could use). PINs, badges and two-step secrets stay only for the PC's own staff: an administrator (or anyone
 * working across pharmacies) unlocks there with the password, and signs in with two-step on the main server.
 */
export function buildSnapshotFile(plan, tmp, source) {
    rmSync(tmp, { force: true });
    const from = source ?? openEncrypted(plan.liveFile, plan.liveKey);
    try {
        from.prepare("VACUUM INTO ?").run(tmp);
    }
    finally {
        if (!source)
            from.close();
    }
    if (plan.liveKey === null)
        encryptInPlace(tmp, plan.syncKey);
    else {
        const c = new Database(tmp);
        c.pragma(`key = ${keyPragma(plan.liveKey)}`);
        c.pragma(`rekey = ${keyPragma(plan.syncKey)}`);
        c.close();
    }
    const c = new Database(tmp);
    try {
        c.pragma(`key = ${keyPragma(plan.syncKey)}`);
        c.pragma("secure_delete = ON");
        // No sessions at all: the PC keeps its own sign-ins across copies, and a main-server session (an admin's working as
        // this pharmacy, say) would be a live sign-in to the main server for anyone who can read this PC's copy.
        c.exec("DELETE FROM nodes; DELETE FROM applied_ops; DELETE FROM replay_ids; DELETE FROM id_aliases; DELETE FROM sync_issues; DELETE FROM sessions; DELETE FROM phone_devices;");
        // the answers kept for presses sent again (platform/press.ts): they can name patients, and are this server's own
        c.exec("DELETE FROM press_ids;");
        // the fleet report's key (it signs this hospital's reports to the owner) and, on the owner's server, the hospitals'
        // keys and reports (platform/fleet.ts): main-server business, not for a PC's copy
        c.exec("DELETE FROM schema_meta WHERE key LIKE 'fleet_%'; DELETE FROM fleet_hospitals;");
        // the online assistant's API key (modules/ai/) and (1.71) the online backup's secret (modules/admin/offsite.ts): they
        // are used on the main server only
        c.exec("DELETE FROM schema_meta WHERE key IN ('ai_api_key', 'offsite_backup_secret');");
        // (1.71) the main server's TLS certificate with its private key and its id, kept for a restore onto a new PC
        // (platform/server-move.ts): with the key a PC's copy could answer its PCs as the main server
        c.exec("DELETE FROM schema_meta WHERE key = 'server_identity';");
        // the main server's keys for its phones and for an in-app relay (platform/phone.ts, relay.ts): with them a PC's copy
        // could answer the hospital's phones, or poll the relay, as the main server
        c.exec("DELETE FROM schema_meta WHERE key LIKE 'phone_key_%' OR key LIKE 'relay_key_%';");
        // (whether node.json is sealed is each PC's own: platform/node-config.ts)
        c.exec("DELETE FROM schema_meta WHERE key = 'node_secrets_sealed';");
        if (plan.locationId !== undefined) {
            c.prepare(`UPDATE users SET password_hash = '!' WHERE location_id IS NOT NULL AND location_id IS NOT ?
        AND id NOT IN (SELECT value FROM json_each(?))`).run(plan.locationId, JSON.stringify(plan.anywhere));
            // a lost PC must not give anyone an administrator's codes (they sign in on the main server instead), and a
            // 4-digit PIN falls to offline guessing
            c.prepare(`UPDATE users SET totp_secret = NULL, totp_recovery = NULL, pin_hash = NULL, badge_code = NULL
        WHERE id NOT IN (SELECT value FROM json_each(?))`).run(JSON.stringify(plan.keep));
            if (plan.trim)
                trimToPharmacy(c, plan.locationId);
        }
        c.exec("VACUUM");
    }
    finally {
        c.close();
    }
}
/**
 * A pharmacy PC's copy keeps only its own pharmacy's patients (release 1.8, setting sync.trim_copies): a lost or stolen
 * PC then holds no other pharmacy's patients. Other pharmacies' patients go with their orders, allergies, alerts and
 * interventions; their dispensing and walk-in tickets stay (stock, transfers and analytics need them) without the
 * patient's ID or name; the audit log keeps this pharmacy's lines (less any about those patients); other pharmacies'
 * dispensing runs and the chat between other pharmacies go. Patients with no department stay.
 */
export function trimToPharmacy(c, locationId) {
    c.pragma("foreign_keys = OFF");
    c.exec("DROP TABLE IF EXISTS temp.gone");
    c.prepare(`CREATE TEMP TABLE gone AS SELECT p.id FROM patients p JOIN departments d ON d.id = p.department_id WHERE d.location_id IS NOT ?`).run(locationId);
    const has = (t) => !!c.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);
    c.exec(`DROP TABLE IF EXISTS temp.gone_orders;
    CREATE TEMP TABLE gone_orders AS SELECT CAST(id AS TEXT) AS id FROM medication_orders WHERE patient_id IN (SELECT id FROM temp.gone);`);
    // audit lines about those patients and their orders, whichever pharmacy wrote them (and the ones with no pharmacy)
    c.exec(`DELETE FROM audit_log WHERE (entity = 'patient' AND entity_id IN (SELECT id FROM temp.gone))
    OR (entity = 'order' AND entity_id IN (SELECT id FROM temp.gone_orders))`);
    for (const t of ["medication_orders", "patient_allergies", "safety_alerts", "interventions"])
        if (has(t))
            c.exec(`DELETE FROM ${t} WHERE patient_id IN (SELECT id FROM temp.gone)`);
    // (1.74) their home-medication lists (and lines), and the stewardship decisions on their orders
    if (has("med_recs"))
        c.exec("DELETE FROM med_rec_lines WHERE rec_id IN (SELECT id FROM med_recs WHERE patient_id IN (SELECT id FROM temp.gone)); DELETE FROM med_recs WHERE patient_id IN (SELECT id FROM temp.gone);");
    for (const t of ["dispensed_slots", "order_edits_after_dispense", "abx_approvals", "abx_reviews"])
        if (has(t))
            c.exec(`DELETE FROM ${t} WHERE order_id NOT IN (SELECT id FROM medication_orders)`);
    c.prepare("UPDATE dispenses SET patient_id = NULL, patient_name = NULL WHERE location_id IS NOT ? AND (patient_id IS NOT NULL OR patient_name IS NOT NULL)").run(locationId);
    c.prepare("UPDATE walkin_tickets SET patient_ref = NULL, patient_name = NULL WHERE location_id IS NOT ?").run(locationId);
    if (has("safety_alerts"))
        c.prepare("DELETE FROM safety_alerts WHERE location_id IS NOT ?").run(locationId);
    // (1.75) the reports of side effects and of medication errors are their own pharmacy's; one kept here about a patient who
    // has since moved to another pharmacy keeps no link to them
    for (const t of ["adr_reports", "med_errors"])
        if (has(t)) {
            const lines = t === "adr_reports" ? ["adr_medicines", "report_id"] : ["med_error_items", "error_id"];
            c.prepare(`DELETE FROM ${lines[0]} WHERE ${lines[1]} IN (SELECT id FROM ${t} WHERE location_id IS NOT ?)`).run(locationId);
            c.prepare(`DELETE FROM ${t} WHERE location_id IS NOT ?`).run(locationId);
            c.exec(`UPDATE ${t} SET patient_id = NULL WHERE patient_id IN (SELECT id FROM temp.gone)`);
        }
    // (1.74) stock owed names the patient a pharmacy PC gave to: another pharmacy's is not this PC's to see
    if (has("stock_owed"))
        c.prepare("DELETE FROM stock_owed WHERE location_id IS NOT ?").run(locationId);
    c.prepare("DELETE FROM audit_log WHERE location_id IS NOT NULL AND location_id IS NOT ?").run(locationId);
    // other pharmacies' runs hold their printed labels (patient names); their chat, between themselves, is theirs
    c.prepare("DELETE FROM dispense_runs WHERE location_id IS NOT ?").run(locationId);
    c.prepare(`DELETE FROM chat_messages WHERE to_location_id IS NOT NULL AND to_location_id IS NOT ?
    AND from_location_id IS NOT ?`).run(locationId, locationId);
    c.exec("DELETE FROM patients WHERE id IN (SELECT id FROM temp.gone); DROP TABLE temp.gone; DROP TABLE temp.gone_orders;");
    // what the hospital system sent about patients who are not kept here (or not admitted anywhere yet)
    if (has("his_messages"))
        c.exec("DELETE FROM his_messages WHERE patient_id IS NULL OR patient_id NOT IN (SELECT id FROM patients)");
}
/** One copy at a time: several PCs asking at once queue up, rather than each taking the main server's disk and CPU. */
let queue = Promise.resolve();
/**
 * Makes a PC's copy in a worker thread; resolves with the file. Falls back to this thread if no worker can start.
 * `gone` says the PC has stopped waiting (its request timed out while others' copies were made): its turn is skipped
 * rather than spent on a copy nobody downloads (1.74: on a big database several PCs asking at once each waited out
 * the copies before theirs, gave up, asked again and queued yet more copies).
 */
export function makeNodeSnapshotAsync(syncKey, locationId, gone) {
    const run = async () => {
        if (gone?.())
            throw Object.assign(new Error("The pharmacy PC stopped waiting for its copy"), { gone: true });
        const live = db();
        const plan = planSnapshot(live, syncKey, locationId);
        const tmp = dataPath(`snapshot-${randomUUID()}.tmp`);
        if (live.file === ":memory:") {
            buildSnapshotFile(plan, tmp, live.raw);
            return tmp;
        }
        try {
            await inWorker(plan, tmp);
        }
        catch (e) {
            rmSync(tmp, { force: true });
            // (1.74) the worker ran and the copy itself failed (the disk is full, say): making it again on this thread would
            // stop the main server for as long and fail the same way
            if (e.fromWorker)
                throw e;
            // (no worker here: made on this thread, as before 1.35)
            console.warn("[sync] the copy for a pharmacy PC was made without a worker:", e?.message ?? e);
            buildSnapshotFile(plan, tmp, live.raw);
        }
        return tmp;
    };
    const p = queue.then(run, run);
    queue = p.catch(() => undefined);
    return p;
}
function inWorker(plan, tmp) {
    return runWorker(import.meta.url, "snapshot-worker", { plan, tmp });
}
