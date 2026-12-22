// What the first-run screens need beyond choosing a role:
//   - the data a new main server starts with: the old Access database, the demo data, or nothing (one pharmacy);
//   - (finding the main server on the local network, so a pharmacy PC does not need its address typed in: discovery.ts)
//   - this PC's addresses, so the main server can show what the pharmacy PCs connect to;
//   - the role the installer was built for (Main server / Pharmacy PC installers), so the screen can skip that question.
import { existsSync, readFileSync } from "node:fs";
import { addStandardItems } from "../modules/items/standard-items.js";
import { loadStandardKits } from "../modules/operations/standard-kits.js";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { db } from "../db/index.js";
import { HttpError } from "../lib/http.js";
import { nowIso } from "../lib/time.js";
import { importLegacy, sourceFromAccdb, sourceFromMirror } from "../db/import-legacy.js";
import { prepareDemo, DEMO_PASSWORD, DEMO_USERS } from "../db/demo.js";
import { appRoot } from "./paths.js";
import { nodeConfig } from "./node-config.js";
import { appVersion } from "./version.js";
import { serverMoving } from "./server-move.js";
/** The role the installer was built for ("server" or "pharmacy"), written next to the app by the installer. */
export function presetRole() {
    try {
        const f = join(appRoot(), "install-role.txt");
        if (!existsSync(f))
            return null;
        const v = readFileSync(f, "utf8").trim().toLowerCase();
        return v === "server" || v === "pharmacy" ? v : null;
    }
    catch {
        return null;
    }
}
/** This PC's LAN IPv4 addresses (no loopback, no link-local). */
export function lanAddresses() {
    const out = [];
    for (const list of Object.values(networkInterfaces()))
        for (const n of list ?? [])
            if (n.family === "IPv4" && !n.internal && !n.address.startsWith("169.254."))
                out.push(n.address);
    return [...new Set(out)];
}
export const appPort = () => Number(process.env.PORT ?? 8080);
/** What a main server tells a pharmacy PC's network search (discovery.ts): what /api/system/info tells anyone, and its port. */
export function discoveryAnswer() {
    const c = nodeConfig();
    // (1.71) a main server being moved to a new PC does not answer as one (hub.ts /api/system/info)
    return { role: serverMoving() ? "moving" : c.role, name: c.name, version: appVersion(), nodeUuid: c.nodeUuid, port: appPort(), addresses: lanAddresses() };
}
/**
 * A database with nothing in it yet (a fresh main server): only then may the first-data step fill it. (1.74) No pharmacy
 * and no item either: the first-data step always makes a pharmacy, so one there means the step was done; a hospital
 * that started empty and has typed in its catalogue and departments but not yet its patients or stock must not have
 * them wiped by an Access or demo import afterwards (the importer empties those tables first).
 */
export function isEmptyDatabase(d = db()) {
    const any = (t) => !!d.get(`SELECT 1 FROM ${t} LIMIT 1`);
    return !any("locations") && !any("items") && !any("patients") && !any("dispenses") && !any("walkin_tickets") && !any("batches");
}
/**
 * (1.74) A main server whose setup stopped after "Create main server" (the window closed, the PC restarted) and before
 * its starting data was chosen: with no pharmacy nobody can sign in, so the setup screen opens again at that step.
 */
export const awaitingFirstData = () => nodeConfig().role === "server" && isEmptyDatabase();
/**
 * Fill a fresh main server's database. Users and settings stay as they are. `to`: another empty database than the open
 * one (real-use.ts builds the hospital's real database beside the demo's).
 */
