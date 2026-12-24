export function careMigration(db) {
    db.raw.exec(`
    CREATE TABLE IF NOT EXISTS care_days (
      day TEXT PRIMARY KEY,                     -- YYYY-MM-DD, the server's own clock
      at TEXT NOT NULL,                         -- when the line was last written
      verdict TEXT,                             -- System health's: ok | warn | danger
      db_bytes INTEGER,
      free_bytes INTEGER,                       -- free space on the data disk
      dispenses INTEGER,                        -- dispensed lines of the day (returns not counted)
      backup_ok INTEGER,                        -- 1: a backup of that day opened and checked out; 0: none, or it failed
      failed_signins INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS error_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ref TEXT NOT NULL,                        -- the reference the screen showed
      at TEXT NOT NULL,
      method TEXT NOT NULL,
      route TEXT NOT NULL,                      -- the route's pattern ("/api/items/:id"), never the address
      version TEXT NOT NULL,
      kind TEXT NOT NULL,                       -- the error's class, or its code
      message TEXT,                             -- only of the kinds known to name no data (errors.ts safeMessage)
      stack TEXT NOT NULL,                      -- where in the program: file and line, without the message
      sig TEXT NOT NULL                         -- the same fault has the same one
    );
    CREATE INDEX IF NOT EXISTS ix_error_log_sig ON error_log(sig);`);
}
