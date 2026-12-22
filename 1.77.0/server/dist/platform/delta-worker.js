// The slow halves of a refresh by changes only (platform/delta.ts), off the main thread: a pharmacy PC's checksums of its
// own copy ("describe"), and the main server's comparison with its database ("build").
import { parentPort, workerData } from "node:worker_threads";
import { openEncrypted } from "../db/index.js";
import { buildDelta, describeCopy, openRequest } from "./delta.js";
const w = workerData;
try {
    const c = openEncrypted(w.job === "describe" ? w.file : w.plan.liveFile, w.job === "describe" ? w.key : w.plan.liveKey);
    c.pragma("busy_timeout = 5000");
    try {
        const value = w.job === "describe" ? describeCopy(c) : buildDelta(c, w.plan, w.app, openRequest(w.plan.syncKey, w.request), w.out);
        parentPort.postMessage({ ok: true, value });
    }
    finally {
        c.close();
    }
}
catch (e) {
    // (a full copy asked for is an answer, not a failure)
    const reason = e.fullCopy ? e.reason : undefined;
    parentPort.postMessage(reason ? { ok: true, value: { fullCopy: reason } } : { ok: false, error: e?.message ?? String(e) });
}
