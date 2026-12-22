/**
 * The checklist a hospital starts with (it edits its own in Records → Storage inspections → Checklist). Written from
 * GAHAR MMS.04 (storage, labels, multi-dose, power cut), MMS.05 (emergency medicines) and MMS.06-08 (high-alert,
 * concentrated electrolytes, look-alikes, expired). pharmacy / store / ward: the kinds of area each check is asked in.
 */
export const STARTER_CHECKLIST = [
    { text: "The room temperature is within the range on the medicines' labels, and is written down every day", ar: "درجة حرارة المكان في الحدود المكتوبة على عبوات الأدوية، وتُسجَّل كل يوم", pharmacy: 1, store: 1, ward: 1 },
    { text: "The fridge holds medicines only, is within 2–8 °C, and its temperature log is complete", ar: "الثلاجة للأدوية فقط، ودرجتها بين 2 و8 °م، وسجل درجات حرارتها مكتمل", pharmacy: 1, store: 1, ward: 1 },
    { text: "Medicines are kept away from sunlight and damp; light-sensitive ones stay in their packs", ar: "الأدوية بعيدة عن الشمس والرطوبة، والحساس منها للضوء محفوظ في عبوته", pharmacy: 1, store: 1, ward: 1 },
    { text: "The place is locked, and only authorised staff can reach the medicines", ar: "المكان مغلق، ولا يصل إلى الأدوية إلا العاملون المصرح لهم", pharmacy: 1, store: 1, ward: 1 },
    { text: "The place is clean and tidy, and nothing is stored on the floor", ar: "المكان نظيف ومرتب، ولا يوجد شيء مخزن على الأرض", pharmacy: 1, store: 1, ward: 1 },
    { text: "Every medicine and container is labelled with its name, strength, expiry date and batch number", ar: "كل دواء وكل عبوة عليها الاسم والتركيز وتاريخ الصلاحية ورقم التشغيلة", pharmacy: 1, store: 1, ward: 1 },
    { text: "No expired or damaged medicine is on the shelves; those found are kept apart and marked", ar: "لا يوجد على الأرفف دواء منتهي الصلاحية أو تالف، وما وُجد منها معزول وعليه علامة", pharmacy: 1, store: 1, ward: 1 },
    { text: "What expires first is placed at the front", ar: "الأقرب انتهاءً موضوع في الأمام", pharmacy: 1, store: 1, ward: 0 },
    { text: "High-alert medicines are kept apart and carry their warning label", ar: "الأدوية عالية الخطورة منفصلة وعليها ملصق التحذير", pharmacy: 1, store: 1, ward: 1 },
    { text: "Look-alike and sound-alike medicines are kept apart from each other and marked", ar: "الأدوية المتشابهة في الشكل أو النطق متباعدة عن بعضها وعليها علامة", pharmacy: 1, store: 1, ward: 1 },
    { text: "No concentrated electrolytes (such as potassium chloride ampoules) are kept in the ward", ar: "لا توجد محاليل إلكتروليتات مركزة (مثل أمبولات كلوريد البوتاسيوم) في القسم", pharmacy: 0, store: 0, ward: 1 },
    { text: "Opened multi-dose vials and bottles carry the date opened and the date to discard, and none is past it", ar: "العبوات متعددة الجرعات المفتوحة عليها تاريخ الفتح وتاريخ التخلص منها، ولم يتجاوزه أي منها", pharmacy: 1, store: 0, ward: 1 },
    { text: "Controlled medicines are locked away, and their count matches the register", ar: "الأدوية الخاضعة للرقابة في مكان مغلق، وعددها مطابق للسجل", pharmacy: 1, store: 1, ward: 1 },
    { text: "Emergency medicines are complete, in date, sealed, and laid out as in every other cart", ar: "أدوية الطوارئ كاملة وسارية الصلاحية ومختومة ومرتبة بنفس ترتيب باقي العربات", pharmacy: 0, store: 0, ward: 1 },
    { text: "Staff know what to do with the medicines when the power is cut", ar: "العاملون يعرفون ما يُفعل بالأدوية عند انقطاع الكهرباء", pharmacy: 1, store: 1, ward: 1 },
];
export function qualityMigration(db) {
    db.raw.exec(`
  -- a suspected adverse drug reaction, with the fields of the Egyptian Drug Authority's yellow card
  CREATE TABLE IF NOT EXISTS adr_reports (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    location_id INTEGER NOT NULL REFERENCES locations(id),
    status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'sent', 'closed')),
    patient_id TEXT REFERENCES patients(id),   -- the patient here, when known (never printed: the form asks for initials)
    initials TEXT,
    sex TEXT CHECK (sex IN ('M', 'F')),
    weight_kg REAL,
    age TEXT,                           -- age or age group, as on the form ("63 years")
    description TEXT NOT NULL,          -- the reaction
    started_on TEXT,                    -- the reaction's first day
    stopped_on TEXT,
    dechallenge TEXT,                   -- stopped after stopping the medicine: yes | no | unknown
    rechallenge TEXT,                   -- came back after retaking it: yes | no | unknown | not_retaken
    outcome TEXT,                       -- recovered | not_recovered | recovering | sequelae | fatal
    serious TEXT,                       -- yes | no | unknown
    serious_reasons TEXT,               -- JSON: death, life_threatening, hospitalization, prolonged, anomaly, disability, intervention, other
    serious_other TEXT,
    reporter_kind TEXT,                 -- patient | physician | pharmacist | nurse | other
    reporter_other TEXT,
    reporter_name TEXT,
    reporter_specialty TEXT,
    reporter_address TEXT,
    reporter_email TEXT,
    reporter_phone TEXT,
    reported_on TEXT NOT NULL,          -- date of reporting
    comments TEXT,                      -- medical history, chronic diseases, allergies
    action_taken TEXT,                  -- what was done for the patient (GAHAR MMS.16)
    prescriber TEXT,
    prescriber_told_at TEXT,            -- when the prescriber was told
    prescriber_told_by INTEGER REFERENCES users(id),
    naranjo TEXT,                       -- JSON: the ten answers (yes | no | unknown)
    naranjo_score INTEGER,
    sent_on TEXT,                       -- sent to the EDA by a person, outside the app
    sent_how TEXT,                      -- online | email | hand | phone
    sent_reference TEXT,
    sent_by INTEGER REFERENCES users(id),
    closed_at TEXT,
    closed_by INTEGER REFERENCES users(id),
    closed_note TEXT,
    created_by INTEGER REFERENCES users(id),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS ix_adr_reports ON adr_reports(location_id, reported_on);
  CREATE INDEX IF NOT EXISTS ix_adr_reports_patient ON adr_reports(patient_id);
  CREATE TABLE IF NOT EXISTS adr_medicines (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    report_id INTEGER NOT NULL REFERENCES adr_reports(id) ON DELETE CASCADE,
    suspected INTEGER NOT NULL,         -- 1 suspected; 0 taken at the same time
    item_id TEXT REFERENCES items(id),
    name TEXT NOT NULL,                 -- trade and generic name, as printed
    strength TEXT,
    used_for TEXT,
    dose TEXT,
    route TEXT,
    started_on TEXT,
    stopped_on TEXT,
    batch_no TEXT
  );
  CREATE INDEX IF NOT EXISTS ix_adr_medicines ON adr_medicines(report_id);

  -- a medication error, a near miss or a medication therapy problem
  CREATE TABLE IF NOT EXISTS med_errors (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ref TEXT NOT NULL UNIQUE,           -- the form's own random number: the same form sent twice is one report
    location_id INTEGER NOT NULL REFERENCES locations(id),
    status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'analysed', 'closed')),
    anonymous INTEGER NOT NULL DEFAULT 0,      -- 1: nothing about the reporter is kept, here or in the audit log
    reporter_id INTEGER REFERENCES users(id),  -- NULL when anonymous
    reported_at TEXT NOT NULL,          -- the day only when anonymous
    occurred_on TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('error', 'therapy_problem')),   -- a near miss is an error that did not reach the patient
    reached TEXT NOT NULL CHECK (reached IN ('yes', 'no', 'unknown')), -- reached the patient
    stage TEXT NOT NULL,
    type TEXT NOT NULL,
    category TEXT CHECK (category BETWEEN 'A' AND 'I'),                -- NCC MERP Index
    department_id INTEGER REFERENCES departments(id),
    patient_id TEXT REFERENCES patients(id),
    description TEXT NOT NULL,
    action_taken TEXT,                  -- done at once
    factors TEXT,                       -- JSON: contributing factors
    analysis TEXT,                      -- why it happened
    prevention TEXT,                    -- what will keep it from happening again
    informed TEXT,                      -- JSON: who was told, and the day (GAHAR MMS.17 a-e)
    analysed_by INTEGER REFERENCES users(id),
    analysed_at TEXT,
    closed_by INTEGER REFERENCES users(id),
    closed_at TEXT,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS ix_med_errors ON med_errors(location_id, occurred_on);
  CREATE INDEX IF NOT EXISTS ix_med_errors_patient ON med_errors(patient_id);
  CREATE TABLE IF NOT EXISTS med_error_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    error_id INTEGER NOT NULL REFERENCES med_errors(id) ON DELETE CASCADE,
    item_id TEXT REFERENCES items(id),
    name TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS ix_med_error_items ON med_error_items(error_id);

  -- the places medicines are stored, inspected every month
  CREATE TABLE IF NOT EXISTS inspection_areas (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    location_id INTEGER NOT NULL REFERENCES locations(id),
    name TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('pharmacy', 'store', 'ward')),
    department_id INTEGER REFERENCES departments(id),   -- the department of ward stock
    every_days INTEGER NOT NULL DEFAULT 30,
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL
  );
  -- the checklist, the same for every pharmacy; the hospital edits it
  CREATE TABLE IF NOT EXISTS inspection_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    text TEXT NOT NULL,                 -- the check in English
    text_ar TEXT,                       -- and in Arabic
    for_pharmacy INTEGER NOT NULL DEFAULT 1,
    for_store INTEGER NOT NULL DEFAULT 1,
    for_ward INTEGER NOT NULL DEFAULT 1,
    sort INTEGER NOT NULL DEFAULT 0,
    active INTEGER NOT NULL DEFAULT 1
  );
  CREATE TABLE IF NOT EXISTS inspections (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    area_id INTEGER NOT NULL REFERENCES inspection_areas(id),
    location_id INTEGER NOT NULL REFERENCES locations(id),
    at TEXT NOT NULL,
    user_id INTEGER REFERENCES users(id),
    present TEXT,                       -- who of the area was there (the nurse in charge)
    note TEXT
  );
  CREATE INDEX IF NOT EXISTS ix_inspections ON inspections(area_id, at);
  CREATE INDEX IF NOT EXISTS ix_inspections_at ON inspections(location_id, at);
  CREATE TABLE IF NOT EXISTS inspection_results (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    inspection_id INTEGER NOT NULL REFERENCES inspections(id) ON DELETE CASCADE,
    item_id INTEGER REFERENCES inspection_items(id),
    text TEXT NOT NULL,                 -- the check as it read that day
    text_ar TEXT,
    result TEXT NOT NULL CHECK (result IN ('yes', 'no', 'na')),
    note TEXT,
    action TEXT,                        -- a "no": what has to be done
    due_on TEXT,                        -- by when
    closed_at TEXT,                     -- done
    closed_by INTEGER REFERENCES users(id),
    closed_note TEXT
  );
  CREATE INDEX IF NOT EXISTS ix_inspection_results ON inspection_results(inspection_id);
  CREATE INDEX IF NOT EXISTS ix_inspection_results_open ON inspection_results(due_on) WHERE result = 'no' AND closed_at IS NULL;`);
    if (!db.get("SELECT 1 FROM inspection_items"))
        STARTER_CHECKLIST.forEach((c, i) => db.run("INSERT INTO inspection_items(text, text_ar, for_pharmacy, for_store, for_ward, sort) VALUES (?,?,?,?,?,?)", [c.text, c.ar, c.pharmacy, c.store, c.ward, i + 1]));
}
