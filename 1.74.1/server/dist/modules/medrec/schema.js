export function medRecMigration(db) {
    db.raw.exec(`
  CREATE TABLE IF NOT EXISTS med_recs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    patient_id TEXT NOT NULL REFERENCES patients(id),
    stay_from TEXT NOT NULL,            -- the start of the stay it belongs to
    no_home_meds INTEGER NOT NULL DEFAULT 0,   -- asked: the patient takes no medicines at home
    reconciled_at TEXT,                 -- when every line first had a decision (the 24-hour figure)
    reconciled_by INTEGER REFERENCES users(id),
    discharge_at TEXT,                  -- the discharge comparison saved
    discharge_by INTEGER REFERENCES users(id),
    discharge_orders TEXT,              -- JSON: the orders the patient goes home on
    created_by INTEGER REFERENCES users(id),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS ix_med_recs_patient ON med_recs(patient_id, stay_from);
  CREATE TABLE IF NOT EXISTS med_rec_lines (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    rec_id INTEGER NOT NULL REFERENCES med_recs(id) ON DELETE CASCADE,
    text TEXT NOT NULL,                 -- the medicine as the patient or family named it
    item_id TEXT REFERENCES items(id),  -- the catalogue item, when there is one
    dose TEXT,
    frequency_hours REAL,
    frequency_text TEXT,                -- "when needed", "with meals"…
    route TEXT,
    source TEXT NOT NULL CHECK (source IN ('patient', 'family', 'record', 'other')),
    decision TEXT CHECK (decision IN ('continue', 'stop', 'change', 'hold')),
    reason TEXT,
    order_id INTEGER REFERENCES medication_orders(id) ON DELETE SET NULL,   -- the order "continue" or "change" made
    decided_by INTEGER REFERENCES users(id),
    decided_at TEXT,
    discharge TEXT CHECK (discharge IN ('resume', 'stop')),   -- at discharge, a line not continued by an order
    discharge_reason TEXT,
    created_by INTEGER REFERENCES users(id),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS ix_med_rec_lines_rec ON med_rec_lines(rec_id);`);
}
