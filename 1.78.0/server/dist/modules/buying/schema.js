export function buyingMigration(db) {
    db.raw.exec(`
  -- a supplier's invoice as written on the paper. It never changes stock: receiving does (stock/service.ts receive)
  CREATE TABLE IF NOT EXISTS supplier_invoices (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
    location_id INTEGER NOT NULL REFERENCES locations(id),
    po_id INTEGER REFERENCES purchase_orders(id),   -- the order it is for, when there was one
    number TEXT NOT NULL,               -- the invoice's own number
    dated TEXT NOT NULL,                -- the date on the invoice
    due_on TEXT,                        -- to be paid by (empty: no date agreed)
    subtotal REAL NOT NULL,             -- the lines after their own discounts (EGP)
    discount REAL NOT NULL DEFAULT 0,   -- off the whole invoice (EGP)
    tax REAL NOT NULL DEFAULT 0,        -- worked out from the lines (EGP)
    stated_total REAL,                  -- the total written on the paper, when it was typed
    total REAL NOT NULL,                -- what is owed: the paper's total, else the lines' (EGP)
    note TEXT,
    user_id INTEGER REFERENCES users(id),
    at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    voided_at TEXT,                     -- taken out (entered by mistake): counts nowhere, kept to be seen
    voided_by INTEGER REFERENCES users(id),
    void_reason TEXT
  );
  CREATE INDEX IF NOT EXISTS ix_supplier_invoices ON supplier_invoices(supplier_id, dated);
  CREATE TABLE IF NOT EXISTS supplier_invoice_lines (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    invoice_id INTEGER NOT NULL REFERENCES supplier_invoices(id) ON DELETE CASCADE,
    item_id TEXT NOT NULL REFERENCES items(id),
    qty REAL NOT NULL,                  -- charged for, in the item's unit
    bonus_qty REAL NOT NULL DEFAULT 0,  -- given free with it
    unit_price REAL NOT NULL,           -- before discounts and tax (EGP)
    discount_pct REAL NOT NULL DEFAULT 0,
    tax_pct REAL NOT NULL DEFAULT 0,
    total REAL NOT NULL,                -- quantity x price less the line's discount (EGP)
    unit_cost REAL                      -- what one unit cost, free ones and tax counted (EGP)
  );
  CREATE INDEX IF NOT EXISTS ix_supplier_invoice_lines ON supplier_invoice_lines(invoice_id);
  CREATE INDEX IF NOT EXISTS ix_supplier_invoice_lines_item ON supplier_invoice_lines(item_id);
  -- the deliveries an invoice charges for: each receipt (a stock movement) is on one invoice only
  CREATE TABLE IF NOT EXISTS supplier_invoice_receipts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    invoice_id INTEGER NOT NULL REFERENCES supplier_invoices(id) ON DELETE CASCADE,
    movement_id INTEGER NOT NULL UNIQUE REFERENCES stock_movements(id)
  );
  CREATE INDEX IF NOT EXISTS ix_supplier_invoice_receipts ON supplier_invoice_receipts(invoice_id);
  -- what takes away from what is owed: money paid, or a supplier's credit note (goods sent back)
  CREATE TABLE IF NOT EXISTS supplier_payments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
    location_id INTEGER NOT NULL REFERENCES locations(id),
    kind TEXT NOT NULL CHECK (kind IN ('payment', 'credit')),
    amount REAL NOT NULL,               -- EGP
    paid_on TEXT NOT NULL,
    method TEXT,                        -- cash | cheque | transfer | other
    reference TEXT,                     -- the receipt, cheque or credit note number
    invoice_id INTEGER REFERENCES supplier_invoices(id),   -- for this invoice first; empty: the oldest unpaid first
    note TEXT,
    user_id INTEGER REFERENCES users(id),
    at TEXT NOT NULL,
    voided_at TEXT,
    voided_by INTEGER REFERENCES users(id),
    void_reason TEXT
  );
  CREATE INDEX IF NOT EXISTS ix_supplier_payments ON supplier_payments(supplier_id, paid_on);

  -- the yearly need: each saved version, with the choices its numbers were made from
  CREATE TABLE IF NOT EXISTS need_plans (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    year INTEGER NOT NULL,              -- the year to buy for
    version INTEGER NOT NULL,           -- 1, 2, 3... of the same year and pharmacy
    location_id INTEGER REFERENCES locations(id),   -- empty: every pharmacy together
    date_from TEXT NOT NULL,            -- the past period the use is taken from
    date_to TEXT NOT NULL,
    days INTEGER NOT NULL,              -- the days counted in it (from the first dispense on record)
    growth_pct REAL NOT NULL,
    safety_months REAL NOT NULL,
    status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved')),
    note TEXT,
    user_id INTEGER REFERENCES users(id),
    at TEXT NOT NULL,                   -- made: stock on hand and on order are as they were then
    updated_at TEXT NOT NULL,
    approved_on TEXT,
    approved_by TEXT,                   -- as they signed
    approved_user_id INTEGER REFERENCES users(id),
    approved_at TEXT
  );
  CREATE TABLE IF NOT EXISTS need_plan_lines (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    plan_id INTEGER NOT NULL REFERENCES need_plans(id) ON DELETE CASCADE,
    item_id TEXT NOT NULL REFERENCES items(id),
    used REAL NOT NULL,                 -- dispensed less returned in the period
    days_out REAL NOT NULL DEFAULT 0,   -- days with no stock in the period
    used_corrected REAL,                -- the use had it never run out (empty: no more than what was recorded, or out too long to tell)
    out_too_long INTEGER NOT NULL DEFAULT 0,    -- out for more than half the period: too few days left to work out a corrected use
    use_corrected INTEGER NOT NULL DEFAULT 0,   -- the user chose the corrected use
    stock REAL NOT NULL,                -- usable stock when the version was made
    on_order REAL NOT NULL,
    price REAL,                         -- EGP a unit
    abc TEXT CHECK (abc IN ('A', 'B', 'C')),
    ven TEXT,
    qty REAL,                           -- the quantity the user wrote instead of the worked-out need
    new_price REAL,                     -- the price the user wrote instead
    why TEXT,                           -- why it was changed
    user_id INTEGER REFERENCES users(id),
    changed_at TEXT,
    UNIQUE (plan_id, item_id)
  );

  -- a medicine asked for that is not on the formulary (for a patient or in general), or a change of the formulary asked for
  CREATE TABLE IF NOT EXISTS item_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    location_id INTEGER NOT NULL REFERENCES locations(id),
    kind TEXT NOT NULL CHECK (kind IN ('buy', 'add', 'remove')),   -- buy: outside the formulary; add / remove: change the formulary
    medicine TEXT NOT NULL,             -- as asked for: name, strength, form
    item_id TEXT REFERENCES items(id),  -- the catalogue item, when there is one
    quantity TEXT,                      -- how much is needed, as written
    reason TEXT NOT NULL,
    alternatives TEXT,                  -- what was tried first and why it does not do
    doctor TEXT NOT NULL,               -- who asks for it
    department_id INTEGER REFERENCES departments(id),
    patient_id TEXT REFERENCES patients(id),
    urgency TEXT NOT NULL DEFAULT 'routine' CHECK (urgency IN ('routine', 'urgent', 'emergency')),
    status TEXT NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'approved', 'refused')),
    decided_by TEXT,                    -- who decided, as they signed (the committee, its head)
    decided_on TEXT,
    decision_note TEXT,
    valid_until TEXT,                   -- the approval holds until this day
    decided_user_id INTEGER REFERENCES users(id),
    bought_on TEXT,                     -- empty: not bought
    bought_note TEXT,                   -- from whom, how much
    user_id INTEGER REFERENCES users(id),
    at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS ix_item_requests ON item_requests(location_id, at);
  CREATE INDEX IF NOT EXISTS ix_item_requests_patient ON item_requests(patient_id);`);
}
