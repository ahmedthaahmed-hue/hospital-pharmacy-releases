// Worker threads for the long file jobs (a pharmacy PC's copy, a backup and its check), so the main server's own
// thread keeps answering everyone meanwhile.
import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";
/**
 * Starts the worker `<name>.js` next to the module at `moduleUrl` once built; in development and tests (TypeScript run
 * through tsx) a small bootstrap that registers tsx's loader in the worker first, since a worker does not inherit it.
 */
export function startWorker(moduleUrl, name, workerData) {
    if (!fileURLToPath(moduleUrl).endsWith(".ts"))
        return new Worker(new URL(`./${name}.js`, moduleUrl), { workerData });
    const entry = new URL(`./${name}.ts`, moduleUrl).href;
    return new Worker(`import("tsx/esm/api").then((t) => { t.register(); return import(${JSON.stringify(entry)}); })`, { eval: true, workerData });
}
/** Runs a worker that answers once with `{ ok, value?, error? }`; resolves with the value. */
export function runWorker(moduleUrl, name, workerData) {
    return new Promise((resolve, reject) => {
        let w;
        try {
            w = startWorker(moduleUrl, name, workerData);
        }
        catch (e) {
            reject(e);
            return;
        }
        w.once("message", (m) => (m.ok ? resolve(m.value) : reject(Object.assign(new Error(m.error ?? "The job failed"), { fromWorker: true }))));
        w.once("error", reject);
        w.once("exit", (code) => reject(new Error(`The worker stopped (${code})`))); // (no effect once settled)
    });
}
