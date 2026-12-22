import { z } from "zod";
import { db } from "../../db/index.js";
import { bad, can, parse, zDate } from "../../lib/http.js";
import { addDays, now as clockNow, parseLocal, toLocalDate } from "../../lib/time.js";
import { featureOn } from "../../core/feature-gate.js";
import { featureByKey } from "../../core/features.js";
import { STANDARDS } from "./standards.js";
import { allow } from "./gate.js";
const SOURCES = [];
/** Adds a source (the same key again replaces it). */
export function addEvidence(s) {
    const i = SOURCES.findIndex((x) => x.key === s.key);
    if (i >= 0)
        SOURCES[i] = s;
    else
        SOURCES.push(s);
}
/** On: the feature is in this release and switched on (featureOn says yes to a key it does not know). */
const isOn = (key) => !key || (!!featureByKey(key) && featureOn(key));
export function evidenceFor(c) {
    const built = [];
    const shows = new Map();
    const push = (r, s) => { built.push(r); shows.set(r.key, s); };
    for (const s of SOURCES) {
        if (!isOn(s.feature)) {
            push({ key: s.key, title: s.title, state: "not_set_up", link: null }, s.shows);
            continue;
        }
        const e = s.build(c);
        push({ key: s.key, title: s.title, state: e.todo.length ? "attention" : "ready", link: s.link ?? null, ...e }, s.shows);
    }
    const of = (code, n) => built.filter((b) => shows.get(b.key)[code]?.includes(n));
    const standards = STANDARDS.map((st) => ({ ...st, items: st.items.map((i) => {
            const src = of(st.code, i.n);
            // the hospital's own document is the hospital's to judge, whatever the system adds
            const state = i.by === "hospital" || (!src.length && i.by === "both") ? "hospital"
                : src.some((s) => s.state === "attention") ? "attention" : src.some((s) => s.state === "ready") ? "ready" : "not_set_up";
            return { ...i, state, sources: src.map((s) => s.key) };
        }) }));
    const all = standards.flatMap((s) => s.items);
    const n = (s) => all.filter((i) => i.state === s).length;
    return { from: c.from, to: c.to, all: c.loc == null, standards, sources: built,
        counts: { evidence: all.length, ready: n("ready"), attention: n("attention"), hospital: n("hospital"), notSetUp: n("not_set_up") } };
}
export default async function evidence(app) {
    app.get("/evidence", async (req) => {
        allow(req, "gahar_binder", "reports");
        const q = parse(z.object({ from: zDate.optional(), to: zDate.optional(), all: z.coerce.number().optional() }), req.query);
        const today = toLocalDate(clockNow()), to = q.to ?? today, from = q.from ?? toLocalDate(addDays(parseLocal(to), -29));
        if (from > to)
            throw bad("The start of the period is after its end");
        if ((parseLocal(to).getTime() - parseLocal(from).getTime()) / 86_400_000 > 366)
            throw bad("Choose a period of a year at most");
        const loc = q.all && can(req.ctx, "pharmacies.all") ? null : req.ctx.locationId;
        return { pharmacy: loc == null ? null : db().get("SELECT name FROM locations WHERE id = ?", [loc]).name,
            ...evidenceFor({ d: db(), loc, from, to, today }) };
    });
}
