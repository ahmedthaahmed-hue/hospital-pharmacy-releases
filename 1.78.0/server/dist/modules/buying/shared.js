import { z } from "zod";
import { db } from "../../db/index.js";
import { asciiDigits } from "../../lib/fold.js";
import { bad, can, notFound, requirePerm, zDate, zNumber } from "../../lib/http.js";
import { now as clockNow, toLocalDate } from "../../lib/time.js";
import { requireFeature } from "../../core/feature-gate.js";
/** The permission first, then the feature's switch (work replayed from a pharmacy PC, done while it was on, is kept). */
export function gate(req, feature, perm = "stock.purchase") {
    requirePerm(req, perm);
    if (req.ctx.token !== "replay")
        requireFeature(feature);
}
export const today = () => toLocalDate(clockNow());
export const zText = (max = 300) => z.string().trim().max(max).nullish().transform((v) => v || null);
export const zWhy = z.string({ error: "Write the reason" }).trim().min(3, "Write the reason (3 letters at least)").max(300);
/** A date that has come: an invoice, a payment or a decision is not of tomorrow. */
export const zPast = (message) => zDate.refine((x) => x <= today(), message);
export const zPeriod = { from: zDate.optional(), to: zDate.optional() };
export const zScope = { scope: z.enum(["all"]).optional(), locationId: z.coerce.number().int().positive().optional() };
/** Numbers a person types, read by the screen (0.5, "0,5", Arabic digits) and checked here. */
export const zAmount = (what, min = 0, max = 1_000_000_000) => zNumber(z.coerce.number({ error: `${what} must be a number` }).finite().min(min, min > 0 ? `${what} must be more than 0` : `${what} cannot be less than 0`).max(max, `${what} is too large`));
export const zRef = (what, max = 60) => z.string({ error: what }).trim().min(1, what).max(max).transform(asciiDigits);
export const ITEM = `COALESCE(NULLIF(i.selection_name, ''), i.name) AS "itemName", i.unit`;
/** A record of the session's pharmacy, or of any for those who work in every one. */
export function mine(req, row, what) {
    if (!row || (row.locationId !== req.ctx.locationId && !can(req.ctx, "pharmacies.all")))
        throw notFound(what);
    return row;
}
export function itemExists(id, line) {
    if (!db().get("SELECT 1 FROM items WHERE id = ?", [id]))
        throw bad(line ? `Line ${line}: item not found` : "Item not found");
}
