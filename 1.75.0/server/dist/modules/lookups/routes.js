import { fold, foldLike } from "../../lib/fold.js";
import { heldSql, tempBlockedSql } from "../../core/fefo.js";
import { db } from "../../db/index.js";
import { allSettings, withLogoVersion } from "../../core/settings.js";
import { featureStates } from "../../core/feature-gate.js";
import { now, toLocalDate } from "../../lib/time.js";
import { ON_FORMULARY } from "../items/routes.js";
/** Read-only reference data every screen needs, in one call (cached client-side). */
export default async function routes(app) {
    app.get("/", async (req) => {
        const d = db();
        // (the logo is served on its own, /api/auth/logo: here only which version it is, so a changed one is fetched again)
        const settings = withLogoVersion(allSettings());
        return {
            locations: d.all("SELECT id, name, active FROM locations ORDER BY id"),
            departments: d.all("SELECT id, name, location_id AS locationId, active FROM departments ORDER BY name"),
            routes: d.all("SELECT id, name FROM routes WHERE active=1 ORDER BY id"),
            frequencies: d.all("SELECT id, hours, description FROM frequencies ORDER BY hours"),
            doseTimes: d.all("SELECT id, time FROM dose_times ORDER BY time"),
            patientStatuses: d.all("SELECT id, name FROM patient_statuses ORDER BY id"),
            orderTypes: d.all("SELECT code, name, is_regular AS isRegular FROM order_types ORDER BY sort"),
            dispenseTypes: d.all("SELECT code, name FROM dispense_types"),
            settings,
            /** Which features are on (Admin → Features, core/features.ts). */
            features: featureStates(),
            currentLocationId: req.ctx.locationId,
            // the server's wall clock: clients show "now"/"today" in this time zone, corrected for their clock skew
            server: { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, now: Date.now() },
        };
    });
    /** Item search for comboboxes: by name, selection name, active ingredient, or code. */
    app.get("/items", async (req) => {
        const q = String(req.query.q ?? "").trim();
        const limit = Math.min(Math.max(Number(req.query.limit) || 30, 1), 200);
        const esc = q.replace(/[\\%_]/g, (m) => `\\${m}`); // % and _ typed by the user are literal ("Lidocaine 2%")
        const like = foldLike(q); // (1.67) spelling variants fold together (lib/fold.ts)
        return db().all(`SELECT i.id, i.name, i.selection_name AS selectionName, i.strength, i.strength_unit AS strengthUnit, i.unit, i.form,
              i.default_dose AS defaultDose, i.default_frequency AS defaultFrequency, i.default_route AS defaultRoute,
              i.default_notes AS defaultNotes, i.special,
              -- (1.67) real batches only: TEMP's placeholder quantity (often 1,000,000) read as stock on hand
              -- (1.73) to 3 decimals as stock is kept (a sum of 0.7 and 0.1 read 0.7999999999999999)
              (SELECT ROUND(COALESCE(SUM(b.qty),0), 3) FROM batches b WHERE b.item_id=i.id AND b.location_id=? AND b.qty>0 AND b.is_placeholder=0
                 AND (b.expiry_date IS NULL OR b.expiry_date >= ?) AND NOT ${heldSql("b")}) AS available,
              EXISTS (SELECT 1 FROM batches b WHERE b.item_id=i.id AND b.location_id=? AND b.qty>0 AND b.is_placeholder=1
                 AND NOT ${heldSql("b")} AND NOT ${tempBlockedSql("b")}) AS hasTemp,
              ${ON_FORMULARY} AS onFormulary   -- (1.75) 0: not on the approved formulary
       FROM items i WHERE i.active=1
         -- (1.54) never an item with no name (the old system's empty rows came in named by their code)
         AND TRIM(COALESCE(i.name, '')) <> '' AND i.name <> i.id AND (?='' OR hps_fold(i.name) LIKE ? ESCAPE '\\' OR hps_fold(i.selection_name) LIKE ? ESCAPE '\\'
         OR hps_fold(i.active_ingredient) LIKE ? ESCAPE '\\' OR hps_fold(i.id) LIKE ? ESCAPE '\\')
       ORDER BY CASE WHEN hps_fold(i.name) LIKE ? ESCAPE '\\' THEN 0 ELSE 1 END, i.name LIMIT ?`, [req.ctx.locationId, toLocalDate(now()), req.ctx.locationId, q, like, like, like, like, `${fold(q).replace(/[\\%_]/g, (m) => `\\${m}`)}%`, limit]);
    });
}
