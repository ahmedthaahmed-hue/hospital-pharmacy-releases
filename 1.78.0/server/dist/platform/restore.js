// Putting a backup in this main server's database (moved out of hub.ts in 1.78, unchanged): used by Admin → Network →
// Restore database, and by the first run of a new main server that replaces one that was lost (local-routes.ts).
import { closeSync, createWriteStream, openSync, readSync, renameSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import Database from "better-sqlite3-multiple-ciphers";
import { db, Db, encryptInPlace, replaceDb } from "../db/index.js";
import { HttpError } from "../lib/http.js";
import { nowIso } from "../lib/time.js";
import { isPacked } from "../modules/admin/backup-pack.js";
import { unpackBackupAsync } from "../modules/admin/backup-check.js";
import { newGeneration } from "./generation.js";
import { keyPragma, parseRecoveryKey } from "./keys.js";
import { checkOldServersLicence, followTerm } from "./licence.js";
import { dataPath } from "./paths.js";
import { refuseDemoOver } from "./real-use.js";
import { reinstateServerIdentity } from "./server-move.js";
/** The largest database a restore takes (1.74; it was 1 GB, held in memory). */
export const RESTORE_MAX = 64 * 1024 ** 3;
/** Replaces this main server's database with an uploaded backup; `keyHeader`: the recovery key of the server it is from. */
export async function restoreDatabase(upload, keyHeader, by) {
    if (!upload || typeof upload.pipe !== "function")
        throw new HttpError(400, "Upload a database file");
    const tmp = dataPath(`restore-${randomUUID()}.tmp`);
    let size = 0;
    try {
        await pipeline(upload, new Transform({
            transform(chunk, _enc, cb) { size += chunk.length; cb(size > RESTORE_MAX ? new HttpError(413, "This file is too large for a database") : null, chunk); },
        }), createWriteStream(tmp));
    }
    catch (e) {
        rmSync(tmp, { force: true });
        throw e instanceof HttpError ? e : new HttpError(400, "The upload did not arrive whole: try again");
    }
    if (size < 512) {
        rmSync(tmp, { force: true });
        throw new HttpError(400, "Upload a database file");
    }
    const head = Buffer.alloc(16);
    {
        const fd = openSync(tmp, "r");
        try {
            readSync(fd, head, 0, 16, 0);
        }
        finally {
            closeSync(fd);
        }
    }
    try {
        const live = db();
        const plain = head.toString("latin1") === "SQLite format 3\0";
        if (isPacked(head)) {
            // (1.74) a packed backup (compressed, admin/backup-pack.ts): built into a database with our key, in a worker
            let from = live.key;
            if (typeof keyHeader === "string" && keyHeader.trim()) {
                try {
                    from = parseRecoveryKey(keyHeader);
                }
                catch (e) {
                    throw new HttpError(400, e.message);
                }
            }
            const built = `${tmp}.db`;
            try {
                await unpackBackupAsync(tmp, from, built, live.key);
            }
            catch (e) {
                const msg = e.message;
                throw new HttpError(400, !/key/.test(msg) ? msg : from === live.key ? "This backup was made by another server: give its recovery key" : "That recovery key does not open this file");
            }
            finally {
                rmSync(tmp, { force: true });
            }
            renameSync(built, tmp);
        }
        else if (!plain && typeof keyHeader === "string" && keyHeader.trim()) {
            // A backup from another server: open with its key and re-key to ours.
            let other;
            try {
                other = parseRecoveryKey(keyHeader);
            }
            catch (e) {
                throw new HttpError(400, e.message);
            }
            const c = new Database(tmp);
            c.pragma(`key = ${keyPragma(other)}`);
            try {
                c.prepare("SELECT count(*) FROM sqlite_master").get();
            }
            catch {
                c.close();
                throw new HttpError(400, "That recovery key does not open this file");
            }
            if (live.key)
                c.pragma(`rekey = ${keyPragma(live.key)}`);
            c.close();
        }
        else if (plain && live.key)
            encryptInPlace(tmp, live.key);
        // Must look like this system's database.
        const probe = new Db(tmp, live.key);
        try {
            try {
                probe.get("SELECT count(*) FROM users");
                probe.get("SELECT count(*) FROM patients");
            }
            catch {
                throw new HttpError(400, "This file is not a Hospital Pharmacy database (or needs its recovery key)");
            }
            refuseDemoOver(probe); // (1.75) never the made-up patients over real ones
        }
        finally {
            probe.close();
        }
        replaceDb(tmp);
        // Everyone signs in again (as the admin was told): the restored file brings back the sign-ins it had when it was
        // made, including ones signed out since.
        db().run("DELETE FROM sessions");
        // (The admin's user id may not exist in a database restored from another server.)
        // (1.71) a backup of a main server that was destroyed carries its certificate and id: this PC takes them, so its
        // pharmacy PCs find it by themselves at this address (platform/server-move.ts)
        const identity = reinstateServerIdentity();
        // (1.78) another server's database: its licence's end holds here too, as after a move (licence.ts)
        followTerm();
        void checkOldServersLicence().catch(() => { });
        // (1.74) the work applied since the backup was made is not in it: a new generation makes the pharmacy PCs send
        // again the work they kept (7 days), which the op ids keep from being applied twice
        newGeneration(db(), `restored from a backup (${by.from})`);
        db().run("INSERT INTO audit_log(at, user_id, action, entity, details) VALUES (?, (SELECT id FROM users WHERE id = ?), ?, ?, ?)", [nowIso(), by.userId, "network.restore", "database", JSON.stringify({ size, identity })]);
        return { size, identity };
    }
    finally {
        rmSync(tmp, { force: true });
    }
}
