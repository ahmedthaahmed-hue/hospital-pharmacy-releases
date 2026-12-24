// Two PCs with the same main server's identity must find each other (release 1.76, reign.ts): the old main server when
// it comes back after its standby took over, and the new one. Each looks for the other, so that either way of getting
// through is enough; the pharmacy PCs tell the old one too (pharmacy-agent.ts).
import { nodeConfig } from "./node-config.js";
import { pinnedRequest } from "./pharmacy-agent.js";
import { askByBroadcast, discoveryPort, localAdapters } from "./discovery.js";
import { appPort, lanAddresses } from "./first-run.js";
import { serverCertificate } from "./tls.js";
import { tlsInfo } from "./tls-state.js";
import { toLocalIso } from "../lib/time.js";
import { noteReign, ownReign, readReign, serverReplaced } from "./reign.js";
import { forgetWhenOff, setTookOver, standbyEver, standbyUrl, tookOver } from "./standby.js";
import { peerCertificate, certHash } from "./tls.js";
/** One question to a PC that must show this main server's own certificate (only it and its standby hold the key). */
async function ask(url, method, path, body, timeoutMs = 4000) {
    const cert = tlsInfo()?.cert;
    if (!cert)
        return null;
    try {
        const r = await pinnedRequest(url.replace(/^http:/i, "https:").replace(/\/+$/, "") + path, method, body ? { "content-type": "application/json" } : {}, body ? JSON.stringify(body) : undefined, cert, timeoutMs);
        return r.status === 200 ? JSON.parse(r.buf.toString("utf8")) : null;
    }
    catch {
        return null;
    }
}
/** The old main server asks whether its standby took over: at its last address and, `wide`, whoever answers the broadcast question. */
export async function lookForSuccessor(wide) {
    if (nodeConfig().role !== "server" || !tlsInfo() || !standbyEver())
        return serverReplaced();
    const mine = new Set(lanAddresses().map((a) => `https://${a}:${appPort()}`));
    const urls = new Set();
    const known = standbyUrl();
    if (known)
        urls.add(known);
    if (wide && discoveryPort() !== null)
        for (const a of await askByBroadcast({ adapters: localAdapters(), port: discoveryPort() }).catch(() => []))
            urls.add(`https://${a.address}:${a.port}`);
    await Promise.all([...urls].filter((u) => !mine.has(u)).map(async (u) => { const r = await ask(u, "GET", "/api/sync/reign"); if (r?.reign)
        noteReign(r.reign); }));
    return serverReplaced();
}
/** The new main server shows its reign at the old one's address, and learns how much was done only there. */
export async function tellPredecessor() {
    const t = tookOver(), proof = ownReign();
    if (nodeConfig().role !== "server" || !t?.oldUrl || !proof || serverReplaced())
        return;
    const r = await ask(t.oldUrl, "POST", "/api/sync/replaced", { reign: proof });
    if (r?.replaced !== true)
        return;
    const left = Number.isInteger(r.left) ? r.left : null;
    if (!t.oldSeenAt || t.oldLeft !== left)
        setTookOver({ ...tookOver(), oldSeenAt: t.oldSeenAt ?? toLocalIso(new Date()), oldLeft: left });
}
/** Whether another PC already answers as this main server with a later reign, or at all (a replaced server asks before it may come back). */
export async function successorAnswers(urls) {
    const own = certHash(serverCertificate().cert);
    const mine = new Set(lanAddresses().map((a) => `https://${a}:${appPort()}`));
    const all = new Set([...urls, ...(standbyUrl() ? [standbyUrl()] : [])].filter((u) => !mine.has(u)));
    if (discoveryPort() !== null)
        for (const a of await askByBroadcast({ adapters: localAdapters(), port: discoveryPort() }).catch(() => [])) {
            const u = `https://${a.address}:${a.port}`;
            if (!mine.has(u))
                all.add(u);
        }
    for (const u of all) {
        const cert = await peerCertificate(u).catch(() => null);
        try {
            if (cert && certHash(cert) === own)
                return u;
        }
        catch { /* not ours */ }
    }
    return null;
}
let timer = null;
/** On the main server, every half minute; a server that never had a standby asks nobody. */
export function startStandbyWatch() {
    if (timer)
        return;
    let n = 0;
    timer = setInterval(() => {
        try {
            forgetWhenOff();
        }
        catch { /* next time */ }
        void lookForSuccessor(n++ % 10 === 0).catch(() => { });
        void tellPredecessor().catch(() => { });
    }, Number(process.env.HPS_STANDBY_WATCH_S ?? 30) * 1000);
    timer.unref();
}
/** What another PC may be told of this main server's reign (public). */
export const publicReign = () => (readReign(ownReign(), tlsInfo()?.cert) ? ownReign() : null);
