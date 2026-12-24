// The last internal errors (release 1.78, feature "care_record"). Since 1.73 a screen shows only a reference for an
// error nobody foresaw, and the rest stayed in the server's log file, which nobody far away can read. Here the main
// server keeps them so that they can leave the hospital: the route's pattern (not the address), the version, where in
// the program it happened, and a message only when it is of a kind that cannot hold data. An error's own message can
// quote a value ("near …", a name, a path), so it is dropped unless it is one of those.
import { db } from "../../db/index.js";
import { featureOn } from "../../core/feature-gate.js";
import { nodeConfig } from "../../platform/node-config.js";
import { appVersion } from "../../platform/version.js";
import { nowIso } from "../../lib/time.js";
export const CARE = "care_record";
/** Errors kept, and how many of one fault: the same fault many times over does not push the others out. */
export const ERRORS_KEPT = 200;
export const SAME_KEPT = 25;
/**
 * Where it happened: each frame's function and its file from the program's own folder on. The message in front of the
 * frames is dropped whole, and so are the PC's folders (they can hold a person's name) and any line not written as a frame.
 */
const FRAME = /^at (?:((?:async |new )*[A-Za-z_$][\w$.<>]{0,80}(?: \[as [\w$.]{1,60}\])?) \()?(.{1,600}?):(\d+):(\d+)\)?$/;
export function cleanStack(err, max = 12) {
    const { stack, message } = (err ?? {});
    if (typeof stack !== "string")
        return "";
    const said = typeof message === "string" && message ? stack.indexOf(message) : -1;
    const out = [];
    for (const line of (said >= 0 ? stack.slice(said + message.length) : stack).split("\n")) {
        const m = FRAME.exec(line.trim());
        const file = m && programFile(m[2]);
        if (!file)
            continue;
        out.push(m[1] ? `at ${m[1]} (${file}:${m[3]}:${m[4]})` : `at ${file}:${m[3]}:${m[4]}`);
        if (out.length >= max)
            break;
    }
    return out.join("\n");
}
/** "C:\Users\Someone\app\server\src\x.ts" → "server/src/x.ts"; null for a file that is not the program's. */
function programFile(path) {
    if (/^node:[a-z_/]{1,60}$/.test(path))
        return path;
    const parts = path.replace(/\\/g, "/").split("/");
    const lib = parts.lastIndexOf("node_modules"), own = Math.max(parts.lastIndexOf("server"), parts.lastIndexOf("web"));
    const from = lib >= 0 ? lib : own;
    if (from < 0)
        return null;
    const file = parts.slice(from).join("/");
    return /^(server|web|node_modules)\/[\w.@+/-]{1,200}\.[cm]?[jt]s$/.test(file) ? file : null;
}
/** An error's message when it is of a kind that names no data; null otherwise (it is then in the server's log only). */
export function safeMessage(err) {
    const e = err;
    const m = typeof e?.message === "string" ? e.message : "";
    // SQLite's own words for these name a table and a column of the database, never a value
    if (/^(UNIQUE|NOT NULL|FOREIGN KEY|CHECK) constraint failed(: [A-Za-z_][\w.]*(, [A-Za-z_][\w.]*)*)?$/.test(m))
        return m;
    if (/^(database is locked|database disk image is malformed|database or disk is full|disk I\/O error|attempt to write a readonly database|unable to open database file|out of memory)$/.test(m))
        return m;
    // the program's own expressions ("x.rows.map is not a function"): source text, not what was in it
    if (/^[A-Za-z_$][\w$.]{0,80} is not (a function|iterable|defined|a constructor)$/.test(m))
        return m;
    // the property asked for can be a value (a name used as a key): left out
    const undef = /^Cannot (read|set) properties of (undefined|null)\b/.exec(m);
    if (undef)
        return undef[0];
    if (/^(Maximum call stack size exceeded|Invalid time value|Invalid array length)$/.test(m))
        return m;
    // a file or the network: the code and what was tried, not the path or the address
    if (typeof e?.code === "string" && /^E[A-Z]{2,20}$/.test(e.code))
        return typeof e.syscall === "string" && /^[a-z]{2,20}$/.test(e.syscall) ? `${e.code} (${e.syscall})` : e.code;
    return null;
}
const kindOf = (err) => {
    const e = err;
    if (typeof e?.code === "string" && /^(SQLITE_[A-Z_]{2,40}|ERR_[A-Z_]{2,40}|FST_[A-Z_]{2,40})$/.test(e.code))
        return e.code;
    return typeof e?.name === "string" && /^[A-Za-z]{1,40}$/.test(e.name) ? e.name : "Error";
};
/** Keeps an error the program did not foresee (app.ts). Never throws: the answer to the request comes first. */
export function noteError(err, ref, method, route) {
    try {
        if (nodeConfig().role === "pharmacy" || !featureOn(CARE))
            return;
        // the pattern Fastify matched; an address that matched none is not kept
        const pattern = route && /^\/[\w/:.*()|-]{0,150}$/.test(route) ? route : "(no route)";
        const stack = cleanStack(err), kind = kindOf(err);
        const sig = `${pattern} ${kind} ${stack.split("\n")[0]}`.slice(0, 400);
        db().untracked(() => db().tx(() => {
            db().run("INSERT INTO error_log(ref, at, method, route, version, kind, message, stack, sig) VALUES (?,?,?,?,?,?,?,?,?)", [ref, nowIso(), /^[A-Z]{3,7}$/.test(method) ? method : "?", pattern, appVersion(), kind, safeMessage(err), stack, sig]);
            db().run("DELETE FROM error_log WHERE sig = ? AND id NOT IN (SELECT id FROM error_log WHERE sig = ? ORDER BY id DESC LIMIT ?)", [sig, sig, SAME_KEPT]);
            db().run("DELETE FROM error_log WHERE id NOT IN (SELECT id FROM error_log ORDER BY id DESC LIMIT ?)", [ERRORS_KEPT]);
        }));
    }
    catch { /* a database that cannot be written is often the error itself: it is in the server's log */ }
}
export const recentErrors = (limit = ERRORS_KEPT) => db().all(`SELECT e.ref, e.at, e.method, e.route, e.version, e.kind, e.message, e.stack, (SELECT COUNT(*) FROM error_log s WHERE s.sig = e.sig) AS same
   FROM error_log e ORDER BY e.id DESC LIMIT ?`, [limit]);
