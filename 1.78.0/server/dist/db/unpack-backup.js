// (1.74) A restore by hand of a packed backup (.hpsbak, modules/admin/backup-pack.ts), for when the server does not
// start (docs/DEPLOY.md → Backups). With the server stopped:
//   runtime\node.exe server\dist\db\unpack-backup.js <backup.hpsbak> [server\data] [--recovery-key XXXX-…]
// It builds server\data\pharmacy.sqlite from the backup, keeping the database that was there as
// pharmacy.sqlite.previous (with its -wal and -shm files, which would otherwise be applied to the new one).
// The backup opens with the data folder's own key (db.key), or with the recovery key of the server that made it; a
// data folder without a key takes that recovery key as its own.
import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadOrCreateKey, parseRecoveryKey, saveKey } from "../platform/keys.js";
import { unpackBackup } from "../modules/admin/backup-pack.js";
export function restoreByHand(backup, dataDir, recoveryKey) {
    const keyFile = join(dataDir, "db.key");
    const own = existsSync(keyFile) || process.env.DB_KEY ? loadOrCreateKey(keyFile) : null;
    const from = recoveryKey ? parseRecoveryKey(recoveryKey) : own;
    if (!from)
        throw new Error("This data folder has no key (db.key): give the recovery key of the server that made the backup (--recovery-key)");
    const target = own ?? from;
    mkdirSync(dataDir, { recursive: true });
    const file = join(dataDir, "pharmacy.sqlite");
    const built = `${file}.restored`;
    const counts = unpackBackup(backup, from, built, target);
    let previous = null;
    if (existsSync(file)) {
        previous = `${file}.previous`;
        for (const x of ["", "-wal", "-shm"])
            rmSync(`${previous}${x}`, { force: true });
        renameSync(file, previous);
    }
    // its -wal holds its last writes: it goes with it (pharmacy.sqlite.previous-wal), never onto the restored database
    for (const x of ["-wal", "-shm"])
        if (existsSync(`${file}${x}`)) {
            if (previous)
                renameSync(`${file}${x}`, `${previous}${x}`);
            else
                rmSync(`${file}${x}`, { force: true });
        }
    renameSync(built, file);
    if (!own)
        saveKey(keyFile, target);
    return { file, counts, previous };
}
const isMain = process.argv[1] && /unpack-backup\.(m?js|ts)$/.test(process.argv[1]);
if (isMain) {
    const args = process.argv.slice(2);
    const k = args.indexOf("--recovery-key");
    const recovery = k >= 0 ? args.splice(k, 2)[1] ?? null : null;
    const [backup, data = "data"] = args;
    if (!backup) {
        console.error("Usage: node unpack-backup.js <backup.hpsbak> [<data folder>] [--recovery-key XXXX-XXXX-…]");
        process.exit(2);
    }
    try {
        const r = restoreByHand(resolve(backup), resolve(data), recovery);
        console.log(`Restored ${r.file} (patients ${r.counts.patients ?? 0}, dispenses ${r.counts.dispenses ?? 0})${r.previous ? `; the database that was there is kept as ${r.previous}` : ""}. Start the server.`);
    }
    catch (e) {
        console.error(`Not restored: ${e.message}`);
        process.exit(1);
    }
}
