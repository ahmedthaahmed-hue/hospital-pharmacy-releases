// (1.74) The main server's database generation (docs/NETWORK.md → After a restore). Pharmacy PCs keep the work they
// sent and the main server applied for 7 days (pharmacy-agent.ts sent_ops), each with the generation it was applied
// under. A restore takes the database back to an earlier point: the work applied since is gone from it, and the PCs'
// next copy would wipe it from their own. So a restore starts a new generation; a PC that sees another generation
// than the one its kept work was applied under sends that work again. The op ids make that safe: work the restored
// database already holds (it was applied before the backup was made) answers its first answer and is not done twice.
//
// A restore from Admin → Network → Restore starts a new generation itself. A database file put back by hand (DEPLOY.md)
// is found at the next start: the database's history is behind the high-water mark this server last wrote beside it
// (generation.json in the data folder: the sum of its AUTOINCREMENT sequences, which only a restore takes back, and
// the time of the newest work applied from a PC). The mark is written at start, after each PC's work is applied, and
// every few minutes. A false alarm (a table dropped by a migration) only makes the PCs send kept work again, which
// changes nothing.
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { db } from "../db/index.js";
import { dataPath } from "./paths.js";
import { nowIso } from "../lib/time.js";
const KEY = "db_generation";
const markFile = () => dataPath("generation.json");
/** The generation of this database (made on first use). */
export function generation(d = db()) {
    const g = d.get("SELECT value FROM schema_meta WHERE key = ?", [KEY])?.value;
    return g ?? newGeneration(d, null);
}
/** Starts a new generation (a restore): pharmacy PCs then send their kept work again. */
export function newGeneration(d, why) {
    const g = randomUUID();
    d.untracked(() => d.run("INSERT OR REPLACE INTO schema_meta(key, value) VALUES (?, ?)", [KEY, g]));
    if (why)
        d.run("INSERT INTO audit_log(at, action, entity, details) VALUES (?,?,?,?)", [nowIso(), "network.generation", "database", JSON.stringify({ generation: g, why })]);
    writeMark(d);
    return g;
}
/** How far this database's history has gone. */
function highWater(d) {
    const seq = d.get("SELECT SUM(seq) s FROM sqlite_sequence")?.s ?? 0;
    const applied = d.get("SELECT MAX(applied_at) a FROM applied_ops")?.a ?? null;
    return { seq, applied };
}
/** Writes the high-water mark beside the database (replaced whole, so a stop never leaves half a file). */
export function writeMark(d = db()) {
    try {
        const g = d.get("SELECT value FROM schema_meta WHERE key = ?", [KEY])?.value;
        if (!g)
            return;
        const m = { generation: g, ...highWater(d) };
        const tmp = `${markFile()}.tmp`;
        writeFileSync(tmp, JSON.stringify(m));
        renameSync(tmp, markFile());
    }
    catch (e) {
        console.warn("[generation] the high-water mark could not be written:", e?.message ?? e);
    }
}
function readMark() {
    try {
        return existsSync(markFile()) ? JSON.parse(readFileSync(markFile(), "utf8")) : null;
    }
    catch {
        return null;
    }
}
/**
 * At the main server's start: a database put back by hand is behind the mark, or is of another generation than the
 * mark's (a backup of an earlier generation): a new generation starts. Returns whether it did.
 */
export function checkRestoredByHand(d = db()) {
    const mark = readMark();
    const cur = generation(d);
    let restored = false;
    if (mark && typeof mark.generation === "string") {
        const hw = highWater(d);
        const behind = hw.seq < (Number(mark.seq) || 0) || (mark.applied != null && (hw.applied == null || hw.applied < mark.applied));
        if (behind || mark.generation !== cur) {
            newGeneration(d, behind ? "the database is behind its last known state (put back from a backup)" : "a database of another generation was put in place");
            restored = true;
        }
    }
    writeMark(d);
    return restored;
}
let timer = null;
/** The mark every few minutes (and at start), on the main server. */
export function startGenerationMark() {
    checkRestoredByHand();
    if (timer)
        return;
    timer = setInterval(() => writeMark(), 5 * 60_000);
    timer.unref();
}
export function stopGenerationMark() { if (timer)
    clearInterval(timer); timer = null; }
