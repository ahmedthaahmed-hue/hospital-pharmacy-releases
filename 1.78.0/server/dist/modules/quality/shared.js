import { z } from "zod";
import { can, HttpError, requirePerm, zDate } from "../../lib/http.js";
import { addDays, now as clockNow, parseLocal, toLocalDate } from "../../lib/time.js";
import { requireFeature } from "../../core/feature-gate.js";
import { OFFLINE_ID_BASE } from "../../db/versioned.js";
/** The daily work with patients and medicines: whoever does any of it may report (web: records/quality.ts CLINICAL). */
export const CLINICAL_PERMS = ["dispense", "runs", "orders", "orders.verify", "walkin", "patients", "records", "records.setup"];
export const isClinical = (req) => CLINICAL_PERMS.some((p) => can(req.ctx, p));
export const isReplay = (req) => req.ctx.token === "replay";
/** The permission first, then the switch. Work replayed from a pharmacy PC, done while it was on there, is kept. */
function feature(req, key) { if (!isReplay(req))
    requireFeature(key); }
export function clinical(req, key) {
    if (!isClinical(req))
        throw new HttpError(403, "Reports are written by those who work with patients and medicines");
    feature(req, key);
}
/** Reading: those who may report, and those who see the reports. */
export function reader(req, key) {
    if (!isClinical(req))
        requirePerm(req, "reports");
    feature(req, key);
}
export function needs(req, perm, key) { requirePerm(req, perm); feature(req, key); }
export const zText = (max = 500) => z.string().trim().max(max).nullish().transform((v) => v || null);
export const zDay = z.preprocess((v) => (v === "" ? null : v), zDate.nullish()).transform((v) => v ?? null);
export const oneOf = (list, message) => z.enum(list, { message });
export const zRange = z.object({ from: zDate.optional(), to: zDate.optional(), all: z.union([z.literal("1"), z.literal("true")]).optional() });
export const today = () => toLocalDate(clockNow());
export function range(q, days = 30) {
    const to = q.to ?? today();
    const from = q.from ?? toLocalDate(addDays(parseLocal(to), -(days - 1)));
    if (from > to)
        throw new HttpError(400, "The period ends before it starts");
    return { from, to };
}
/** Every pharmacy (null) only for those who may work in any. */
export function scopeOf(req, all) {
    if (!all)
        return req.ctx.locationId;
    requirePerm(req, "pharmacies.all");
    return null;
}
/** A date that cannot be after today (work replayed later keeps what was written). */
export function notFuture(req, day, what) {
    if (day && day > today() && !isReplay(req))
        throw new HttpError(400, `${what} is in the future`);
}
/** The number people use for a record: none until a report written on an offline pharmacy PC gets the hospital's. */
export const recordNo = (id) => (id >= OFFLINE_ID_BASE ? null : id);
export function jsonList(v) { try {
    const a = JSON.parse(v ?? "[]");
    return Array.isArray(a) ? a.map(String) : [];
}
catch {
    return [];
} }
export function jsonMap(v) { try {
    const a = JSON.parse(v ?? "{}");
    return a && typeof a === "object" && !Array.isArray(a) ? a : {};
}
catch {
    return {};
} }
export const share = (n, of) => (of ? Math.round((n / of) * 1000) / 10 : null);
