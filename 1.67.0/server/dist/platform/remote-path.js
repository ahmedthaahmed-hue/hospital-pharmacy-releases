/**
 * Deciding on the address as sent, when the routes see it tidied.
 *
 * Fastify matches routes on the decoded path (find-my-way decodes %-escapes), and a phone's or the owner's request is
 * replayed inside the server (app.inject), whose URL parser also drops a tab, carriage return or newline, resolves "."
 * and ".." parts and ends at a "#". A check made on the raw text can therefore be walked around: "/%61pi/..." skipped
 * the off switch (it does not start with "/api/"), "/api/his/dispensin%67.csv" passed the phone's never-list, and
 * "/api/admin/layouts/.<tab>./settings" passed the owner's list as a layout and reached the settings.
 */
const BACKSLASH = String.fromCharCode(92);
/** A control character (or, with space true, a space too): no screen sends one, and the URL parser drops some. */
const hasControl = (s, space) => [...s].some((c) => { const n = c.charCodeAt(0); return n < 32 || n === 127 || (space && n === 32); });
/**
 * The path a phone's or the owner's remote request really reaches, decoded as the routes see it, or null when it is
 * spelled so that the server would read it as another one (then it is refused, whatever it names).
 */
export function remotePath(url) {
    if (hasControl(url, true) || url.includes("#") || url.includes(BACKSLASH))
        return null;
    const path = url.split("?")[0];
    if (!path.startsWith("/api/"))
        return null;
    let canonical;
    try {
        canonical = new URL(path, "http://localhost").pathname;
    }
    catch {
        return null;
    }
    if (canonical !== path)
        return null; // a "." or ".." part, plain or %2e, that the server would resolve
    // an escaped "/", backslash or "." (refused before this file too): no screen escapes them, and decoded they read as parts
    if (/%(2f|5c|2e)/i.test(path))
        return null;
    let decoded;
    try {
        decoded = decodeURIComponent(path);
    }
    catch {
        return null;
    }
    if (hasControl(decoded, false) || decoded.includes("..") || decoded.includes(BACKSLASH))
        return null;
    return decoded;
}
/**
 * The address with every needless escape undone: "%61" is "a" (RFC 3986 6.2.2.2: an escaped letter, digit, "-", ".",
 * "_" or "~" is the same address as the character itself). The router decodes such an escape before matching, so
 * "/%61pi/dispense" reached /api/dispense while every check made on the address text ("starts with /api/") saw
 * something else: a pharmacy PC did that work without queuing it for the main server, its offline ids were not mapped,
 * and the answer was sent without "no-store". Applied before routing (app.ts rewriteUrl), so every check and the route
 * see the same address. Only the path: the query is decoded by its own parser. Other escapes ("/", "%", Arabic
 * letters) are kept as sent.
 */
export function plainPath(url) {
    const q = url.indexOf("?");
    const path = q < 0 ? url : url.slice(0, q);
    if (!path.includes("%"))
        return url;
    const once = (p) => p.replace(/%([0-9a-fA-F]{2})/g, (m, hex) => {
        const c = String.fromCharCode(parseInt(hex, 16));
        return /^[A-Za-z0-9._~-]$/.test(c) ? c : m;
    });
    // until nothing changes: "%%36%31" undone once is "%61", which the router would still read as "a"
    let plain = path;
    for (let next = once(plain); next !== plain; next = once(plain))
        plain = next;
    return q < 0 ? plain : plain + url.slice(q);
}
/** True when a request reaches the API: by the route that matched, or by its path, as sent or decoded. */
export function reachesApi(req) {
    if (req.routeOptions?.url?.startsWith("/api/"))
        return true;
    const raw = req.url.split("?")[0];
    if (raw.startsWith("/api/"))
        return true;
    try {
        return decodeURIComponent(raw).startsWith("/api/");
    }
    catch {
        return true;
    } // unreadable: treat as the API (refused)
}
