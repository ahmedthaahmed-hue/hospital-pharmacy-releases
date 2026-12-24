import { BUILTIN_ROLES, LEGACY_ROLE, levelFor } from "../core/permissions.js";
const HOSPITAL_ADMIN = BUILTIN_ROLES.find((r) => r.key === "owner");
import { recordsMigration } from "../modules/records/schema.js";
import { stewardshipMigration } from "../modules/stewardship/schema.js";
import { medRecMigration } from "../modules/medrec/schema.js";
import { clinicalMigration, INFUSION_FIELDS, unverifyTriggerSql, VERIFIED_FIELDS, verifiedValuesMigration } from "../modules/clinical/schema.js";
import { wardWorkflowMigration } from "../modules/patients/ward-schema.js";
import { qualityMigration } from "../modules/quality/schema.js";
import { accreditationMigration } from "../modules/gahar/schema.js";
import { tablesMigration } from "../modules/tables/schema.js";
import { deskMigration } from "../modules/desk/schema.js";
import { careMigration } from "../modules/care/schema.js";
import { buyingMigration } from "../modules/buying/schema.js";
import { labsMigration } from "../modules/labs/schema.js";
import { ivPrepMigration } from "../modules/ivprep/schema.js";
/** Numeric ids of rows created by this PC while it works offline start here (see platform/ids.ts). */
export const OFFLINE_ID_BASE = 2 ** 48;
export const MIGRATIONS = [
    {
        id: "0001-autoincrement",
        description: "Integer ids never reuse numbers and can be moved into a reserved range (offline pharmacy PCs)",
        up: (db) => ensureAutoincrement(db),
    },
    {
        id: "0002-network",
        description: "Pharmacy PCs registered with this main server, replayed offline work and sync problems",
        up: (db) => db.raw.exec(`
      CREATE TABLE IF NOT EXISTS nodes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        node_uuid TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        location_id INTEGER REFERENCES locations(id),
        token_hash TEXT NOT NULL,
        sync_key TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
        registered_at TEXT NOT NULL,
        registered_by INTEGER REFERENCES users(id),
        last_seen_at TEXT, last_ip TEXT, version TEXT,
        pending_ops INTEGER NOT NULL DEFAULT 0, failed_ops INTEGER NOT NULL DEFAULT 0,
        offline_since TEXT, last_sync_at TEXT
      );
      -- Write requests that carried an operation id (x-op-id): a repeat returns the first answer instead of running twice.
      CREATE TABLE IF NOT EXISTS applied_ops (
        op_id TEXT PRIMARY KEY,
        node_id INTEGER,
        applied_at TEXT NOT NULL,
        status INTEGER NOT NULL,
        response TEXT
      );
      CREATE INDEX IF NOT EXISTS ix_applied_ops_at ON applied_ops(applied_at);
      -- Offline work a pharmacy PC could not replay on the main server (shown to admins until resolved).
      CREATE TABLE IF NOT EXISTS sync_issues (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        node_id INTEGER NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
        op_id TEXT NOT NULL,
        at TEXT NOT NULL,
        user_id INTEGER,
        method TEXT NOT NULL, url TEXT NOT NULL, body TEXT,
        status INTEGER, error TEXT,
        reported_at TEXT NOT NULL,
        resolved_at TEXT, resolved_by INTEGER, resolution TEXT,
        UNIQUE (node_id, op_id)
      );`),
    },
    {
        id: "0003-outbox",
        description: "A pharmacy PC's log of work to replay on the main server, and its sync state",
        up: (db) => db.raw.exec(`
      CREATE TABLE IF NOT EXISTS outbox (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        op_id TEXT NOT NULL UNIQUE,
        at TEXT NOT NULL,
        user_id INTEGER, location_id INTEGER,
        method TEXT NOT NULL, url TEXT NOT NULL, body TEXT,
        created_at TEXT NOT NULL,
        tries INTEGER NOT NULL DEFAULT 0, last_error TEXT
      );
      -- Offline work the main server rejected (4xx): kept so the pharmacist can see what needs re-entering.
      CREATE TABLE IF NOT EXISTS sync_failures (
        op_id TEXT PRIMARY KEY,
        at TEXT NOT NULL, user_id INTEGER, method TEXT NOT NULL, url TEXT NOT NULL, body TEXT,
        status INTEGER, error TEXT, reported INTEGER NOT NULL DEFAULT 0, failed_at TEXT NOT NULL
      );`),
    },
    {
        id: "0004-dispense-item-index",
        description: "Dispense history by item: dead stock, the item drill-down and item references read one item's rows "
            + "instead of every dispense of the pharmacy (dead stock took over a minute on two years of history)",
        up: (db) => db.raw.exec("CREATE INDEX IF NOT EXISTS ix_dispenses_item ON dispenses(item_id, location_id, at)"),
    },
    {
        id: "0005-replay-ids",
        description: "Rows a pharmacy PC created offline are matched to the rows the main server created for the same work",
        up: (db) => {
            // pharmacy PC: the ids of the rows each queued write created here, as JSON [[table, id], ...]. (Checked first: a
            // stop between this and the migration's record must not make the next start fail on a duplicate column.)
            // uuids: the run ids it generated here, in order (the main server gives its runs the same ids); outcome: what it
            // dispensed here, to compare with what the main server could dispense.
            const cols = db.all("PRAGMA table_info(outbox)").map((c) => c.name);
            for (const c of ["created", "uuids", "outcome"])
                if (!cols.includes(c))
                    db.raw.exec(`ALTER TABLE outbox ADD COLUMN ${c} TEXT`);
            db.raw.exec(`
      -- pharmacy PC: an id made here -> the id the main server gave the same row; active once this PC's copy has the
      -- main server's rows, so a screen still showing the id made here keeps working after the copy is refreshed
      CREATE TABLE IF NOT EXISTS id_aliases (
        local_id INTEGER NOT NULL,
        main_id INTEGER NOT NULL,
        active INTEGER NOT NULL DEFAULT 0,
        at TEXT NOT NULL,
        PRIMARY KEY (local_id)
      );
      -- main server: the id a pharmacy PC gave a row it created offline -> the id the main server gave the same row
      CREATE TABLE IF NOT EXISTS replay_ids (
        node_id INTEGER NOT NULL,
        local_id INTEGER NOT NULL,
        main_id INTEGER NOT NULL,
        table_name TEXT NOT NULL,
        mapped_at TEXT NOT NULL,
        PRIMARY KEY (node_id, local_id)
      );
      CREATE INDEX IF NOT EXISTS ix_replay_ids_at ON replay_ids(mapped_at);`);
        },
    },
    {
        id: "0006-roles",
        description: "Roles with permissions (core/permissions.ts): the owner, pharmacy manager, senior pharmacist, pharmacist "
            + "and viewer, and the owner's own. The first admin becomes the owner, other admins pharmacy managers, pharmacists "
            + "senior pharmacists (what they could do before) and viewers stay viewers",
        up: (db) => {
            db.raw.exec(`
      CREATE TABLE IF NOT EXISTS roles (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        key TEXT UNIQUE,                  -- the built-in roles: owner, manager, senior, pharmacist, viewer; NULL for the owner's own
        name TEXT NOT NULL UNIQUE COLLATE NOCASE,
        description TEXT,
        permissions TEXT NOT NULL DEFAULT '[]',   -- JSON array of permission keys
        sort INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );`);
            const cols = db.all("PRAGMA table_info(users)").map((c) => c.name);
            if (!cols.includes("role_id"))
                db.raw.exec("ALTER TABLE users ADD COLUMN role_id INTEGER REFERENCES roles(id)");
            const at = new Date().toISOString();
            BUILTIN_ROLES.forEach((r, i) => db.run("INSERT INTO roles(key, name, description, permissions, sort, created_at, updated_at) VALUES (?,?,?,?,?,?,?) ON CONFLICT(key) DO NOTHING", [r.key, r.name, r.description, JSON.stringify(r.permissions), i, at, at]));
            const roleId = (key) => db.get("SELECT id FROM roles WHERE key = ?", [key]).id;
            const owner = db.get("SELECT id FROM users WHERE role = 'admin' ORDER BY active DESC, id LIMIT 1");
            for (const [level, key] of Object.entries(LEGACY_ROLE))
                db.run("UPDATE users SET role_id = ? WHERE role_id IS NULL AND role = ?", [roleId(key), level]);
            if (owner)
                db.run("UPDATE users SET role_id = ? WHERE id = ?", [roleId("owner"), owner.id]);
            // the level each role gives (unchanged for these, kept in step from now on by the role routes)
            for (const r of BUILTIN_ROLES)
                db.run("UPDATE users SET role = ? WHERE role_id = ?", [levelFor(r.permissions), roleId(r.key)]);
        },
    },
    {
        id: "0007-safety",
        description: "Patient safety (release 1.4): sex, weight, height and allergies of patients; high-alert and look-alike "
            + "flags and dose limits of items; interaction rules; the log of safety alerts; the 'Maintain clinical safety rules' "
            + "permission for senior pharmacists and pharmacy managers",
        up: (db) => {
            const addCols = (table, cols) => {
                const have = db.all(`PRAGMA table_info(${table})`).map((c) => c.name);
                for (const [name, type] of cols)
                    if (!have.includes(name))
                        db.raw.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
            };
            addCols("patients", [["sex", "TEXT"], ["weight_kg", "REAL"], ["weight_at", "TEXT"], ["height_cm", "REAL"], ["height_at", "TEXT"],
                ["allergy_status", "TEXT NOT NULL DEFAULT 'unknown'"]]);
            addCols("items", [["high_alert", "INTEGER NOT NULL DEFAULT 0"], ["tall_man_name", "TEXT"], ["lasa_group", "TEXT"],
                ["dose_unit", "TEXT"], ["max_single_dose", "REAL"], ["max_daily_dose", "REAL"], ["max_single_per_kg", "REAL"], ["max_daily_per_kg", "REAL"]]);
            addCols("medication_orders", [["double_checked_by", "INTEGER REFERENCES users(id)"]]);
            db.raw.exec(`
      CREATE TABLE IF NOT EXISTS patient_allergies (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        patient_id TEXT NOT NULL REFERENCES patients(id),
        kind TEXT NOT NULL,                 -- ingredient | class | other
        value TEXT NOT NULL,                -- the active ingredient, the item class, or free text matched against item names
        reaction TEXT,
        severity TEXT NOT NULL DEFAULT 'moderate',   -- mild | moderate | severe
        active INTEGER NOT NULL DEFAULT 1,
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS ix_patient_allergies ON patient_allergies(patient_id, active);
      CREATE TABLE IF NOT EXISTS interaction_rules (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        a_kind TEXT NOT NULL,               -- ingredient | class
        a_value TEXT NOT NULL,
        b_kind TEXT NOT NULL,
        b_value TEXT NOT NULL,
        severity TEXT NOT NULL,             -- minor | moderate | major | contraindicated
        message TEXT NOT NULL,
        advice TEXT,
        active INTEGER NOT NULL DEFAULT 1,
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS safety_alerts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at TEXT NOT NULL,
        user_id INTEGER REFERENCES users(id),
        location_id INTEGER REFERENCES locations(id),
        patient_id TEXT,
        item_id TEXT,
        kind TEXT NOT NULL,                 -- allergy | interaction | duplicate | dose | high_alert | missing
        level TEXT NOT NULL,                -- info | warning | critical
        message TEXT NOT NULL,
        context TEXT NOT NULL,              -- order.create, order.update, template.apply, kit.apply, walkin.dispense
        action TEXT NOT NULL,               -- overridden (went ahead) | cancelled
        reason TEXT,
        checked_by INTEGER REFERENCES users(id),   -- the second pharmacist of a high-alert double check
        ref TEXT                            -- the order / ticket it was about
      );
      CREATE INDEX IF NOT EXISTS ix_safety_alerts_at ON safety_alerts(at);`);
            const at = new Date().toISOString();
            for (const key of ["manager", "senior"]) {
                const r = db.get("SELECT id, permissions FROM roles WHERE key = ?", [key]);
                if (!r)
                    continue;
                const perms = JSON.parse(r.permissions || "[]");
                if (!perms.includes("safety.rules"))
                    db.run("UPDATE roles SET permissions = ?, updated_at = ? WHERE id = ?", [JSON.stringify([...perms, "safety.rules"]), at, r.id]);
            }
        },
    },
    {
        id: "0008-barcodes",
        description: "Barcodes and traceability (release 1.5): the barcodes (GTINs) of items, holds on batches (quarantine at "
            + "a pharmacy, or a recall of a lot in every pharmacy), and the pack scanned when a dose was checked before dispensing",
        up: (db) => {
            db.raw.exec(`
      CREATE TABLE IF NOT EXISTS item_barcodes (
        code TEXT PRIMARY KEY,               -- a GTIN as 14 digits (EAN-13 padded), or the code as scanned
        item_id TEXT NOT NULL REFERENCES items(id),
        created_at TEXT NOT NULL,
        created_by INTEGER REFERENCES users(id)
      );
      CREATE INDEX IF NOT EXISTS ix_item_barcodes_item ON item_barcodes(item_id);
      CREATE TABLE IF NOT EXISTS batch_holds (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        item_id TEXT NOT NULL REFERENCES items(id),
        batch_no TEXT NOT NULL,
        location_id INTEGER REFERENCES locations(id),   -- NULL: every pharmacy (a recall)
        kind TEXT NOT NULL,                  -- quarantine | recall
        reason TEXT NOT NULL,
        reference TEXT,                      -- e.g. the Drug Authority's recall notice
        active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        created_by INTEGER REFERENCES users(id),
        released_at TEXT,
        released_by INTEGER REFERENCES users(id),
        release_note TEXT
      );
      CREATE INDEX IF NOT EXISTS ix_batch_holds_lot ON batch_holds(item_id, batch_no, active);`);
            const cols = db.all("PRAGMA table_info(dispenses)").map((c) => c.name);
            if (!cols.includes("scan_code"))
                db.raw.exec("ALTER TABLE dispenses ADD COLUMN scan_code TEXT");
        },
    },
    {
        id: "0009-stock-network",
        description: "Stock between pharmacies (release 1.6): transfers and requests between pharmacies and the main store, "
            + "minimum / maximum levels, suppliers, purchase orders, returns to suppliers, prices, and the stock movements "
            + "these make (kinds transfer and supplier_return); the permissions for transfers and purchasing",
        up: (db) => {
            // stock_movements.kind is CHECKed: rebuild the table with the new kinds, keeping rows, indexes and the id counter
            // (a pharmacy PC's counter sits in its own offline range, platform/ids.ts)
            const t = db.get("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'stock_movements'");
            if (t && !t.sql.includes("'transfer'")) {
                const seq = db.get("SELECT seq FROM sqlite_sequence WHERE name = 'stock_movements'")?.seq ?? null;
                const extras = db.all("SELECT sql FROM sqlite_master WHERE tbl_name = 'stock_movements' AND type IN ('index','trigger') AND sql IS NOT NULL");
                const created = t.sql
                    .replace(/^CREATE TABLE\s+(IF NOT EXISTS\s+)?"?stock_movements"?/i, 'CREATE TABLE "__stock_movements_new"')
                    .replace(/CHECK\s*\(\s*kind\s+IN\s*\(([^)]*)\)\s*\)/i, (_m, list) => `CHECK (kind IN (${list}, 'transfer', 'supplier_return'))`);
                db.raw.pragma("foreign_keys = OFF");
                db.raw.pragma("legacy_alter_table = ON");
                try {
                    // all or nothing: a PC that loses power half way starts again from the old table
                    db.tx(() => {
                        db.raw.exec('DROP TABLE IF EXISTS "__stock_movements_new"');
                        db.raw.exec(created);
                        db.raw.exec('INSERT INTO "__stock_movements_new" SELECT * FROM stock_movements');
                        db.raw.exec("DROP TABLE stock_movements");
                        db.raw.exec('ALTER TABLE "__stock_movements_new" RENAME TO stock_movements');
                        for (const x of extras)
                            db.raw.exec(x.sql);
                        if (seq != null)
                            db.run("UPDATE sqlite_sequence SET seq = MAX(seq, ?) WHERE name = 'stock_movements'", [seq]);
                    });
                }
                finally {
                    db.raw.pragma("legacy_alter_table = OFF");
                    db.raw.pragma("foreign_keys = ON");
                }
            }
            const addCols = (table, cols) => {
                const have = db.all(`PRAGMA table_info(${table})`).map((c) => c.name);
                for (const [name, type] of cols)
                    if (!have.includes(name))
                        db.raw.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
            };
            addCols("items", [["unit_price", "REAL"]]);
            addCols("batches", [["unit_cost", "REAL"]]);
            addCols("stock_movements", [["ref", "TEXT"]]);
            db.raw.exec(`
      CREATE TABLE IF NOT EXISTS transfers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        from_location_id INTEGER NOT NULL REFERENCES locations(id),   -- the pharmacy (or main store) that gives
        to_location_id INTEGER NOT NULL REFERENCES locations(id),     -- the one that gets
        status TEXT NOT NULL,                -- requested | issued | received | cancelled | rejected | refused
        kind TEXT NOT NULL DEFAULT 'request',  -- request (asked for) | send (sent without a request, e.g. near expiry)
        note TEXT,
        requested_by INTEGER REFERENCES users(id), requested_at TEXT NOT NULL,
        issued_by INTEGER REFERENCES users(id), issued_at TEXT,
        received_by INTEGER REFERENCES users(id), received_at TEXT,
        closed_note TEXT
      );
      CREATE INDEX IF NOT EXISTS ix_transfers_from ON transfers(from_location_id, status);
      CREATE INDEX IF NOT EXISTS ix_transfers_to ON transfers(to_location_id, status);
      CREATE TABLE IF NOT EXISTS transfer_lines (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        transfer_id INTEGER NOT NULL REFERENCES transfers(id),
        item_id TEXT NOT NULL REFERENCES items(id),
        qty_requested REAL NOT NULL,
        qty_issued REAL NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS transfer_batches (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        transfer_id INTEGER NOT NULL REFERENCES transfers(id),
        line_id INTEGER NOT NULL REFERENCES transfer_lines(id),
        item_id TEXT NOT NULL REFERENCES items(id),
        batch_no TEXT NOT NULL,
        expiry_date TEXT,
        unit_cost REAL,
        qty REAL NOT NULL,
        from_batch_id INTEGER REFERENCES batches(id),
        to_batch_id INTEGER REFERENCES batches(id)
      );
      CREATE TABLE IF NOT EXISTS stock_levels (
        item_id TEXT NOT NULL REFERENCES items(id),
        location_id INTEGER NOT NULL REFERENCES locations(id),
        min_qty REAL,
        max_qty REAL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (item_id, location_id)
      );
      CREATE TABLE IF NOT EXISTS suppliers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL UNIQUE COLLATE NOCASE,
        phone TEXT, email TEXT, address TEXT, notes TEXT,
        active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS purchase_orders (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
        location_id INTEGER NOT NULL REFERENCES locations(id),
        status TEXT NOT NULL,                -- draft | sent | partial | received | cancelled
        reference TEXT, note TEXT,
        created_by INTEGER REFERENCES users(id), created_at TEXT NOT NULL,
        sent_at TEXT, closed_at TEXT
      );
      CREATE TABLE IF NOT EXISTS purchase_order_lines (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        po_id INTEGER NOT NULL REFERENCES purchase_orders(id),
        item_id TEXT NOT NULL REFERENCES items(id),
        qty REAL NOT NULL,
        unit_price REAL,
        received_qty REAL NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS supplier_returns (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
        location_id INTEGER NOT NULL REFERENCES locations(id),
        batch_id INTEGER NOT NULL REFERENCES batches(id),
        qty REAL NOT NULL,
        reason TEXT NOT NULL,
        reference TEXT,
        at TEXT NOT NULL,
        user_id INTEGER REFERENCES users(id)
      );`);
            const at = new Date().toISOString();
            const give = (keys, perm) => {
                for (const key of keys) {
                    const r = db.get("SELECT id, permissions FROM roles WHERE key = ?", [key]);
                    if (!r)
                        continue;
                    const perms = JSON.parse(r.permissions || "[]");
                    if (!perms.includes(perm))
                        db.run("UPDATE roles SET permissions = ?, updated_at = ? WHERE id = ?", [JSON.stringify([...perms, perm]), at, r.id]);
                }
            };
            give(["manager", "senior", "pharmacist"], "stock.transfer");
            give(["manager", "senior"], "stock.purchase");
        },
    },
    {
        id: "0010-records",
        description: "Controlled drugs and records (release 1.7): controlled flags on items, witnessed balance checks, "
            + "fridge temperatures, emergency carts and ward stock, pharmacist interventions; the records permissions",
        up: (db) => recordsMigration(db),
    },
    {
        id: "0011-platform",
        description: "Platform (release 1.8): badge and PIN sign-in, two-step sign-in codes, screen lock on sessions, "
            + "checked backups, which pharmacy PCs talk over TLS, and the last version each user saw What's new for",
        up: (db) => {
            const addCols = (table, cols) => {
                const have = db.all(`PRAGMA table_info(${table})`).map((c) => c.name);
                for (const [name, type] of cols)
                    if (!have.includes(name))
                        db.raw.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
            };
            addCols("users", [["pin_hash", "TEXT"], ["badge_code", "TEXT"], ["totp_secret", "TEXT"], ["totp_enabled", "INTEGER NOT NULL DEFAULT 0"],
                ["totp_recovery", "TEXT"], ["totp_last_step", "INTEGER"], ["seen_version", "TEXT"],
                // wrong PINs and second-step codes in a row (kept, unlike the sign-in limits in memory): too many turn the PIN off
                // and stop codes for a while
                ["pin_failures", "INTEGER NOT NULL DEFAULT 0"], ["totp_failures", "INTEGER NOT NULL DEFAULT 0"], ["totp_locked_until", "TEXT"]]);
            // locked_at: the screen is locked; last_seen_at: the session's last request (the idle lock is also the server's)
            addCols("sessions", [["locked_at", "TEXT"], ["last_seen_at", "TEXT"]]);
            addCols("nodes", [["tls", "INTEGER NOT NULL DEFAULT 0"]]);
            db.raw.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS ux_users_badge ON users(badge_code) WHERE badge_code IS NOT NULL;
      -- every backup opened again and checked (and copied to the second place), and every restore test
      CREATE TABLE IF NOT EXISTS backup_checks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at TEXT NOT NULL,
        kind TEXT NOT NULL,                  -- auto | manual | restore_test
        file TEXT NOT NULL,
        ok INTEGER NOT NULL,
        integrity TEXT,
        counts TEXT,
        copied_to TEXT,
        copy_ok INTEGER,
        error TEXT,
        ms INTEGER NOT NULL DEFAULT 0
      );`);
        },
    },
    {
        id: "0012-clinical",
        description: "Clinical extras (release 1.9): verification of orders by a second pharmacist (orders written before count "
            + "as verified; changing an order's clinical fields asks again), the VEN class of items; the Verify orders permission",
        up: (db) => clinicalMigration(db),
    },
    {
        id: "0013-ui-language",
        description: "Arabic interface (release 1.10): each user's interface language (en / ar; NULL = the hospital's default)",
        up: (db) => {
            const have = db.all("PRAGMA table_info(users)").map((c) => c.name);
            if (!have.includes("ui_lang"))
                db.raw.exec("ALTER TABLE users ADD COLUMN ui_lang TEXT");
        },
    },
    {
        id: "0014-dispenses-time-index",
        description: "Analytics for all pharmacies over a long period read the dispenses of a time range: without an index "
            + "on the time alone SQLite walked every row in item order and fetched each one (7 s for a year of 400k dispenses). "
            + "This one holds every column the analytics need, so the period is read from the index alone (release 1.33)",
        up: (db) => db.raw.exec("CREATE INDEX IF NOT EXISTS ix_dispenses_time ON dispenses(at, location_id, type, item_id, qty, patient_id, user_id, walkin_ticket_id)"),
    },
    {
        id: "0015-round-dose-quantities",
        description: "Dose quantities are kept to 3 decimals, like stock: a qty per dose of 0.3333 was dispensed as 0.333, which "
            + "covers no whole dose of 0.3333, so every re-run dispensed the same doses again. Rounds the qty per dose of orders "
            + "(and their total daily quantity), of order-template lines and of operation-kit lines",
        up: (db) => {
            const r3 = (n) => Math.max(0.001, Math.round(n * 1000) / 1000);
            const off = (col) => `${col} > 0 AND abs(${col} * 1000 - round(${col} * 1000)) > 1e-6`;
            db.tx(() => {
                for (const o of db.all(`SELECT id, qty_per_dose q, frequency_hours f, order_type t FROM medication_orders WHERE ${off("qty_per_dose")}`)) {
                    const q = r3(o.q);
                    const tdq = o.t === "once" || !o.f || o.f <= 0 || o.f > 24 ? q : Math.round(q * (24 / o.f) * 1000) / 1000;
                    db.run("UPDATE medication_orders SET qty_per_dose = ?, total_daily_qty = ? WHERE id = ?", [q, tdq, o.id]);
                }
                for (const l of db.all(`SELECT id, qty_per_dose q FROM order_template_lines WHERE ${off("qty_per_dose")}`))
                    db.run("UPDATE order_template_lines SET qty_per_dose = ? WHERE id = ?", [r3(l.q), l.id]);
                for (const l of db.all(`SELECT id, default_qty q FROM operation_kit_lines WHERE ${off("default_qty")}`))
                    db.run("UPDATE operation_kit_lines SET default_qty = ? WHERE id = ?", [r3(l.q), l.id]);
            });
        },
    },
    {
        id: "0016-replay-batches",
        description: "Offline dispensing is replayed from the batches the pharmacy PC gave, not only by quantity",
        up: (db) => {
            // pharmacy PC: which batches each queued write's dispensing took here, in order, as JSON
            // [{ itemId, batchNo, expiry, qty, placeholder, patientId }]; the main server takes those batches first.
            // main server: how a replayed op's batches differed from the PC's, in words, kept with its answer so the op sent
            // again (a lost answer) still reports it. (Checked first, as in 0005.)
            const has = (t, c) => db.all(`PRAGMA table_info(${t})`).some((x) => x.name === c);
            if (!has("outbox", "batches"))
                db.raw.exec("ALTER TABLE outbox ADD COLUMN batches TEXT");
            if (!has("applied_ops", "batch_note"))
                db.raw.exec("ALTER TABLE applied_ops ADD COLUMN batch_note TEXT");
        },
    },
    {
        id: "0017-phone-sessions",
        description: "The phone app (release 1.47): a session a linked phone works in is marked with the phone",
        up: (db) => {
            // (the phones themselves are in phone_devices, schema.sql; a session with a device_id never counts as the
            // user's PC session, which the phone needs open: platform/phone.ts)
            const has = (t, c) => db.all(`PRAGMA table_info(${t})`).some((x) => x.name === c);
            if (!has("sessions", "device_id"))
                db.raw.exec("ALTER TABLE sessions ADD COLUMN device_id INTEGER");
        },
    },
    {
        id: "0018-phone-location",
        description: "(1.56) the pharmacy a linked phone works as, chosen on the phone (else the PC's)",
        up: (db) => {
            const cols = db.all("PRAGMA table_info(phone_devices)").map((c) => c.name);
            if (cols.length && !cols.includes("location_id"))
                db.raw.exec("ALTER TABLE phone_devices ADD COLUMN location_id INTEGER");
        },
    },
    {
        id: "0019-press-ids",
        description: "Each press of a button that changes something, named by the screen: sent again (the answer was lost), it is done once (platform/press.ts)",
        up: (db) => {
            db.raw.exec(`
        CREATE TABLE IF NOT EXISTS press_ids (
          user_id INTEGER NOT NULL,
          press_id TEXT NOT NULL,
          request TEXT NOT NULL,
          status INTEGER NOT NULL,
          response TEXT,
          boot TEXT NOT NULL,
          at TEXT NOT NULL,
          PRIMARY KEY (user_id, press_id)
        );
        CREATE INDEX IF NOT EXISTS press_ids_at ON press_ids(at);
      `);
        },
    },
    {
        id: "0020-viewer-description",
        description: "The Viewer role sees only the screens its permissions open (1.67), so it no longer says it looks at everything",
        up: (db) => {
            db.run("UPDATE roles SET description = ? WHERE key = 'viewer' AND description = ?", ["Reports and analytics of their pharmacy; changes nothing", "Can look at everything in their pharmacy, change nothing"]);
        },
    },
    {
        id: "0021-safety-memory-renal-infusion",
        description: "(1.67) Alert memory: each logged safety alert keeps the finding it was about, so one confirmed earlier in the stay "
            + "does not stop the pharmacist again; kidney dose rules per item and the patient's serum creatinine; an infusion's drug "
            + "amount and bag volume on its order (checked by the second pharmacist like the rest); the second pharmacist for "
            + "high-alert medicines is on for new installations, and stays as it was (off unless chosen) on existing ones",
        up: (db) => {
            const has = (t, c) => db.all(`PRAGMA table_info(${t})`).some((x) => x.name === c);
            if (!has("safety_alerts", "alert_key"))
                db.raw.exec("ALTER TABLE safety_alerts ADD COLUMN alert_key TEXT");
            db.raw.exec("CREATE INDEX IF NOT EXISTS ix_safety_alerts_memo ON safety_alerts(patient_id, alert_key) WHERE alert_key IS NOT NULL");
            // the latest serum creatinine (µmol/L) and the date of the result (YYYY-MM-DD)
            if (!has("patients", "creatinine_umol"))
                db.raw.exec("ALTER TABLE patients ADD COLUMN creatinine_umol REAL");
            if (!has("patients", "creatinine_at"))
                db.raw.exec("ALTER TABLE patients ADD COLUMN creatinine_at TEXT");
            db.raw.exec(`
        CREATE TABLE IF NOT EXISTS item_renal_rules (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          item_id TEXT NOT NULL REFERENCES items(id),
          crcl_below REAL NOT NULL,                 -- applies when the creatinine clearance (mL/min) is below this
          action TEXT NOT NULL CHECK (action IN ('avoid', 'limit', 'review')),
          max_single_dose REAL,                     -- limit: in the item's dose unit
          max_daily_dose REAL,
          max_daily_per_kg REAL,
          note TEXT,                                -- what to do, shown with the alert
          created_by INTEGER REFERENCES users(id),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS ix_item_renal_rules_item ON item_renal_rules(item_id);`);
            // an infusion: the drug amount in one bag ("40 mmol", "1 g") and the bag's volume; dose stays the volume, as the
            // drip label and the next-dispense calculator read it
            if (!has("medication_orders", "drug_amount"))
                db.raw.exec("ALTER TABLE medication_orders ADD COLUMN drug_amount TEXT");
            if (!has("medication_orders", "bag_volume_ml"))
                db.raw.exec("ALTER TABLE medication_orders ADD COLUMN bag_volume_ml REAL");
            if (has("medication_orders", "verified_at"))
                db.raw.exec(unverifyTriggerSql([...VERIFIED_FIELDS, ...INFUSION_FIELDS]));
            // An installation that already has users chose "off" by leaving the old default: keep it off there (a new one,
            // whose users come after its first start, takes the new default, on).
            if (db.get("SELECT 1 FROM users LIMIT 1"))
                db.run("INSERT OR IGNORE INTO settings(key, value) VALUES ('safety.high_alert_double_check', '0')");
        },
    },
    {
        id: "0022-verified-values",
        description: "What a second pharmacist verified (the checked fields of the order when it was verified), so the Today "
            + "screen can say what changed since an order went back to \"not verified\"",
        up: (db) => verifiedValuesMigration(db),
    },
    {
        id: "0023-unidentified-patients",
        description: "Unknown emergency patients: a patient registered before anyone knows who they are carries "
            + "their number (\"مجهول ١\") until identified; NULL for every other patient",
        up: (db) => {
            const has = db.all("PRAGMA table_info(patients)").some((c) => c.name === "unidentified");
            if (!has)
                db.raw.exec("ALTER TABLE patients ADD COLUMN unidentified INTEGER");
            db.raw.exec("CREATE INDEX IF NOT EXISTS ix_patients_unidentified ON patients(unidentified) WHERE unidentified IS NOT NULL");
        },
    },
    {
        id: "0024-template-infusion",
        description: "(1.68) An order template line keeps an infusion's drug amount and bag volume, as the order form does: applied, "
            + "the template's infusions arrive whole instead of with the bag volume alone",
        up: (db) => {
            const has = (c) => db.all("PRAGMA table_info(order_template_lines)").some((x) => x.name === c);
            if (!has("drug_amount"))
                db.raw.exec("ALTER TABLE order_template_lines ADD COLUMN drug_amount TEXT");
            if (!has("bag_volume_ml"))
                db.raw.exec("ALTER TABLE order_template_lines ADD COLUMN bag_volume_ml REAL");
        },
    },
    {
        id: "0025-offsite-backups",
        description: "(1.70) The online backup (modules/admin/offsite.ts): each upload of a backup to the hospital's online storage, "
            + "each check of the newest online copy, and each clean-up, kept for Admin → Backups and System health",
        up: (db) => {
            db.raw.exec(`CREATE TABLE IF NOT EXISTS offsite_backups (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at TEXT NOT NULL,
        kind TEXT NOT NULL,                  -- upload | test | prune
        object_key TEXT,
        size INTEGER,
        ok INTEGER NOT NULL,
        error TEXT,
        ms INTEGER NOT NULL DEFAULT 0,
        detail TEXT
      )`);
        },
    },
    {
        id: "0026-data-import-export",
        description: "Import from Excel and the data export (release 1.74): the items' pack size (units in one pack), and the "
            + "'Import from Excel' permission for pharmacy managers (the export's is the owner's until the owner gives it)",
        up: (db) => {
            const have = db.all("PRAGMA table_info(items)").map((c) => c.name);
            if (!have.includes("pack_size"))
                db.raw.exec("ALTER TABLE items ADD COLUMN pack_size REAL");
            const r = db.get("SELECT id, permissions FROM roles WHERE key = 'manager'");
            const perms = r ? JSON.parse(r.permissions || "[]") : [];
            if (r && !perms.includes("admin.import"))
                db.run("UPDATE roles SET permissions = ?, updated_at = ? WHERE id = ?", [JSON.stringify([...perms, "admin.import"]), new Date().toISOString(), r.id]);
        },
    },
    {
        id: "0027-scale-indexes",
        description: "(1.74) Indexes for years of history: the dispensing from a batch (TEMP stock used since the last receipt on "
            + "the Stock screen, a recall's trace, the returns dialog) and each batch's receipts. Without them the Stock screen "
            + "walked every dispense and movement and stopped the main server for minutes on a year of a hospital's work. "
            + "Also the active orders and the active patients, which the Today screen (asked every minute on every PC) and the "
            + "patient list otherwise found by reading every order and patient of the past years",
        up: (db) => {
            db.raw.exec(`CREATE INDEX IF NOT EXISTS ix_dispenses_batch ON dispenses(batch_id);
        CREATE INDEX IF NOT EXISTS ix_movements_in ON stock_movements(batch_id, at) WHERE qty_delta > 0;
        CREATE INDEX IF NOT EXISTS ix_orders_active ON medication_orders(patient_id) WHERE status = 'active';
        CREATE INDEX IF NOT EXISTS ix_patients_active ON patients(department_id) WHERE active = 1;`);
        },
    },
    {
        id: "0028-stewardship-medrec",
        description: "(1.74) Antimicrobial stewardship: which items are antimicrobials and which are restricted, the approval an "
            + "order for a restricted one waits for, and the day-3 and day-7 reviews; medication reconciliation: each stay's "
            + "home medicines, the decision on each, and the discharge comparison",
        up: (db) => { stewardshipMigration(db); medRecMigration(db); },
    },
    {
        id: "0029-knowledge-pack",
        description: "(1.74) The starter knowledge pack (core/knowledge.ts): each item's ingredient (INN) and drug group, confirmed "
            + "by a pharmacist; the pack's entries the hospital approved (knowledge_rules; interactions in interaction_rules, "
            + "marked with the pack entry they came from) and what it declined; the patient's pregnancy or breastfeeding; "
            + "an item's own pregnancy caution; the prescriber and the senior pharmacist of an override; the permission "
            + "\"Override contraindicated interactions and severe allergies\" for every role that maintains the safety rules",
        up: (db) => {
            const addCols = (table, cols) => {
                const have = db.all(`PRAGMA table_info(${table})`).map((c) => c.name);
                for (const [name, type] of cols)
                    if (!have.includes(name))
                        db.raw.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
            };
            addCols("items", [["inn", "TEXT"], ["drug_group", "TEXT"], ["inn_confirmed_by", "INTEGER REFERENCES users(id)"], ["inn_confirmed_at", "TEXT"],
                ["pregnancy_risk", "INTEGER NOT NULL DEFAULT 0"]]);
            addCols("interaction_rules", [["pack_key", "TEXT"], ["pack_hash", "TEXT"], ["pack_version", "TEXT"], ["edited", "INTEGER NOT NULL DEFAULT 0"]]);
            addCols("patients", [["pregnancy", "TEXT"], ["pregnancy_at", "TEXT"]]);
            addCols("safety_alerts", [["prescriber", "TEXT"], ["approved_by", "INTEGER REFERENCES users(id)"]]);
            db.raw.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS ux_interaction_rules_pack ON interaction_rules(pack_key) WHERE pack_key IS NOT NULL;
        CREATE TABLE IF NOT EXISTS knowledge_rules (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          section TEXT NOT NULL,              -- group | ingredient | allergy | duplicate | dose | high_alert | pregnancy
          pack_key TEXT,                      -- the pack entry it came from
          pack_hash TEXT,                     -- that entry's content when approved (a later pack shows what changed)
          pack_version TEXT,
          data TEXT NOT NULL,                 -- the entry (JSON), as approved or as the hospital edited it
          active INTEGER NOT NULL DEFAULT 1,
          edited INTEGER NOT NULL DEFAULT 0,  -- changed by the hospital: a later pack does not replace it unasked
          updated_by INTEGER REFERENCES users(id),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE UNIQUE INDEX IF NOT EXISTS ux_knowledge_rules_pack ON knowledge_rules(section, pack_key) WHERE pack_key IS NOT NULL;
        CREATE TABLE IF NOT EXISTS knowledge_decisions (
          section TEXT NOT NULL,
          pack_key TEXT NOT NULL,
          pack_hash TEXT NOT NULL,            -- the version of the entry decided on ('removed': the pack dropped it)
          pack_version TEXT,
          decision TEXT NOT NULL,             -- approved | declined
          decided_by INTEGER REFERENCES users(id),
          decided_at TEXT NOT NULL,
          PRIMARY KEY (section, pack_key, pack_hash)
        );`);
            const at = new Date().toISOString();
            for (const r of db.all("SELECT id, permissions FROM roles")) {
                let perms = [];
                try {
                    perms = JSON.parse(r.permissions || "[]");
                }
                catch {
                    continue;
                }
                if (perms.includes("safety.rules") && !perms.includes("safety.override"))
                    db.run("UPDATE roles SET permissions = ?, updated_at = ? WHERE id = ?", [JSON.stringify([...perms, "safety.override"]), at, r.id]);
            }
        },
    },
    {
        id: "0030-hospital-administrator-role",
        description: "(1.74) The hospital's top role is called Hospital administrator, so that \"owner\" means only the system's owner "
            + "(the seller, who licenses it and turns it off). Only the label: the role's key stays 'owner', and a name the hospital "
            + "gave it, or one another role already has, is kept",
        up: (db) => {
            const taken = db.get("SELECT 1 FROM roles WHERE name = ? COLLATE NOCASE AND key <> 'owner'", [HOSPITAL_ADMIN.name]);
            if (!taken)
                db.run("UPDATE roles SET name = ?, description = ?, updated_at = ? WHERE key = 'owner' AND name = 'Owner'", [HOSPITAL_ADMIN.name, HOSPITAL_ADMIN.description, new Date().toISOString()]);
            // the setup wizard's account was named "Owner" too
            db.run("UPDATE users SET display_name = 'Administrator' WHERE display_name = 'Owner' AND role_id = (SELECT id FROM roles WHERE key = 'owner')");
        },
    },
    {
        id: "0031-write-off-reasons",
        description: "(1.74) Why stock was written off: a reason on the stock movements that reduce stock by hand (expired, damaged, "
            + "recalled, lost, count difference, other), for the waste report; and an index on the movements' time for the "
            + "reports that read the ledger by period (waste, stock-outs, stock value on a past day)",
        up: (db) => {
            // optional: older adjustments have none (the waste report shows them as "No reason given")
            if (!db.all("PRAGMA table_info(stock_movements)").some((c) => c.name === "reason"))
                db.raw.exec("ALTER TABLE stock_movements ADD COLUMN reason TEXT");
            db.raw.exec("CREATE INDEX IF NOT EXISTS ix_movements_at ON stock_movements(at)");
        },
    },
    {
        id: "0032-ward-workflow",
        description: "(1.74) The ward's everyday work: as-needed (PRN) orders with their daily maximum, interval and indication; "
            + "the bed or room of a patient's stay; a real discharge (when, where to, and the orders it stopped); the wasted part "
            + "of a controlled medicine with its witness, and a witness on a controlled dispense",
        up: (db) => wardWorkflowMigration(db),
    },
    {
        id: "0033-quality-records",
        description: "(1.75) The quality records GAHAR asks for: side-effect reports with the fields of the EDA's yellow card, "
            + "medication errors with near misses and therapy problems, and the monthly inspections of the places medicines are "
            + "stored, with a checklist to start from",
        up: (db) => qualityMigration(db),
    },
    {
        id: "0034-accreditation-lists",
        description: "Accreditation lists and records (release 1.75): the formulary with its versions, changes and shortage notices, "
            + "an item's indications and side effects, the yearly approval of the high-alert and look-alike lists, "
            + "the minutes of medicines destroyed, and an item's DDD when the hospital corrects it",
        up: (db) => accreditationMigration(db),
    },
    {
        id: "0035-interaction-arabic",
        description: "(1.75) The Arabic of a starter-pack interaction's words, approved with it, for the alerts of the Arabic interface "
            + "(the pack's other rules keep theirs in knowledge_rules.data)",
        up: (db) => {
            // optional: rules approved before have none, and their alerts stay in English until the pack's new version is approved
            const have = new Set(db.all("PRAGMA table_info(interaction_rules)").map((c) => c.name));
            for (const c of ["message_ar", "advice_ar"])
                if (!have.has(c))
                    db.raw.exec(`ALTER TABLE interaction_rules ADD COLUMN ${c} TEXT`);
        },
    },
    {
        id: "0036-pc-clock",
        description: "(1.75) When each pharmacy PC's last work was done, and when its clock was last seen to go back between two pieces "
            + "of work, for the audit log and System health (platform/pc-clock.ts)",
        up: (db) => {
            const has = new Set(db.all("PRAGMA table_info(nodes)").map((c) => c.name));
            if (!has.has("last_work_at"))
                db.raw.exec("ALTER TABLE nodes ADD COLUMN last_work_at TEXT");
            if (!has.has("clock_back"))
                db.raw.exec("ALTER TABLE nodes ADD COLUMN clock_back TEXT");
        },
    },
    {
        id: "0037-table-editor",
        description: "(1.77) What was corrected in Admin → Tables, with what undoing it needs, and the saved views (modules/tables/schema.ts)",
        up: tablesMigration,
    },
    {
        id: "0038-care",
        description: "(1.78) One line a day about how the main server does, and its last internal errors without any data (modules/care/schema.ts)",
        up: careMigration,
    },
    {
        id: "0039-pharmacy-desk",
        description: "(1.78) The pharmacy desk: shift handovers with their notes, tasks, the drug information log, and policies with who read them "
            + "and the staff's training (modules/desk/schema.ts)",
        up: deskMigration,
    },
    {
        id: "0040-clinical-parts",
        description: "(1.78) Lab results with the hospital's tests, limits and monitoring rules, the patient's creatinine kept in step with them (modules/labs/schema.ts); IV preparation cards and worksheets (modules/ivprep/schema.ts)",
        up: (db) => { labsMigration(db); ivPrepMigration(db); },
    },
    {
        id: "0041-buying",
        description: "(1.78) Supplier invoices and payments, the yearly need, and requests for medicines outside the formulary (modules/buying/schema.ts)",
        up: buyingMigration,
    },
];
export function runVersionedMigrations(db) {
    db.raw.exec("CREATE TABLE IF NOT EXISTS schema_meta (key TEXT PRIMARY KEY, value TEXT)");
    for (const m of MIGRATIONS) {
        const key = `migration:${m.id}`;
        if (db.get("SELECT 1 FROM schema_meta WHERE key = ?", [key]))
            continue;
        m.up(db);
        db.run("INSERT OR REPLACE INTO schema_meta(key, value) VALUES (?, ?)", [key, new Date().toISOString()]);
    }
    // Tables added to schema.sql later get the same treatment.
    ensureAutoincrement(db);
}
const INT_PK = /(\bid\s+INTEGER\s+PRIMARY\s+KEY)(?!\s+AUTOINCREMENT)/i;
/**
 * Rebuilds every table whose `id INTEGER PRIMARY KEY` lacks AUTOINCREMENT (SQLite's documented 12-step procedure), so
 * ids come from sqlite_sequence. Data, indexes and foreign keys are kept.
 */