export async function loadFirstData(d, to = db()) {
    if (!isEmptyDatabase(to))
        throw new HttpError(409, "This server already has data — import the old database from the command line instead (docs/DEPLOY.md)");
    if (d.kind === "empty") {
        const name = d.pharmacy.trim();
        if (!name)
            throw new HttpError(400, "Enter the name of the first pharmacy");
        const lookups = to.tx(() => {
            to.run("INSERT INTO locations(name, active) VALUES (?, 1)", [name]); // (none yet: isEmptyDatabase)
            // (1.74) a hospital that starts empty brings its catalogue, departments, staff and stock from Excel: the import is
            // on for it (Admin → Import & export); everyone else turns it on in Admin → Features
            to.run("INSERT INTO settings(key, value) VALUES ('feature.data_import', '1') ON CONFLICT(key) DO UPDATE SET value = '1'");
            return startingLookups(to);
        });
        return { kind: "empty", counts: { locations: 1, ...lookups } };
    }
    let src;
    if (d.kind === "demo") {
        const mirror = join(appRoot(), "db", "pharmacy_demo.sqlite");
        if (!existsSync(mirror))
            throw new HttpError(404, "The demo data is not part of this install");
        src = sourceFromMirror(mirror);
    }
    else {
        try {
            src = await sourceFromAccdb(d.file, d.password);
        }
        catch (e) {
            const m = String(e?.message ?? e);
            throw new HttpError(400, /password|decrypt|encrypt/i.test(m) ? "Could not open the Access database — check its password" : `This is not a readable Access database (${m})`);
        }
        if (!src.tables().includes("Patients"))
            throw new HttpError(400, "This Access database has no patient table — choose the old system's DataBE.accdb (the backend, not the front-end)");
    }
    const lines = [];
    const counts = await importLegacy(to, src, (l) => lines.push(l));
    // the demo hospital is made current (dates, months of history) and gets staff accounts to try each role
    const demo = d.kind === "demo" ? prepareDemo(to) : null;
    const standard = d.kind === "accdb" && d.standard ? loadHospitalStandard(to) : undefined;
    to.run("INSERT INTO audit_log(at, action, entity, details) VALUES (?,?,?,?)", [nowIso(), "setup.first_data", "system", JSON.stringify({ kind: d.kind, counts, demo, standard })]);
    return { kind: d.kind, counts, ...(standard && { standard }), ...(demo && { demoUsers: DEMO_USERS.map((u) => ({ username: u.username, role: u.role })), demoPassword: DEMO_PASSWORD }) };
}
/**
 * (1.74) An empty start gets the usual routes, frequencies, dose times and patient statuses (the old system's own, less
 * its one hospital's floors): with none, the order form offers no frequency or route and its dose-time buttons are
 * missing, so no regular order can be written until someone finds Admin → Lookups. The hospital edits them there.
 */
export const STARTING_LOOKUPS = {
    routes: ["بالفم", "وريد", "عضل", "تحت الجلد", "موضعي", "شرجي", "جلسة استنشاق", "بالرايل", "بالانبوبة المعدية"],
    frequencies: [[24, "مرة يومياً"], [12, "صباحاً و مساءاً"], [8, "6 ص - 2 ظ - 10 م"], [6, "6ص - 12 ظ - 6 م - 12 م"],
        [4, "6 ص - 10 ص - 2 ظ - 6 م - 10 م - 2 ص"], [48, "يوم بعد يوم"], [72, "كل 3 أيام"], [168, "مرة أسبوعياً"]],
    doseTimes: ["06:00", "10:00", "12:00", "14:00", "18:00", "22:00", "00:00", "02:00"],
    statuses: ["مستمر", "خرج من المستشفى", "توفي", "اتنقل قسم اخر"],
};
function startingLookups(d) {
    const L = STARTING_LOOKUPS;
    const empty = (t) => !d.get(`SELECT 1 FROM ${t} LIMIT 1`);
    const n = { routes: 0, frequencies: 0, dose_times: 0, patient_statuses: 0 };
    if (empty("routes"))
        for (const r of L.routes) {
            d.run("INSERT OR IGNORE INTO routes(name) VALUES (?)", [r]);
            n.routes++;
        }
    if (empty("frequencies"))
        for (const [h, t] of L.frequencies) {
            d.run("INSERT INTO frequencies(hours, description) VALUES (?,?)", [h, t]);
            n.frequencies++;
        }
    if (empty("dose_times"))
        for (const t of L.doseTimes) {
            d.run("INSERT OR IGNORE INTO dose_times(time) VALUES (?)", [t]);
            n.dose_times++;
        }
    if (empty("patient_statuses"))
        for (const s of L.statuses) {
            d.run("INSERT OR IGNORE INTO patient_statuses(name) VALUES (?)", [s]);
            n.patient_statuses++;
        }
    return n;
}
/**
 * (1.51) The hospital's item list and standard operation kits, on top of the old system's data: the kits go to the
 * pharmacy the old system's operations belong to (its operating theatre pharmacy), else the first one.
 */
export function loadHospitalStandard(d = db()) {
    const at = d.get(`SELECT l.id FROM locations l JOIN operations o ON o.location_id = l.id WHERE l.active = 1
    GROUP BY l.id ORDER BY COUNT(*) DESC LIMIT 1`)?.id ?? d.get("SELECT id FROM locations WHERE active = 1 ORDER BY id LIMIT 1")?.id;
    if (!at)
        return undefined;
    return d.tx(() => {
        const items = addStandardItems(d).length;
        const k = loadStandardKits(d, at, false);
        return { items: items + k.itemsCreated.length, kits: k.kitsFilled, kitItems: k.lines, operations: k.operationsCreated, locationId: at };
    });
}
