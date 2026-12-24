import { featureOn } from "../../core/feature-gate.js";
import { audit, HttpError } from "../../lib/http.js";
import { checkAndCopy } from "./backup-check.js";
import { runBackup } from "./backup.js";
export async function backupNow(req) {
    let r;
    try {
        r = await runBackup();
    }
    catch (e) {
        audit(req, "admin.backup.create", "backup", null, { ok: false, error: String(e?.message ?? e) });
        throw new HttpError(500, `Could not create the backup: ${String(e?.message ?? e)}`);
    }
    // checked and copied unless that is switched off (Admin → Features)
    const check = featureOn("backup_checks") ? await checkAndCopy(r.file, "manual") : null;
    audit(req, "admin.backup.create", "backup", r.name, { ok: true, size: r.size, ms: r.ms, pruned: r.pruned, checked: check?.ok ?? null, copied: check?.copyOk ?? null });
    return { name: r.name, size: r.size, ms: r.ms, pruned: r.pruned, check };
}
