import { INFUSION_FIELDS, unverifyTriggerSql, VERIFIED_FIELDS } from "../clinical/schema.js";
/** The PRN fields a second pharmacist checks with the rest of the order. */
export const PRN_FIELDS = ["prn_max_per_day", "prn_min_hours", "prn_indication"];
export function wardWorkflowMigration(db) {
    const addCols = (table, cols) => {
        const have = db.all(`PRAGMA table_info(${table})`).map((c) => c.name);
        for (const [name, type] of cols)
            if (!have.includes(name))
                db.raw.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
    };
    addCols("medication_orders", [
        ["prn_max_per_day", "REAL"], // most doses in one medical day (NULL: no limit)
        ["prn_min_hours", "REAL"], // shortest time between doses, hours (NULL: none)
        ["prn_indication", "TEXT"], // what it is for ("للألم", "للحرارة"), printed on the label
        ["discharge_stopped_at", "TEXT"], // stopped by the patient's discharge at this time (shown for review on restore)
    ]);
    addCols("patients", [
        ["bed", "TEXT"], // bed / room of the current stay ("12", "ICU-3")
        ["discharged_at", "TEXT"], // the last discharge: when, where to, and a note
        ["discharge_destination", "TEXT"], // home | transfer | death | against_advice
        ["discharge_note", "TEXT"],
    ]);
    addCols("dispenses", [["witness_id", "INTEGER REFERENCES users(id)"]]);
    db.raw.exec(`
  CREATE INDEX IF NOT EXISTS ix_patients_bed ON patients(bed) WHERE bed IS NOT NULL;
  -- the wasted part of a controlled medicine (half an ampoule), witnessed: its stock movement is an 'adjust' with
  -- ref cd_waste:<id>, so the register balances with the cupboard
  CREATE TABLE IF NOT EXISTS cd_waste (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    location_id INTEGER NOT NULL REFERENCES locations(id),
    item_id TEXT NOT NULL REFERENCES items(id),
    batch_id INTEGER NOT NULL REFERENCES batches(id),
    qty REAL NOT NULL CHECK (qty > 0),
    at TEXT NOT NULL,
    patient_id TEXT,
    run_id TEXT,                          -- the dispense whose remainder it was, when known
    reason TEXT,
    user_id INTEGER REFERENCES users(id),
    witness_id INTEGER NOT NULL REFERENCES users(id)
  );
  CREATE INDEX IF NOT EXISTS ix_cd_waste ON cd_waste(location_id, item_id, at);`);
    db.run("INSERT OR IGNORE INTO order_types(code, name, is_regular, sort) VALUES ('prn', 'عند اللزوم', 0, 6)");
    db.run("INSERT OR IGNORE INTO dispense_types(code, name, legacy_name) VALUES ('prn', 'صرف عند اللزوم', 'PRN supply')");
    // a changed limit, interval or indication takes the order back to "not verified", as a changed dose does
    const has = db.all("PRAGMA table_info(medication_orders)").some((c) => c.name === "verified_at");
    if (has)
        db.raw.exec(unverifyTriggerSql([...VERIFIED_FIELDS, ...INFUSION_FIELDS, ...PRN_FIELDS]));
}
