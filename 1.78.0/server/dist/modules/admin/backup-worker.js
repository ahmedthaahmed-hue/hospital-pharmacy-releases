// The worker that writes a backup and checks it (backup-file.ts), so the main server's own thread keeps answering
// meanwhile (1.74).
import { parentPort, workerData } from "node:worker_threads";
import { checkBackupFile, writeBackupFile } from "./backup-file.js";
import { unpackBackup } from "./backup-pack.js";
import { openEncrypted } from "../../db/index.js";
const job = workerData;
/** (1.74) the night's VACUUM (retention.ts), on its own connection: the server keeps reading meanwhile */
function vacuum(file, key) {
    const c = openEncrypted(file, key);
    try {
        c.pragma("busy_timeout = 60000");
        c.exec("VACUUM");
        c.pragma("wal_checkpoint(TRUNCATE)");
        return true;
    }
    finally {
        c.close();
    }
}
try {
    const value = job.op === "write" ? writeBackupFile(job.liveFile, job.liveKey, job.target)
        : job.op === "vacuum" ? vacuum(job.file, job.key)
            : job.op === "unpack" ? unpackBackup(job.file, job.key, job.target, job.targetKey) : checkBackupFile(job.file, job.key, job.full);
    parentPort.postMessage({ ok: true, value });
}
catch (e) {
    parentPort.postMessage({ ok: false, error: e?.message ?? String(e) });
}
