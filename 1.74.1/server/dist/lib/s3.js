// (1.70) A small client for S3-compatible storage (Backblaze B2, Cloudflare R2, Oracle Cloud, Wasabi, Amazon S3), for
// the online backup (modules/admin/offsite.ts). Signed with AWS Signature Version 4, path-style addresses
// (https://<endpoint>/<bucket>/<key>), and node:http(s) so a backup of hundreds of megabytes is streamed with its
// length, never held in memory. No library: the few calls the backup needs are small.
// (1.71) Object Lock (a copy nobody can delete or change before a date, not even with the key: the online backup's
// protection against ransomware) and versions (a deleted or overwritten copy stays, hidden, while it is locked).
import { createHash, createHmac } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { pipeline } from "node:stream/promises";
const EMPTY_SHA = createHash("sha256").update("").digest("hex");
const hmac = (k, s) => createHmac("sha256", k).update(s, "utf8").digest();
const hex = (s) => createHash("sha256").update(s, "utf8").digest("hex");
/** RFC 3986 encoding as SigV4 wants it: everything but A-Z a-z 0-9 - . _ ~ (and "/" in a path). */
const enc = (s, slash = false) => {
    const e = encodeURIComponent(s).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
    return slash ? e.replace(/%2F/g, "/") : e;
};
/** `https://s3.eu-central-003.backblazeb2.com/` → its origin; a bare host gets https://. */
export function normaliseEndpoint(e) {
    const v = e.trim().replace(/\/+$/, "");
    const u = new URL(/^https?:\/\//i.test(v) ? v : `https://${v}`);
    return u.origin;
}
/** The region in a provider's address (B2, Amazon, Oracle), "auto" for Cloudflare R2, else us-east-1. */
export function regionOf(endpoint) {
    const h = new URL(normaliseEndpoint(endpoint)).hostname;
    return /^s3\.([a-z0-9-]+)\.backblazeb2\.com$/.exec(h)?.[1]
        ?? /^s3[.-]([a-z0-9-]+)\.amazonaws\.com$/.exec(h)?.[1]
        ?? /\.compat\.objectstorage\.([a-z0-9-]+)\.oraclecloud\.com$/.exec(h)?.[1]
        ?? (/\.r2\.cloudflarestorage\.com$/.test(h) ? "auto" : null)
        ?? /^s3\.([a-z0-9-]+)\.wasabisys\.com$/.exec(h)?.[1]
        ?? "us-east-1";
}
/**
 * The Authorization header for one request (SigV4). `headers` must include host, x-amz-date and x-amz-content-sha256;
 * every header given is signed.
 */
export function sign(o) {
    const h = Object.fromEntries(Object.entries(o.headers).map(([k, v]) => [k.toLowerCase(), String(v).trim().replace(/\s+/g, " ")]));
    const names = Object.keys(h).sort();
    const query = [...o.url.searchParams.entries()].map(([k, v]) => [enc(k), enc(v)]).sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : a[0] < b[0] ? -1 : 1))
        .map(([k, v]) => `${k}=${v}`).join("&");
    const path = o.url.pathname.split("/").map((seg) => enc(decodeURIComponent(seg))).join("/") || "/";
    const canonical = [o.method, path, query, names.map((n) => `${n}:${h[n]}\n`).join(""), names.join(";"), h["x-amz-content-sha256"]].join("\n");
    const amzDate = h["x-amz-date"], day = amzDate.slice(0, 8);
    const scope = `${day}/${o.region}/s3/aws4_request`;
    const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, hex(canonical)].join("\n");
    const key = hmac(hmac(hmac(hmac(`AWS4${o.secret}`, day), o.region), "s3"), "aws4_request");
    const signature = createHmac("sha256", key).update(toSign, "utf8").digest("hex");
    return `AWS4-HMAC-SHA256 Credential=${o.keyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}`;
}
/** What the storage answered when it said no: its code and message (S3's XML error), for the screen. */
export class S3Error extends Error {
    status;
    code;
    constructor(status, code, message) {
        super(message);
        this.status = status;
        this.code = code;
    }
}
const tag = (xml, t) => new RegExp(`<${t}>([\\s\\S]*?)</${t}>`).exec(xml)?.[1] ?? "";
const unxml = (s) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
function failure(status, body) {
    const code = tag(body, "Code") || String(status);
    const said = unxml(tag(body, "Message"));
    const plain = status === 403 || code === "AccessDenied" || code === "InvalidAccessKeyId" || code === "SignatureDoesNotMatch"
        ? "The storage refused the key: check the key ID and the application key, and that the key may use this bucket"
        : code === "NoSuchBucket" ? "No bucket of that name at this address"
            : code === "NoSuchKey" || status === 404 ? "Not found in the storage"
                : `The storage answered ${status}${said ? `: ${said}` : ""}`;
    return new S3Error(status, code, plain);
}
const stamp = (d = new Date()) => d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
/** One signed request. `body` is a file to stream (with its size and SHA-256) or nothing. */
function send(c, method, key, o = {}) {
    const base = normaliseEndpoint(c.endpoint);
    const url = new URL(`${base}/${enc(c.bucket)}${key ? "/" + enc(key, true) : ""}`);
    for (const [k, v] of Object.entries(o.query ?? {}))
        url.searchParams.set(k, v);
    const headers = {
        host: url.host, "x-amz-date": stamp(), "x-amz-content-sha256": o.file?.sha256 ?? EMPTY_SHA, ...(o.headers ?? {}),
        ...(o.file ? { "content-length": String(o.file.size), "content-type": "application/octet-stream" } : {}),
    };
    headers.authorization = sign({ method, url, headers, region: c.region || regionOf(c.endpoint), keyId: c.keyId, secret: c.secret });
    const request = url.protocol === "http:" ? httpRequest : httpsRequest;
    return new Promise((resolve, reject) => {
        const req = request(url, { method, headers, timeout: o.timeoutMs ?? 60_000 }, (res) => resolve({ status: res.statusCode ?? 0, headers: res.headers, res }));
        req.on("timeout", () => req.destroy(new Error("The storage did not answer in time")));
        req.on("error", (e) => reject(new Error(e.code === "ENOTFOUND" || e.code === "EAI_AGAIN"
            ? `Cannot reach ${url.host}: no internet, or the address is wrong` : e.code === "ECONNREFUSED" ? `${url.host} refused the connection` : e.message)));
        if (o.file)
            createReadStream(o.file.path).on("error", (e) => req.destroy(e)).pipe(req);
        else
            req.end();
    });
}
const text = async (res) => { const parts = []; for await (const p of res)
    parts.push(p); return Buffer.concat(parts).toString("utf8"); };
