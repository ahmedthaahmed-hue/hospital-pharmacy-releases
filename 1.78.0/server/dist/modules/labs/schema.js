/**
 * The tests a hospital starts with: names and units only. No limit ships with the system: the hospital types the ones its
 * own laboratory prints, with where they come from. "level" is a medicine's level in the blood.
 */
export const STARTER_TESTS = [
    { code: "creatinine", name: "Creatinine", ar: "كرياتينين", unit: "µmol/L", kind: "test" },
    { name: "Urea", ar: "يوريا", unit: "mg/dL", kind: "test" },
    { name: "Potassium", ar: "بوتاسيوم", unit: "mmol/L", kind: "test" },
    { name: "Sodium", ar: "صوديوم", unit: "mmol/L", kind: "test" },
    { name: "Calcium (total)", ar: "كالسيوم كلي", unit: "mg/dL", kind: "test" },
    { name: "Magnesium", ar: "ماغنسيوم", unit: "mg/dL", kind: "test" },
    { name: "Phosphate", ar: "فوسفات", unit: "mg/dL", kind: "test" },
    { name: "Glucose", ar: "سكر", unit: "mg/dL", kind: "test" },
    { name: "Haemoglobin", ar: "هيموجلوبين", unit: "g/dL", kind: "test" },
    { name: "White cells", ar: "كرات دم بيضاء", unit: "10^9/L", kind: "test" },
    { name: "Neutrophils", ar: "خلايا متعادلة", unit: "10^9/L", kind: "test" },
    { name: "Platelets", ar: "صفائح دموية", unit: "10^9/L", kind: "test" },
    { name: "INR", ar: "INR (سيولة الدم)", unit: "ratio", kind: "test" },
    { name: "aPTT", ar: "aPTT (زمن الثرومبوبلاستين الجزئي)", unit: "s", kind: "test" },
    { name: "ALT", ar: "ALT (إنزيم الكبد)", unit: "U/L", kind: "test" },
    { name: "AST", ar: "AST (إنزيم الكبد)", unit: "U/L", kind: "test" },
    { name: "Bilirubin (total)", ar: "بيليروبين كلي", unit: "mg/dL", kind: "test" },
    { name: "Albumin", ar: "ألبومين", unit: "g/dL", kind: "test" },
    { name: "CRP", ar: "بروتين سي التفاعلي (CRP)", unit: "mg/L", kind: "test" },
    { name: "Lactate", ar: "لاكتات", unit: "mmol/L", kind: "test" },
    { name: "Vancomycin level", ar: "مستوى فانكوميسين", unit: "mg/L", kind: "level" },
    { name: "Gentamicin level", ar: "مستوى جنتاميسين", unit: "mg/L", kind: "level" },
    { name: "Amikacin level", ar: "مستوى أميكاسين", unit: "mg/L", kind: "level" },
    { name: "Digoxin level", ar: "مستوى ديجوكسين", unit: "ng/mL", kind: "level" },
    { name: "Phenytoin level", ar: "مستوى فينيتوين", unit: "mg/L", kind: "level" },
    { name: "Valproate level", ar: "مستوى فالبروات", unit: "mg/L", kind: "level" },
    { name: "Carbamazepine level", ar: "مستوى كاربامازيبين", unit: "mg/L", kind: "level" },
    { name: "Theophylline level", ar: "مستوى ثيوفيللين", unit: "mg/L", kind: "level" },
    { name: "Lithium level", ar: "مستوى ليثيوم", unit: "mmol/L", kind: "level" },
    { name: "Ciclosporin level", ar: "مستوى سيكلوسبورين", unit: "ng/mL", kind: "level" },
    { name: "Tacrolimus level", ar: "مستوى تاكروليموس", unit: "ng/mL", kind: "level" },
];
export function labsMigration(db) {
    db.raw.exec(`
  -- the hospital's list of tests. The limits are the hospital's own, typed with their source; none ships
  CREATE TABLE IF NOT EXISTS lab_tests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    code TEXT UNIQUE,                       -- 'creatinine': the only test the system itself reads (kidney dose checks)
    name TEXT NOT NULL,
    name_ar TEXT,
    unit TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'test' CHECK (kind IN ('test', 'level')),
    low REAL, high REAL,                    -- below low: low; above high: high
    crit_low REAL, crit_high REAL,          -- at or below crit_low, at or above crit_high: critical
    source TEXT,                            -- where the limits come from (required with any limit)
    limits_by INTEGER REFERENCES users(id), limits_at TEXT,
    sort INTEGER NOT NULL DEFAULT 0,
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL
  );
  -- a result. Never rewritten: a wrong one is struck out (void) with the reason, and typed again
  CREATE TABLE IF NOT EXISTS lab_results (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    patient_id TEXT NOT NULL REFERENCES patients(id),
    test_id INTEGER NOT NULL REFERENCES lab_tests(id),
    value REAL NOT NULL,
    qualifier TEXT CHECK (qualifier IN ('<', '>')),   -- as the laboratory wrote it ("<0.3")
    unit TEXT NOT NULL,                     -- the unit it was typed in
    umol REAL,                              -- creatinine only: in µmol/L (what the kidney checks read)
    taken_at TEXT NOT NULL,                 -- when the sample was taken
    time_known INTEGER NOT NULL DEFAULT 1,  -- 0: only its day is known
    order_id INTEGER REFERENCES medication_orders(id) ON DELETE SET NULL,   -- the medicine this level is about
    last_dose_at TEXT,                      -- the last dose before the sample
    last_dose_from TEXT CHECK (last_dose_from IN ('dispensed', 'typed')),
    note TEXT,
    source TEXT NOT NULL DEFAULT 'typed' CHECK (source IN ('typed', 'record')),   -- record: the creatinine written on the patient's record
    entered_at TEXT NOT NULL,
    entered_by INTEGER REFERENCES users(id),
    void_at TEXT, void_by INTEGER REFERENCES users(id), void_reason TEXT
  );
  CREATE INDEX IF NOT EXISTS ix_lab_results_patient ON lab_results(patient_id, test_id, taken_at);
  -- what the hospital wants watched: a test for whoever is on a medicine (an item, an ingredient, a drug group)
  CREATE TABLE IF NOT EXISTS lab_monitor_rules (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL CHECK (kind IN ('item', 'ingredient', 'class', 'group')),
    value TEXT NOT NULL,
    test_id INTEGER NOT NULL REFERENCES lab_tests(id),
    timing TEXT NOT NULL CHECK (timing IN ('days', 'dose')),   -- days: a result from the last n days; dose: one before dose n
    n INTEGER NOT NULL CHECK (n >= 1),
    source TEXT NOT NULL,                   -- the hospital's reason or reference
    active INTEGER NOT NULL DEFAULT 1,
    created_by INTEGER REFERENCES users(id), created_at TEXT NOT NULL,
    updated_by INTEGER REFERENCES users(id), updated_at TEXT NOT NULL
  );
  -- "not needed for this patient until …", with the reason
  CREATE TABLE IF NOT EXISTS lab_monitor_skips (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    rule_id INTEGER NOT NULL REFERENCES lab_monitor_rules(id),
    patient_id TEXT NOT NULL REFERENCES patients(id),
    order_id INTEGER REFERENCES medication_orders(id) ON DELETE SET NULL,
    until TEXT NOT NULL,                    -- the last day it is left out of the list
    reason TEXT NOT NULL,
    at TEXT NOT NULL, user_id INTEGER REFERENCES users(id)
  );
  CREATE INDEX IF NOT EXISTS ix_lab_skips_patient ON lab_monitor_skips(patient_id, rule_id);
  `);
    if (!db.get("SELECT 1 FROM lab_tests LIMIT 1"))
        STARTER_TESTS.forEach((t, i) => db.run("INSERT INTO lab_tests(code, name, name_ar, unit, kind, sort, created_at) VALUES (?,?,?,?,?,?,?)", [t.code ?? null, t.name, t.ar, t.unit, t.kind, i + 1, "2026-01-01T00:00:00"]));
    // the creatinine already on the patients' records starts their history
    db.raw.exec(`
  INSERT INTO lab_results(patient_id, test_id, value, unit, umol, taken_at, time_known, source, entered_at)
    SELECT id, ${CREATININE_TEST}, creatinine_umol, 'µmol/L', creatinine_umol, substr(creatinine_at, 1, 10) || 'T00:00:00', 0, 'record', COALESCE(updated_at, creatinine_at)
    FROM patients WHERE creatinine_umol IS NOT NULL AND creatinine_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM lab_results);
  `);
    creatinineTriggers(db);
}
const CREATININE_TEST = "(SELECT id FROM lab_tests WHERE code = 'creatinine')";
/** The patient's latest creatinine that was not struck out; of two samples of one time, the one written last. */
const latest = (patient, what) => `(SELECT ${what} FROM lab_results WHERE patient_id = ${patient} AND umol IS NOT NULL AND void_at IS NULL ORDER BY taken_at DESC, id DESC LIMIT 1)`;
/**
 * One creatinine, wherever it was typed. The kidney dose checks, the calculators and the patient's record keep reading
 * patients.creatinine_umol / creatinine_at; the results keep the history. The database itself keeps them in step, so no
 * screen, import, merge of two records or correction in Tables can leave them different:
 *   - a creatinine result added, struck out, or moved to another patient sets the patient's to their latest one;
 *   - a creatinine written on the patient's record (the patient form, Tables, the demo) becomes a result.
 * (A pharmacy PC's copy and a restored backup are written with the triggers off, both tables whole: nothing runs twice.)
 */
