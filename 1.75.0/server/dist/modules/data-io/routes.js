import { z } from "zod";
import { db } from "../../db/index.js";
import { audit, HttpError, parse, requirePerm } from "../../lib/http.js";
import { featureOn, requireFeature } from "../../core/feature-gate.js";
import { verifyPassword } from "../../auth/passwords.js";
import { throttledCheck } from "../../lib/rate-limit.js";
import { nodeConfig } from "../../platform/node-config.js";
import { IMPORT_KINDS, IMPORT_KINDS_LIST, mapHeadings } from "./columns.js";
import { MAX_ROWS, runImport } from "./import.js";
import { exportAll } from "./export.js";
const zCell = z.union([z.string().max(1000, "A cell is longer than 1000 characters"), z.number(), z.null()]).transform((v) => (v == null ? "" : String(v)));
const Body = z.object({
    kind: z.enum(IMPORT_KINDS_LIST, { error: "Choose what to import" }),
    file: z.string().trim().max(200).nullish(),
    // the headings' row and the rows under it (blank rows included: the row numbers are the sheet's)
    rows: z.array(z.array(zCell).max(80, "The sheet has more than 80 columns")).min(1, "The sheet is empty").max(MAX_ROWS + 1000, `At most ${MAX_ROWS} rows in one import`),
    expect: z.object({ new: z.number().int(), update: z.number().int(), error: z.number().int() }).partial().nullish(),
});
/** The import's checks: the feature, its permission, the permission for the work itself, on the main server. */
function mayImport(req, kind, rows) {
    requireFeature("data_import");
    requirePerm(req, "admin.import");
    requirePerm(req, IMPORT_KINDS[kind].perm);
    if (nodeConfig().role === "pharmacy")
        throw new HttpError(409, "Import on the main server");
    // a price changes the item's cost in every pharmacy: purchasing's to set, as on Stock → Receive
    const head = rows.find((r) => r.some((v) => v.trim())) ?? [];
    const { at } = mapHeadings(IMPORT_KINDS[kind], head);
    if ((at.price !== undefined || at.cost !== undefined) && !req.ctx.perms.has("stock.purchase"))
        throw new HttpError(403, "Your role does not allow prices: take the price column out of the file, or ask someone with purchasing");
}
export default async function dataRoutes(app) {
    app.get("/kinds", async (req) => {
        if (!req.ctx.perms.has("admin.import") && !req.ctx.perms.has("admin.export"))
            throw new HttpError(403, "Your role does not allow importing or exporting data");
        return { kinds: IMPORT_KINDS_LIST.map((k) => ({ key: k, ...IMPORT_KINDS[k] })), maxRows: MAX_ROWS,
            import: featureOn("data_import"), export: featureOn("data_export") };
    });
    app.post("/import/preview", async (req) => {
        requirePerm(req, "admin.import");
        const b = parse(Body, req.body);
        mayImport(req, b.kind, b.rows);
        return runImport(req, b.kind, b.rows, false, { file: b.file ?? undefined });
    });
    app.post("/import", async (req) => {
        requirePerm(req, "admin.import");
        const b = parse(Body, req.body);
        mayImport(req, b.kind, b.rows);
        return runImport(req, b.kind, b.rows, true, { file: b.file ?? undefined, expect: b.expect ?? undefined });
    });
    app.post("/export", async (req, reply) => {
        requireFeature("data_export");
        requirePerm(req, "admin.export");
        // every patient leaves in this file: never from far away, from a phone, or from a pharmacy PC's partial copy
        if (req.ctx.remote)
            throw new HttpError(403, "The data cannot be exported from the owner's remote access");
        if (req.ctx.deviceId)
            throw new HttpError(403, "Export the data from a PC");
        if (nodeConfig().role === "pharmacy")
            throw new HttpError(409, "Export on the main server: a pharmacy PC holds only part of the data");
        const { password } = parse(z.object({ password: z.string({ error: "Enter your password" }).min(1, "Enter your password").max(200) }), req.body);
        const u = db().get("SELECT password_hash FROM users WHERE id = ?", [req.ctx.userId]);
        if (!throttledCheck("reauth", req.ip, req.ctx.username, () => !!u && verifyPassword(password, u.password_hash)))
            throw new HttpError(400, "Your password is wrong"); // (400, not 401: the screens read 401 as the session gone)
        const { zip, fileName, summary } = exportAll(req.ctx.displayName || req.ctx.username);
        audit(req, "data.export", "system", null, { file: fileName, size: zip.length, tables: summary.tables.length,
            rows: summary.tables.reduce((s, t) => s + t.rows, 0), leftOut: summary.leftOutColumns });
        return reply.header("content-type", "application/zip").header("content-length", zip.length)
            .header("cache-control", "no-store").header("content-disposition", `attachment; filename="${fileName}"`).send(zip);
    });
}
