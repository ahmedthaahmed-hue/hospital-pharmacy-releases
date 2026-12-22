// A pharmacy PC's copy of the database (GET /api/sync/snapshot, platform/hub.ts). Making one rewrites the whole
// database file several times — seconds on years of history — so the sync route makes it in a worker thread, one copy
// at a time, and the main server keeps answering everyone meanwhile (release 1.35). The plan (whose secrets stay, which
// pharmacy) is worked out on the main thread, from the live database and its roles; the worker only works on files.
import Database from "better-sqlite3-multiple-ciphers";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { db, encryptInPlace, openEncrypted } from "../db/index.js";
import { applyRules, copyView, dropCopyView, trimRules } from "./copy-view.js";
import { accessOf } from "../auth/access.js";
import { keyPragma } from "./keys.js";
import { dataPath } from "./paths.js";
import { appVersion } from "./version.js";
import { runWorker } from "./workers.js";
/** Whose secrets stay in the copy, read on the live database (by their roles). */
export function planSnapshot(live, syncKey, locationId) {
    const users = live.all("SELECT id, role, role_id, location_id FROM users");
    return {
        liveFile: live.file, liveKey: live.key, syncKey, locationId,
        anywhere: users.filter((u) => accessOf(u).perms.has("pharmacies.all")).map((u) => u.id),
        keep: locationId === undefined ? [] : users
            .filter((u) => (u.location_id == null || u.location_id === locationId) && (() => { const a = accessOf(u); return !a.owner && ![...a.perms].some((p) => p.startsWith("admin.") || p === "pharmacies.all"); })())
            .map((u) => u.id),
        trim: live.get("SELECT value AS v FROM settings WHERE key = 'sync.trim_copies'")?.v !== "0",
    };
}
/**
 * Writes the copy into `tmp`: from `source` (an open connection to the live database) or, in the worker, from its own
 * read-only connection. Re-keyed with the PC's sync key. What does not belong in a PC's copy (the main server's secrets,
 * other pharmacies' patients…) is removed first: copy-view.ts says what.
 */
export function buildSnapshotFile(plan, tmp, source) {
    rmSync(tmp, { force: true });
    const from = source ?? openEncrypted(plan.liveFile, plan.liveKey);
    try {
        from.prepare("VACUUM INTO ?").run(tmp);
    }
    finally {
        if (!source)
            from.close();
    }
    if (plan.liveKey === null)
        encryptInPlace(tmp, plan.syncKey);
    else {
        const c = new Database(tmp);
        c.pragma(`key = ${keyPragma(plan.liveKey)}`);
        c.pragma(`rekey = ${keyPragma(plan.syncKey)}`);
        c.close();
    }
    const c = new Database(tmp);
    try {
        c.pragma(`key = ${keyPragma(plan.syncKey)}`);
        c.pragma("secure_delete = ON");
        c.pragma("foreign_keys = OFF");
        applyRules(c, copyView(c, plan));
        dropCopyView(c);
        c.exec("VACUUM");
    }
    finally {
        c.close();
    }
}
/** Leaves only one pharmacy's patients in the copy `c` (copy-view.ts trimRules). */
export function trimToPharmacy(c, locationId) {
    c.pragma("foreign_keys = OFF");
    dropCopyView(c);
    applyRules(c, trimRules(c, locationId));
    dropCopyView(c);
}
/** One copy at a time: several PCs asking at once queue up, rather than each taking the main server's disk and CPU. */
let queue = Promise.resolve();
/**
 * `gone` says the PC has stopped waiting (its request timed out while others' copies were made): its turn is skipped
 * rather than spent on a copy nobody downloads (1.74: on a big database several PCs asking at once each waited out
 * the copies before theirs, gave up, asked again and queued yet more copies). The standby's full copy (standby.ts) takes
 * its turn among them.
 */
export function inTurn(work, gone) {
    const run = async () => {
        if (gone?.())
            throw Object.assign(new Error("The pharmacy PC stopped waiting for its copy"), { gone: true });
        return work();
    };
    const p = queue.then(run, run);
    queue = p.catch(() => undefined);
    return p;
}
/** Makes a PC's copy in a worker thread; resolves with the file. Falls back to this thread if no worker can start. */
export function makeNodeSnapshotAsync(syncKey, locationId, gone) {
    return inTurn(async () => {
        const live = db();
        const plan = planSnapshot(live, syncKey, locationId);
        const tmp = dataPath(`snapshot-${randomUUID()}.tmp`);
        if (live.file === ":memory:") {
            buildSnapshotFile(plan, tmp, live.raw);
            return tmp;
        }
        try {
            await inWorker(plan, tmp);
        }
        catch (e) {
            rmSync(tmp, { force: true });
            // (1.74) the worker ran and the copy itself failed (the disk is full, say): making it again on this thread would
            // stop the main server for as long and fail the same way
            if (e.fromWorker)
                throw e;
            // (no worker here: made on this thread, as before 1.35)
            console.warn("[sync] the copy for a pharmacy PC was made without a worker:", e?.message ?? e);
            buildSnapshotFile(plan, tmp, live.raw);
        }
        return tmp;
    }, gone);
}
/**
 * (1.76) The changes since the copy a PC holds, which `request` describes (platform/delta.ts), in the same queue as the
 * whole copies; resolves with an encrypted file, or with why the PC needs a full copy instead.
 */
export function makeNodeDeltaAsync(syncKey, locationId, request, gone) {
    return inTurn(async () => {
        const live = db();
        const out = dataPath(`changes-${randomUUID()}.tmp`);
        if (live.file === ":memory:")
            return { fullCopy: "a database in memory" };
        try {
            const r = await runWorker(import.meta.url, "delta-worker", { job: "build", plan: planSnapshot(live, syncKey, locationId), app: appVersion(), request, out });
            return "fullCopy" in r ? r : { file: out };
        }
        catch (e) {
            rmSync(out, { force: true });
            console.warn("[sync] the changes for a pharmacy PC could not be made, it takes a full copy:", e?.message ?? e);
            return { fullCopy: "the changes could not be made" };
        }
    }, gone);
}
function inWorker(plan, tmp) {
    return runWorker(import.meta.url, "snapshot-worker", { plan, tmp });
}
