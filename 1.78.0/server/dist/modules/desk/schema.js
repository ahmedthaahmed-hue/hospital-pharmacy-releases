export function deskMigration(db) {
    db.raw.exec(`
  -- a handover: the pharmacy as one pharmacist left it, and who took over. figures: JSON [{key, n, names}], what the
  -- system counted at that moment (names of medicines and fridges only, never of a patient)
  CREATE TABLE IF NOT EXISTS shift_handovers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    location_id INTEGER NOT NULL REFERENCES locations(id),
    at TEXT NOT NULL,
    from_user_id INTEGER REFERENCES users(id),
    figures TEXT NOT NULL DEFAULT '[]',
    received_at TEXT,
    received_by INTEGER REFERENCES users(id)
  );
  CREATE INDEX IF NOT EXISTS ix_shift_handovers ON shift_handovers(location_id, at);
  -- what the next pharmacist must know. A note is written during the shift, goes over with the next handover
  -- (handover_id: the first one that carried it), and carries over with every one after it until it is done
  CREATE TABLE IF NOT EXISTS shift_notes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    location_id INTEGER NOT NULL REFERENCES locations(id),
    handover_id INTEGER REFERENCES shift_handovers(id),
    text TEXT NOT NULL,
    urgent INTEGER NOT NULL DEFAULT 0,
    patient_id TEXT REFERENCES patients(id),
    item_id TEXT REFERENCES items(id),
    department_id INTEGER REFERENCES departments(id),
    created_by INTEGER REFERENCES users(id),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    done_at TEXT,
    done_by INTEGER REFERENCES users(id),
    done_note TEXT
  );
  CREATE INDEX IF NOT EXISTS ix_shift_notes ON shift_notes(location_id, done_at);
  CREATE INDEX IF NOT EXISTS ix_shift_notes_patient ON shift_notes(patient_id);

  -- a short job. due_at: when it is due now (moved on each time it is done); anchor: the day of the month it was first
  -- due (the 31st is the last day of a shorter month); ended_at: done (not repeating) or stopped
  CREATE TABLE IF NOT EXISTS tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    location_id INTEGER NOT NULL REFERENCES locations(id),
    title TEXT NOT NULL,
    note TEXT,
    user_id INTEGER REFERENCES users(id),
    repeat TEXT NOT NULL DEFAULT 'none' CHECK (repeat IN ('none', 'shift', 'day', 'week', 'month')),
    due_at TEXT NOT NULL,
    anchor INTEGER,
    created_by INTEGER REFERENCES users(id),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    ended_at TEXT,
    ended_by INTEGER REFERENCES users(id)
  );
  CREATE INDEX IF NOT EXISTS ix_tasks ON tasks(location_id, ended_at, due_at);
  -- each time one was done. missed: the times it was due after this one and before it was done
  CREATE TABLE IF NOT EXISTS task_done (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id INTEGER NOT NULL REFERENCES tasks(id),
    location_id INTEGER NOT NULL REFERENCES locations(id),
    due_at TEXT NOT NULL,
    done_at TEXT NOT NULL,
    done_by INTEGER REFERENCES users(id),
    note TEXT,
    missed INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS ix_task_done ON task_done(task_id, done_at);
  CREATE INDEX IF NOT EXISTS ix_task_done_loc ON task_done(location_id, done_at);

  -- the drug information log
  CREATE TABLE IF NOT EXISTS drug_questions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    location_id INTEGER NOT NULL REFERENCES locations(id),
    asked_at TEXT NOT NULL,
    asker_kind TEXT NOT NULL,
    asker_name TEXT,
    contact TEXT,
    department_id INTEGER REFERENCES departments(id),
    patient_id TEXT REFERENCES patients(id),
    question TEXT NOT NULL,
    category TEXT NOT NULL,
    urgency TEXT NOT NULL DEFAULT 'today' CHECK (urgency IN ('now', 'today', 'days')),
    answer TEXT,
    refs TEXT,
    minutes REAL,
    answered_by INTEGER REFERENCES users(id),
    answered_at TEXT,
    checked_by INTEGER REFERENCES users(id),
    checked_at TEXT,
    check_note TEXT,
    created_by INTEGER REFERENCES users(id),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS ix_drug_questions ON drug_questions(location_id, asked_at);
  CREATE INDEX IF NOT EXISTS ix_drug_questions_patient ON drug_questions(patient_id);
  CREATE TABLE IF NOT EXISTS drug_question_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    question_id INTEGER NOT NULL REFERENCES drug_questions(id) ON DELETE CASCADE,
    item_id TEXT REFERENCES items(id),
    name TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS ix_drug_question_items ON drug_question_items(question_id);

  -- the pharmacy's policies and procedures: a title with its versions. standard: the GAHAR medication standard the
  -- hospital says it answers (Records → GAHAR evidence shows it there), or none
  CREATE TABLE IF NOT EXISTS policies (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    category TEXT NOT NULL,
    standard TEXT,
    created_by INTEGER REFERENCES users(id),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    archived_at TEXT,
    archived_by INTEGER REFERENCES users(id)
  );
  -- a version is a draft, then published and never changed again; the newest published one is the one in force
  CREATE TABLE IF NOT EXISTS policy_versions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    policy_id INTEGER NOT NULL REFERENCES policies(id),
    version INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published')),
    effective_on TEXT,
    review_on TEXT,
    body TEXT,
    change_note TEXT,
    created_by INTEGER REFERENCES users(id),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    published_by INTEGER REFERENCES users(id),
    published_at TEXT,
    reviewed_on TEXT,
    reviewed_by INTEGER REFERENCES users(id),
    UNIQUE (policy_id, version)
  );
  CREATE UNIQUE INDEX IF NOT EXISTS ux_policy_draft ON policy_versions(policy_id) WHERE status = 'draft';
  -- the PDF of a version, when it has one (checked and served by modules/desk/policies.ts)
  CREATE TABLE IF NOT EXISTS policy_files (
    version_id INTEGER PRIMARY KEY REFERENCES policy_versions(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    size INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    data BLOB NOT NULL,
    created_by INTEGER REFERENCES users(id),
    created_at TEXT NOT NULL
  );
  -- "I have read and understood", once per person and version
  CREATE TABLE IF NOT EXISTS policy_reads (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    version_id INTEGER NOT NULL REFERENCES policy_versions(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id),
    at TEXT NOT NULL,
    UNIQUE (version_id, user_id)
  );
  -- training: one line per person. person: written when he has no account here
  CREATE TABLE IF NOT EXISTS training_records (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER REFERENCES users(id),
    person TEXT,
    topic TEXT NOT NULL,
    standard TEXT,
    held_on TEXT NOT NULL,
    trainer TEXT NOT NULL,
    result TEXT NOT NULL CHECK (result IN ('attended', 'passed', 'repeat')),
    note TEXT,
    created_by INTEGER REFERENCES users(id),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS ix_training_records ON training_records(held_on);
  `);
}