async function ok(s, expect = [200]) {
    const body = await text(s.res);
    if (!expect.includes(s.status))
        throw failure(s.status, body);
    return body;
}
/** The SHA-256 of a file, as a stream (a backup can be large). */
export const fileSha256 = (path) => new Promise((resolve, reject) => {
    const h = createHash("sha256");
    createReadStream(path).on("data", (c) => h.update(c)).on("end", () => resolve(h.digest("hex"))).on("error", reject);
});
/** The MD5 of a file, base64 (Content-MD5: S3 asks for it with every write that sets a lock). */
export const fileMd5 = (path) => new Promise((resolve, reject) => {
    const h = createHash("md5");
    createReadStream(path).on("data", (c) => h.update(c)).on("end", () => resolve(h.digest("base64"))).on("error", reject);
});
/**
 * Puts a file. Metadata values are sent as x-amz-meta-<name> (ASCII: callers encode anything else). `lockUntil`
 * (1.71): the copy is locked in COMPLIANCE mode until then — nobody, whatever key they hold, can delete it or change
 * its lock to an earlier date (the bucket must have Object Lock on). Returns the new version's id, when the storage
 * keeps versions.
 */
export async function putFile(c, key, file, meta = {}, o = {}) {
    const headers = Object.fromEntries(Object.entries(meta).map(([k, v]) => [`x-amz-meta-${k}`, v]));
    if (o.lockUntil) {
        headers["x-amz-object-lock-mode"] = "COMPLIANCE";
        headers["x-amz-object-lock-retain-until-date"] = o.lockUntil.toISOString().replace(/\.\d{3}Z$/, "Z");
        headers["content-md5"] = file.md5 ?? await fileMd5(file.path);
    }
    const s = await send(c, "PUT", key, { file, headers, timeoutMs: 10 * 60_000 });
    await ok(s);
    const v = s.headers["x-amz-version-id"];
    return { versionId: typeof v === "string" && v ? v : null };
}
const versionQuery = (versionId) => (versionId && versionId !== "null" ? { versionId } : {});
/** An object's size, metadata and lock, or null when there is none. `versionId`: that version, not the newest. */
export async function head(c, key, versionId) {
    const s = await send(c, "HEAD", key, { query: versionQuery(versionId) });
    s.res.resume();
    if (s.status === 404)
        return null;
    if (s.status !== 200)
        throw failure(s.status, "");
    const meta = {};
    for (const [k, v] of Object.entries(s.headers))
        if (k.startsWith("x-amz-meta-") && typeof v === "string")
            meta[k.slice(11)] = v;
    const until = s.headers["x-amz-object-lock-retain-until-date"], mode = s.headers["x-amz-object-lock-mode"];
    return { size: Number(s.headers["content-length"] ?? 0), meta, lockUntil: typeof until === "string" && until ? until : null, lockMode: typeof mode === "string" && mode ? mode : null };
}
/** Writes an object (or one version of it) to a file. */
export async function getToFile(c, key, path, versionId) {
    const s = await send(c, "GET", key, { query: versionQuery(versionId), timeoutMs: 10 * 60_000 });
    if (s.status !== 200)
        throw failure(s.status, await text(s.res));
    await pipeline(s.res, createWriteStream(path));
}
/** Streams an object (or one version of it) to a browser's download, with its size. */
export async function getStream(c, key, versionId) {
    const s = await send(c, "GET", key, { query: versionQuery(versionId), timeoutMs: 10 * 60_000 });
    if (s.status !== 200)
        throw failure(s.status, await text(s.res));
    return { size: Number(s.headers["content-length"] ?? 0), stream: s.res };
}
/**
 * (1.71) Whether the bucket has Object Lock on (GetObjectLockConfiguration). False when it says no or does not know the
 * call (a storage without Object Lock); a refused key throws.
 */
