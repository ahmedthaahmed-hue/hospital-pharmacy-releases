import { requireFeature } from "../../core/feature-gate.js";
import { can, requirePerm } from "../../lib/http.js";
/**
 * The start of each route here: the permission (any one of those named; none: every signed-in user), then the feature's
 * switch. Work replayed from a pharmacy PC, done while the feature was on there, is kept.
 */
export function allow(req, feature, ...perms) {
    if (perms.length && !perms.some((p) => can(req.ctx, p)))
        requirePerm(req, perms[0]);
    if (feature && req.ctx.token !== "replay")
        requireFeature(feature);
}