export function ensureAutoincrement(db) {
    const tables = db.all("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND sql IS NOT NULL")
        .filter((t) => INT_PK.test(t.sql));
    if (!tables.length)
        return;
    const raw = db.raw;
    raw.pragma("foreign_keys = OFF");
    raw.pragma("legacy_alter_table = ON");
    try {
        db.tx(() => {
            for (const t of tables) {
                const extras = db.all("SELECT sql FROM sqlite_master WHERE tbl_name = ? AND type IN ('index', 'trigger') AND sql IS NOT NULL", [t.name]);
                const tmp = `__rebuild_${t.name}`;
                const createSql = t.sql
                    .replace(/^CREATE TABLE\s+(IF NOT EXISTS\s+)?("?)[A-Za-z0-9_]+\2/i, `CREATE TABLE "${tmp}"`)
                    .replace(INT_PK, "$1 AUTOINCREMENT");
                raw.exec(createSql);
                raw.exec(`INSERT INTO "${tmp}" SELECT * FROM "${t.name}"`);
                raw.exec(`DROP TABLE "${t.name}"`);
                raw.exec(`ALTER TABLE "${tmp}" RENAME TO "${t.name}"`);
                for (const x of extras)
                    raw.exec(x.sql);
            }
        });
    }
    finally {
        raw.pragma("legacy_alter_table = OFF");
        raw.pragma("foreign_keys = ON");
    }
}