export async function lockEnabled(c) {
    const s = await send(c, "GET", "", { query: { "object-lock": "" } });
    const body = await text(s.res);
    if (s.status === 200)
        return /<ObjectLockEnabled>\s*Enabled\s*<\/ObjectLockEnabled>/.test(body);
    if (s.status === 403 && tag(body, "Code") !== "ObjectLockConfigurationNotFoundError")
        throw failure(s.status, body);
    return false;
}
/**
 * (1.71) Every version under a prefix (ListObjectVersions), delete markers too, page by page. Throws an S3Error with
 * status 501 (or 400/405) on a storage that keeps no versions: the caller falls back to list().
 */
export async function listVersions(c, prefix, max = 5000) {
    const out = [];
    let marker = null;
    do {
        const query = { versions: "", prefix, "max-keys": "1000", ...(marker ? { "key-marker": marker.key, "version-id-marker": marker.version } : {}) };
        const body = await ok(await send(c, "GET", "", { query }));
        for (const m of body.matchAll(/<(Version|DeleteMarker)>([\s\S]*?)<\/\1>/g))
            out.push({ key: unxml(tag(m[2], "Key")), versionId: unxml(tag(m[2], "VersionId")), latest: tag(m[2], "IsLatest") === "true",
                size: m[1] === "Version" ? Number(tag(m[2], "Size")) : 0, lastModified: tag(m[2], "LastModified"), deleteMarker: m[1] === "DeleteMarker" });
        marker = tag(body, "IsTruncated") === "true" ? { key: unxml(tag(body, "NextKeyMarker")), version: unxml(tag(body, "NextVersionIdMarker")) } : null;
    } while (marker && out.length < max);
    return out;
}
/** Every object under a prefix (ListObjectsV2, page by page). */
export async function list(c, prefix, max = 5000) {
    const out = [];
    let token = null;
    do {
        const query = { "list-type": "2", prefix, "max-keys": "1000", ...(token ? { "continuation-token": token } : {}) };
        const body = await ok(await send(c, "GET", "", { query }));
        for (const m of body.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g))
            out.push({ key: unxml(tag(m[1], "Key")), size: Number(tag(m[1], "Size")), lastModified: tag(m[1], "LastModified") });
        token = tag(body, "IsTruncated") === "true" ? unxml(tag(body, "NextContinuationToken")) || null : null;
    } while (token && out.length < max);
    return out;
}
/**
 * Deletes an object. With `versionId` (1.71) that version is gone for good and its space freed at once (without it, a
 * storage that keeps versions only hides the object). A key that may not delete, or a locked version, answers 403: the
 * caller decides.
 */
export async function remove(c, key, versionId) {
    await ok(await send(c, "DELETE", key, { query: versionQuery(versionId) }), [200, 204]);
}
