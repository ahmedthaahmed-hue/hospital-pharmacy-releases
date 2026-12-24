// The worker for the standby server's copy (platform/standby.ts, standby-copy.ts): making it on the main server and
// checking it on the standby both read the whole database, which the PC's own thread must not wait for.
import { parentPort, workerData } from "node:worker_threads";
import { checkCopyFile, makeCopyFile } from "./standby-file.js";
const w = workerData;
(w.op === "make" ? makeCopyFile(w.from, w.key, w.file) : checkCopyFile(w.file, w.key, w.sha256))
    .then((value) => parentPort.postMessage({ ok: true, value }), (e) => parentPort.postMessage({ ok: false, error: e?.message ?? String(e) }));
