import { z } from "zod";
import { db } from "../../db/index.js";
import { HttpError } from "../../lib/http.js";
import { accessOf } from "../../auth/access.js";
import { checkUserPassword } from "../../auth/passwords.js";
import { checkPin } from "../../auth/routes.js";
import { throttledCheck } from "../../lib/rate-limit.js";
import { settingBool } from "../../core/settings.js";
/**
 * The witness: a username and password, or (1.74) a badge and its PIN (the PIN goes in `password`, so a pharmacy PC's
 * queued copy drops it like a password: core/safety.ts scrubSafetyBody).
 */
export const zWitness = z.object({
    username: z.string().trim().max(100).nullish(),
    badge: z.string().trim().max(64).nullish(),
    password: z.string().max(200).nullish(),
}).nullish();
/** Whole sentences, so that each translates whole. */
const SIGNS = {
    count: "A witness signs the count: enter their username and password",
    waste: "A witness signs the waste: enter their username and password, or scan their badge and type their PIN",
    destroy: "A witness signs the destruction of controlled medicines: enter their username and password, or scan their badge and type their PIN",
    dispense: "A witness signs this controlled dispense: enter their username and password, or scan their badge and type their PIN",
    iv_check: "The person who checks the preparation enters their username and password, or scans their badge and types their PIN",
};
/**
 * Checks the witness and returns their user id. Work replayed from a pharmacy PC was signed there: its queued copy keeps
 * the username or badge only, the rest is checked again.
 */
export function witness(req, w, what = "count") {
    const replay = req.ctx.token === "replay";
    const badge = w?.badge?.trim().toUpperCase() || null;
    if (!w || (!w.username && !badge) || (!w.password && !replay))
        throw new HttpError(400, SIGNS[what], { code: "witness_required" });
    const cols = "id, password_hash, pin_hash, pin_failures, role, role_id, active, location_id";
    const u = badge
        ? db().get(`SELECT ${cols} FROM users WHERE badge_code = ?`, [badge])
        : db().get(`SELECT ${cols} FROM users WHERE username = ? COLLATE NOCASE`, [w.username ?? ""]);
    const wrong = badge ? "The witness's badge or PIN is wrong" : "The witness's username or password is wrong";
    if (!replay) {
        if (badge && !settingBool("auth.badge_login"))
            throw new HttpError(400, "Signing with a badge is turned off: the witness enters their username and password");
        const ok = badge
            ? throttledCheck("login", req.ip, "badge:" + badge, () => checkPin(u?.active ? u : undefined, w.password))
            : throttledCheck("login", req.ip, w.username, () => checkUserPassword(w.password, u?.active ? u.password_hash : null));
        if (!ok)
            throw new HttpError(400, wrong);
    }
    if (!u || !u.active)
        throw new HttpError(400, wrong);
    if (u.id === req.ctx.userId)
        throw new HttpError(400, "The witness must be another person");
    const perms = accessOf(u).perms;
    if (!perms.has("dispense") && !perms.has("records"))
        throw new HttpError(400, "The witness's role does not include dispensing or the records");
    if (u.location_id != null && u.location_id !== req.ctx.locationId && !perms.has("pharmacies.all"))
        throw new HttpError(400, "The witness works in another pharmacy");
    return u.id;
}
