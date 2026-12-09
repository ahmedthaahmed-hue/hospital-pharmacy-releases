import { allowCall, assertNotThrottled, noteFailure } from "../lib/rate-limit.js";
import { findByMachine, ownerFind, ownerList, pollFor, relayKey, relayOn, replyFrom, toHospital } from "./relay.js";
/**
 * (1.69) The owner's devices have a limit of their own: their signed calls (the list, a lookup by machine code) are
 * counted per key, never with the phones' guesses from the same address, and a code the relay does not know is no
 * failure for them. Only refused signatures count against the address, in a bucket of their own ("relay-owner").
 */
const OWNER_CALLS_PER_WINDOW = 3000;
/** The phone app is its own origin (capacitor://localhost, https://localhost): it may call the relay, without cookies. */
const cors = (reply) => reply.header("access-control-allow-origin", "*").header("access-control-allow-methods", "POST, GET, OPTIONS")
    .header("access-control-allow-headers", "content-type").header("access-control-max-age", "600");
export async function publicRelayRoutes(app) {
    // envelopes are text (main servers sign the exact bytes); JSON only, and small
    app.addContentTypeParser("application/json", { parseAs: "string", bodyLimit: 4500 * 1024 }, (_req, body, done) => done(null, body));
    const json = async (req, reply) => { if (!/^application\/json\b/i.test(String(req.headers["content-type"] ?? "")))
        return reply.status(415).send({ error: "JSON only" }); };
    app.options("/to/:server", async (_req, reply) => cors(reply).status(204).send());
    app.get("/key", async (_req, reply) => {
        if (!relayOn())
            return reply.status(404).send({ error: "Not found" });
        return cors(reply).send({ pub: (await relayKey()).pub });
    });
    /** (1.58) Where the owner's remote access finds a hospital's main server, by its machine code. */
    app.get("/find/:machine", async (req, reply) => {
        cors(reply);
        try {
            assertNotThrottled("relay", req.ip, "");
        }
        catch {
            return reply.status(429).send({ error: "Too many requests from this address — try again later" });
        }
        const f = findByMachine(String(req.params.machine ?? "").slice(0, 80));
        if (!f) {
            noteFailure("relay", req.ip, "");
            return reply.status(404).send({ error: "No main server with this machine code is connected", code: "not_found" });
        }
        return reply.send(f);
    });
    /** (1.60) Every installation this relay knows, for the owner app's control room (signed by one of the owner's keys). */
    app.options("/owner/list", async (_req, reply) => cors(reply).status(204).send());
    app.post("/owner/list", { bodyLimit: 4 * 1024, onRequest: json }, async (req, reply) => {
        cors(reply);
        try {
            assertNotThrottled("relay-owner", req.ip, "");
        }
        catch {
            return reply.status(429).send({ error: "Too many refused requests from this address — try again later", code: "too_many" });
        }
        const a = await ownerList(String(req.body ?? ""));
        if (a.status === 401)
            noteFailure("relay-owner", req.ip, "");
        return reply.status(a.status).send(a.body);
    });
    /** (1.69) One installation by its machine code, for one of the owner's devices (signed): an unknown code is no failure. */
    app.options("/owner/find", async (_req, reply) => cors(reply).status(204).send());
    app.post("/owner/find", { bodyLimit: 4 * 1024, onRequest: json }, async (req, reply) => {
        cors(reply);
        try {
            assertNotThrottled("relay-owner", req.ip, "");
        }
        catch {
            return reply.status(429).send({ error: "Too many refused requests from this address — try again later", code: "too_many" });
        }
        const a = await ownerFind(String(req.body ?? ""));
        if (a.status === 401)
            noteFailure("relay-owner", req.ip, "");
        if (a.pub && !allowCall("relay-owner-calls", a.pub, OWNER_CALLS_PER_WINDOW))
            return reply.status(429).send({ error: "This device asked too often — try again in a few minutes", code: "too_many" });
        return reply.status(a.status).send(a.body);
    });
    app.post("/to/:server", { bodyLimit: 600 * 1024, onRequest: json }, async (req, reply) => {
        cors(reply);
        try {
            assertNotThrottled("relay", req.ip, "");
        }
        catch {
            return reply.status(429).send({ error: "Too many requests from this address — try again later" });
        }
        const server = String(req.params.server ?? "").slice(0, 64);
        const a = await toHospital(server, String(req.body ?? ""));
        if (a.status === 404 || a.status === 503)
            noteFailure("relay", req.ip, ""); // guessing at hospitals
        return reply.status(a.status).header("content-type", "application/json").send(a.body);
    });
    app.post("/poll", { bodyLimit: 4 * 1024, onRequest: json }, async (req, reply) => {
        try {
            assertNotThrottled("relay-server", req.ip, "");
        }
        catch {
            return reply.status(429).send({ error: "Too many refused calls" });
        }
        const r = await pollFor(req.headers, String(req.body ?? ""));
        if (r.status === 401)
            noteFailure("relay-server", req.ip, "");
        return reply.status(r.status).send(r.status === 200 ? { items: r.items } : { error: r.status === 401 ? "Refused" : "Not found" });
    });
    app.post("/reply", { bodyLimit: 4500 * 1024, onRequest: json }, async (req, reply) => {
        try {
            assertNotThrottled("relay-server", req.ip, "");
        }
        catch {
            return reply.status(429).send({ error: "Too many refused calls" });
        }
        const status = await replyFrom(req.headers, String(req.body ?? ""));
        if (status === 401)
            noteFailure("relay-server", req.ip, "");
        return reply.status(status).send(status === 200 ? { ok: true } : { error: "Refused" });
    });
}
