/** Migration 0037-table-editor. `record` is the row's key as text ("12", "A00012", or "A00012~2" for two columns). */
export function tablesMigration(db) {
    db.raw.exec(`
    CREATE TABLE IF NOT EXISTS table_edits (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      at TEXT NOT NULL,
      user_id INTEGER REFERENCES users(id),
      remote INTEGER NOT NULL DEFAULT 0,        -- 1: from far away, through the owner's Control app
      tbl TEXT NOT NULL,
      record TEXT NOT NULL,
      name TEXT NOT NULL,                       -- what the row was called then
      action TEXT NOT NULL,                     -- update | insert | delete | merge | renumber
      changes TEXT NOT NULL,                    -- JSON: [{ col, label, b, a, bl, al }] (raw values, and what a link showed)
      undo TEXT,                                -- JSON: what undoing needs besides (the deleted rows, the rows moved)
      reason TEXT,
      batch TEXT,                               -- changes made in one go share it
      undo_of INTEGER,                          -- this change undid that one
      undone_at TEXT,
      undone_by INTEGER REFERENCES users(id)
    );
    CREATE INDEX IF NOT EXISTS ix_table_edits_record ON table_edits(tbl, record);
    CREATE INDEX IF NOT EXISTS ix_table_edits_batch ON table_edits(batch) WHERE batch IS NOT NULL;
    CREATE TABLE IF NOT EXISTS table_views (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      tbl TEXT NOT NULL,
      user_id INTEGER NOT NULL REFERENCES users(id),
      shared INTEGER NOT NULL DEFAULT 0,
      state TEXT NOT NULL,                      -- JSON: the screen's filters, sorting and columns
      created_at TEXT NOT NULL
    );`);
}
