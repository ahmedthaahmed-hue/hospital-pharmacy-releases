import { can, HttpError, requirePerm } from "../../lib/http.js";
import { requireFeature } from "../../core/feature-gate.js";
import { nodeConfig } from "../../platform/node-config.js";
import { CLINICAL_PERMS, isReplay } from "../quality/shared.js";
/** The daily work of a pharmacy, its store included: whoever does any of it hands over and does the tasks (web: pages/desk/shared.tsx). */
export const DESK_PERMS = [...CLINICAL_PERMS, "stock.receive", "stock.adjust", "stock.transfer"];
export const isDesk = (req) => DESK_PERMS.some((p) => can(req.ctx, p));
/** The permission first, then the switch (work replayed from a pharmacy PC, done while it was on there, is kept). */
export function on(req, key) { if (!isReplay(req))
    requireFeature(key); }
export function desk(req, key) {
    if (!isDesk(req))
        throw new HttpError(403, "This is for those who do the pharmacy's daily work");
    on(req, key);
}
export function setup(req, key) { requirePerm(req, "records.setup"); on(req, key); }
/** Writing the hospital's policies: one place decides the version numbers and holds the files, the main server. */
export function mainServerOnly() {
    if (nodeConfig().role === "pharmacy")
        throw new HttpError(409, "Policies are written on the main server; this PC gets them from it, and confirming that you read one works here", { code: "main_server_only" });
}
export const userName = (d, id) => (id ? d.get("SELECT display_name n FROM users WHERE id = ?", [id])?.n ?? null : null);
/** One name per id, for a list. */
export const userNames = (d) => new Map(d.all("SELECT id, display_name n FROM users").map((u) => [u.id, u.n]));
