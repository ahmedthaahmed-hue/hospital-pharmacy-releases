export function accreditationMigration(db) {
    const addCols = (table, cols) => {
        const have = db.all(`PRAGMA table_info(${table})`).map((c) => c.name);
        for (const [name, type] of cols)
            if (!have.includes(name))
                db.raw.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
    };
    addCols("items", [
        ["indications", "TEXT"], // what it is used for, as the hospital's formulary says it
        ["side_effects", "TEXT"], // risks and side effects, likewise
        ["concentrated_electrolyte", "INTEGER"], // 1 yes, 0 no, NULL not decided (a suggestion shows)
    ]);
    db.raw.exec(`
  CREATE TABLE IF NOT EXISTS formulary_versions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    version TEXT NOT NULL,
    approved_on TEXT NOT NULL,             -- the committee's date
    approved_by TEXT NOT NULL,             -- the committee, and who signed for it
    note TEXT,
    item_count INTEGER NOT NULL,
    listing TEXT NOT NULL,                 -- JSON: the list as approved (formulary.ts Listing), what the booklet prints
    user_id INTEGER REFERENCES users(id),
    at TEXT NOT NULL
  );
  -- the items on the formulary now (the last approved version's)
  CREATE TABLE IF NOT EXISTS formulary_items (
    item_id TEXT PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
    version_id INTEGER NOT NULL REFERENCES formulary_versions(id)   -- the version that added it
  );
  -- additions and deletions: version_id NULL while they wait for the committee
  CREATE TABLE IF NOT EXISTS formulary_changes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('add', 'remove')),
    reason TEXT NOT NULL,
    at TEXT NOT NULL,
    user_id INTEGER REFERENCES users(id),
    version_id INTEGER REFERENCES formulary_versions(id)
  );
  CREATE INDEX IF NOT EXISTS ix_formulary_changes ON formulary_changes(version_id, item_id);

  CREATE TABLE IF NOT EXISTS shortage_notices (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    location_id INTEGER NOT NULL REFERENCES locations(id),
    at TEXT NOT NULL,
    note TEXT,
    user_id INTEGER REFERENCES users(id)
  );
  CREATE TABLE IF NOT EXISTS shortage_notice_lines (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    notice_id INTEGER NOT NULL REFERENCES shortage_notices(id) ON DELETE CASCADE,
    item_id TEXT NOT NULL REFERENCES items(id),
    out_since TEXT,
    alternative TEXT,
    expected TEXT                          -- when it is expected back, as typed
  );
  CREATE INDEX IF NOT EXISTS ix_shortage_lines ON shortage_notice_lines(notice_id);

  CREATE TABLE IF NOT EXISTS safety_list_approvals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    list TEXT NOT NULL CHECK (list IN ('high_alert', 'lasa')),
    approved_on TEXT NOT NULL,
    approved_by TEXT NOT NULL,
    note TEXT,
    item_ids TEXT NOT NULL,                -- JSON: the items on the list when it was approved
    user_id INTEGER REFERENCES users(id),
    at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS ix_safety_list_approvals ON safety_list_approvals(list, approved_on);

  CREATE TABLE IF NOT EXISTS destruction_records (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    location_id INTEGER NOT NULL REFERENCES locations(id),
    status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'done')),
    no INTEGER, year INTEGER,              -- its number in that year at that pharmacy, given when it is completed
    held_on TEXT NOT NULL,                 -- the day of the destruction
    place TEXT, method TEXT,
    committee TEXT NOT NULL DEFAULT '[]',  -- JSON: [{ name, job }]
    reference TEXT,                        -- the letter or permit it was done under
    note TEXT,
    created_by INTEGER REFERENCES users(id), created_at TEXT NOT NULL,
    done_by INTEGER REFERENCES users(id), done_at TEXT,
    witness_id INTEGER REFERENCES users(id)   -- the second person who signed, when it holds controlled medicines
  );
  CREATE INDEX IF NOT EXISTS ix_destruction_records ON destruction_records(location_id, status, held_on);
  CREATE TABLE IF NOT EXISTS destruction_lines (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    record_id INTEGER NOT NULL REFERENCES destruction_records(id) ON DELETE CASCADE,
    batch_id INTEGER NOT NULL REFERENCES batches(id),
    source TEXT NOT NULL CHECK (source IN ('shelf', 'written_off')),
    movement_id INTEGER REFERENCES stock_movements(id),   -- written_off: the write-off; shelf: the movement completing it wrote
    qty REAL NOT NULL CHECK (qty > 0),
    reason TEXT NOT NULL,                  -- expired | damaged | recalled
    unit_cost REAL,                        -- the cost of a unit when it was completed (NULL: none recorded)
    controlled TEXT                        -- narcotic | psychotropic, as marked when it was completed
  );
  CREATE INDEX IF NOT EXISTS ix_destruction_lines ON destruction_lines(record_id);
  CREATE INDEX IF NOT EXISTS ix_destruction_lines_movement ON destruction_lines(movement_id);

  CREATE TABLE IF NOT EXISTS ddd_items (
    item_id TEXT PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
    counted INTEGER NOT NULL DEFAULT 1,    -- 0: left out of the figures (for the skin or the eye)
    ddd_row TEXT,                          -- the WHO row (ddd-data.ts id); NULL: as read from the item
    amount REAL,                           -- grams (or million units) of it in one dispensing unit; NULL: as read
    user_id INTEGER REFERENCES users(id),
    at TEXT NOT NULL
  );`);
}
