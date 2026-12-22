// Making and checking the standby server's copy of the database (in a worker: standby-worker.ts).
import { createHash } from "node:crypto";
import { createReadStream, rmSync, statSync } from "node:fs";
import { openEncrypted } from "../db/index.js";
import { checkBackupFile } from "../modules/admin/backup-file.js";
async function sha256(file) {
    const h = createHash("sha256");
    for await (const c of createReadStream(file))
        h.update(c);
    return h.digest("hex");
}
/** The whole live database into `file`, with its own key; its checksum and the last line of its audit log. */
export async function makeCopyFile(from, key, file) {
    rmSync(file, { force: true });
    const live = openEncrypted(from, key);
    try {
        live.prepare("VACUUM INTO ?").run(file);
    }
    finally {
        live.close();
    }
    const c = openEncrypted(file, key);
    let lastAudit = 0;
    try {
        lastAudit = c.prepare("SELECT MAX(id) AS id FROM audit_log").get().id ?? 0;
    }
    finally {
        c.close();
    }
    return { sha256: await sha256(file), size: statSync(file).size, lastAudit };
}
/** Whether the file is the one that was made, opens with its key and is not damaged (as a backup is checked). */
export async function checkCopyFile(file, key, want) {
    if ((await sha256(file)) !== want)
        throw new Error("The copy did not arrive as it was sent");
    const r = checkBackupFile(file, key);
    if (!r.ok)
        throw new Error(`The copy does not open: ${r.error ?? "unknown"}`);
    return true;
}