export function creatinineTriggers(db) {
    const sync = (p) => `UPDATE patients SET creatinine_umol = ${latest(p, "umol")}, creatinine_at = ${latest(p, "substr(taken_at, 1, 10)")}
      WHERE id = ${p} AND (creatinine_umol IS NOT ${latest(p, "umol")} OR substr(creatinine_at, 1, 10) IS NOT ${latest(p, "substr(taken_at, 1, 10)")});`;
    const day = "substr(NEW.creatinine_at, 1, 10)";
    const stamp = "COALESCE(NEW.updated_at, NEW.creatinine_at)";
    // what the record now says is the latest: a later result it replaces, and a value typed on the record for the same day,
    // are struck out, never deleted
    const write = `
      UPDATE lab_results SET void_at = ${stamp}, void_reason = 'Replaced on the patient''s record'
        WHERE patient_id = NEW.id AND umol IS NOT NULL AND void_at IS NULL AND (substr(taken_at, 1, 10) > ${day} OR (substr(taken_at, 1, 10) = ${day} AND source = 'record'));
      INSERT INTO lab_results(patient_id, test_id, value, unit, umol, taken_at, time_known, source, entered_at)
        VALUES (NEW.id, ${CREATININE_TEST}, NEW.creatinine_umol, 'µmol/L', NEW.creatinine_umol,
          MAX(CASE WHEN substr(NEW.updated_at, 1, 10) = ${day} THEN substr(NEW.updated_at, 1, 19) ELSE ${day} || 'T00:00:00' END,
            COALESCE((SELECT MAX(taken_at) FROM lab_results WHERE patient_id = NEW.id AND umol IS NOT NULL AND void_at IS NULL AND substr(taken_at, 1, 10) = ${day}), '')),
          0, 'record', ${stamp});`;
    const differs = `NEW.creatinine_umol IS NOT NULL AND NEW.creatinine_at IS NOT NULL
      AND (NEW.creatinine_umol IS NOT ${latest("NEW.id", "umol")} OR ${day} IS NOT ${latest("NEW.id", "substr(taken_at, 1, 10)")})`;
    db.raw.exec(`
  DROP TRIGGER IF EXISTS tr_lab_creatinine_new; DROP TRIGGER IF EXISTS tr_lab_creatinine_changed; DROP TRIGGER IF EXISTS tr_lab_creatinine_gone;
  DROP TRIGGER IF EXISTS tr_patient_creatinine_new; DROP TRIGGER IF EXISTS tr_patient_creatinine; DROP TRIGGER IF EXISTS tr_patient_creatinine_none;
  CREATE TRIGGER tr_lab_creatinine_new AFTER INSERT ON lab_results WHEN NEW.umol IS NOT NULL AND NEW.void_at IS NULL BEGIN ${sync("NEW.patient_id")} END;
  CREATE TRIGGER tr_lab_creatinine_changed AFTER UPDATE OF patient_id, umol, taken_at, void_at ON lab_results WHEN NEW.umol IS NOT NULL OR OLD.umol IS NOT NULL
    BEGIN ${sync("OLD.patient_id")} ${sync("NEW.patient_id")} END;
  CREATE TRIGGER tr_lab_creatinine_gone AFTER DELETE ON lab_results WHEN OLD.umol IS NOT NULL AND OLD.void_at IS NULL BEGIN ${sync("OLD.patient_id")} END;
  CREATE TRIGGER tr_patient_creatinine_new AFTER INSERT ON patients WHEN ${differs} BEGIN ${write} END;
  CREATE TRIGGER tr_patient_creatinine AFTER UPDATE OF creatinine_umol, creatinine_at ON patients WHEN ${differs} BEGIN ${write} END;
  CREATE TRIGGER tr_patient_creatinine_none AFTER UPDATE OF creatinine_umol ON patients
    WHEN NEW.creatinine_umol IS NULL AND ${latest("NEW.id", "umol")} IS NOT NULL
    BEGIN UPDATE lab_results SET void_at = COALESCE(NEW.updated_at, OLD.creatinine_at), void_reason = 'Cleared on the patient''s record'
      WHERE patient_id = NEW.id AND umol IS NOT NULL AND void_at IS NULL; END;
  `);
}
