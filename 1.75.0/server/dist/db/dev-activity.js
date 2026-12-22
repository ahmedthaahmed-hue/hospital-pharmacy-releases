// Development only: realistic work for the analytics dashboards and the manager's reports on the demo database
// (demo.ts → addDemoActivity; a main server set up with "Demo data" gets the same automatically).
//   npx tsx src/db/dev-activity.ts [--db data/pharmacy.sqlite] [--days 120] [--seed 42]
// For every active pharmacy that has departments, over the last N days, for the synthetic patients (IDs 9000…) of its
// departments and the items that have batches there: dispensing and returns through core/fefo.ts (shift peaks around
// 06:00 / 12:00 / 18:00, a weekend dip, a long-tail item popularity, ~3–6 % returns, walk-in tickets), a delivery each
// Sunday of what runs low (a few late, so items run out), and write-offs with their reasons (expired, broken, a recall,
// the month-end counts). Every change goes through the stock ledger (stock_movements), so stock value, waste and
// stock-outs have a history (release 1.74). Then, once, the records (addDemoRecords: controlled medicines and their
// register, fridge readings, carts, interventions), and the manager's reports are turned on. Re-running takes the
// previous run away first (idempotent). Refuses to run against a file whose name contains REAL_DATA.
import { basename, resolve } from "node:path";
import { openDb } from "./index.js";
import { addDemoActivity, addDemoRecords } from "./demo.js";
const arg = (name) => {
    const i = process.argv.indexOf(`--${name}`);
    return i > 0 ? process.argv[i + 1] : undefined;
};
const file = arg("db") ?? process.env.DB_FILE ?? "data/pharmacy.sqlite";
const days = Math.max(1, Math.min(730, Number(arg("days") ?? 120) || 120));
const seed = Number(arg("seed") ?? 42) || 42;
if (/REAL_DATA/i.test(basename(file)) || /REAL_DATA/i.test(resolve(file))) {
    console.error(`refusing to write demo activity into ${file}: the name says it holds real data`);
    process.exit(1);
}
const db = openDb(file);
const res = addDemoActivity(db, { days, seed });
console.log(`dev activity (${days} days, seed ${seed}) → ${file}`);
console.log(`  removed previous demo rows: ${res.removed} dispenses, ${res.removedTickets} walk-in tickets`);
for (const r of res.summary)
    console.log(`  ${r.location}: ${r.skipped ? `skipped (${r.skipped})` : `${r.lines} lines, ${r.returns} returns, ${r.tickets} walk-in tickets, ${r.deliveries} delivery lines, ${r.writeOffs} write-offs`}`);
const rec = addDemoRecords(db);
if (rec.readings)
    console.log(`  records: ${rec.controlled} controlled items, ${rec.readings} fridge readings, ${rec.interventions} interventions`);
db.run("INSERT INTO settings(key,value) VALUES ('feature.management_reports','1') ON CONFLICT(key) DO UPDATE SET value = excluded.value");
db.close();
