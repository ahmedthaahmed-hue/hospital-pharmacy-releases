export function ivPrepMigration(db) {
    db.raw.exec(`
  -- how the hospital prepares an item. Every figure is typed by the hospital from its reference; none ships. A card that
  -- was approved is never changed: an edit is a new version, and the old one stays in use until that is approved
  CREATE TABLE IF NOT EXISTS iv_cards (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    item_id TEXT NOT NULL REFERENCES items(id),
    version INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'replaced', 'withdrawn')),
    vial_amount REAL, vial_unit TEXT,        -- the drug in one vial or ampoule (500 mg)
    solvent TEXT, solvent_ml REAL,           -- what it is dissolved in, and how much is added (nothing: a ready solution)
    vial_ml REAL,                            -- the volume in the vial once dissolved
    diluents TEXT NOT NULL DEFAULT '[]',     -- JSON: [{itemId, name}] the fluids it may be diluted in
    final_ml REAL,                           -- the usual final volume
    conc_min REAL, conc_max REAL,            -- limits of the final concentration, in vial_unit per mL
    rate TEXT,
    room_hours REAL, fridge_hours REAL,      -- how long the preparation may be used
    protect_light INTEGER NOT NULL DEFAULT 0,
    notes TEXT,
    source TEXT NOT NULL,
    written_by INTEGER REFERENCES users(id), written_at TEXT NOT NULL,
    approved_by INTEGER REFERENCES users(id), approved_at TEXT,
    ended_by INTEGER REFERENCES users(id), ended_at TEXT, end_reason TEXT
  );
  CREATE INDEX IF NOT EXISTS ix_iv_cards_item ON iv_cards(item_id, status);
  -- one worksheet: a dose for a patient's order, or a batch made ahead for nobody yet
  CREATE TABLE IF NOT EXISTS iv_preps (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    location_id INTEGER NOT NULL REFERENCES locations(id),
    patient_id TEXT REFERENCES patients(id),
    order_id INTEGER REFERENCES medication_orders(id) ON DELETE SET NULL,
    item_id TEXT NOT NULL REFERENCES items(id),
    card_id INTEGER REFERENCES iv_cards(id),
    card TEXT,                               -- JSON: the approved card as it was used; NULL: nothing was checked
    status TEXT NOT NULL DEFAULT 'prepared' CHECK (status IN ('prepared', 'checked', 'cancelled')),
    bags INTEGER NOT NULL DEFAULT 1,         -- how many alike were made (bags or syringes)
    dose TEXT,                               -- the dose as ordered, in words
    dose_amount REAL, dose_unit TEXT,        -- in each bag
    draw_ml REAL, diluent TEXT, final_ml REAL, conc REAL,
    storage TEXT NOT NULL CHECK (storage IN ('room', 'fridge')),
    protect_light INTEGER NOT NULL DEFAULT 0,
    rate TEXT,
    findings TEXT,                           -- JSON: what is outside the card
    reason TEXT,                             -- why it was made all the same
    prepared_at TEXT NOT NULL, prepared_by INTEGER REFERENCES users(id),
    use_before TEXT,                         -- NULL: not known, and the label says so
    use_before_from TEXT CHECK (use_before_from IN ('card', 'expiry', 'typed')),
    checked_by INTEGER REFERENCES users(id), checked_at TEXT,
    notes TEXT,
    cancelled_at TEXT, cancelled_by INTEGER REFERENCES users(id), cancel_reason TEXT
  );
  CREATE INDEX IF NOT EXISTS ix_iv_preps_at ON iv_preps(location_id, prepared_at);
  CREATE INDEX IF NOT EXISTS ix_iv_preps_order ON iv_preps(order_id);
  -- what went into it, a row for each batch. dispensed: from a dispense already recorded (its line: dispense_id), so nothing
  -- leaves the stock again; stock: taken from the shelf for this preparation; typed: not from this pharmacy's stock
  CREATE TABLE IF NOT EXISTS iv_prep_lines (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    prep_id INTEGER NOT NULL REFERENCES iv_preps(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('drug', 'solvent', 'diluent', 'other')),
    item_id TEXT REFERENCES items(id),
    name TEXT NOT NULL,
    qty REAL NOT NULL,
    batch_no TEXT, expiry TEXT,
    source TEXT NOT NULL CHECK (source IN ('dispensed', 'stock', 'typed')),
    dispense_id INTEGER REFERENCES dispenses(id) ON DELETE SET NULL
  );
  CREATE INDEX IF NOT EXISTS ix_iv_prep_lines_prep ON iv_prep_lines(prep_id);
  CREATE INDEX IF NOT EXISTS ix_iv_prep_lines_dispense ON iv_prep_lines(dispense_id);
  -- preparations thrown away, or come back from the ward unused. The ingredients left the stock already: nothing moves
  CREATE TABLE IF NOT EXISTS iv_prep_outcomes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    prep_id INTEGER NOT NULL REFERENCES iv_preps(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('wasted', 'returned')),
    bags INTEGER NOT NULL,
    reason TEXT NOT NULL,
    at TEXT NOT NULL, user_id INTEGER REFERENCES users(id)
  );
  CREATE INDEX IF NOT EXISTS ix_iv_prep_outcomes_prep ON iv_prep_outcomes(prep_id);
  `);
}
