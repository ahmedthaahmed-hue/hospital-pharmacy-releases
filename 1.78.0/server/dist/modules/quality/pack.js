// The quality records in the two reports that gather the period: the accreditation pack (records/routes.ts) and the
// month-end pack (reports/management.ts addMonthEndSection). Each part only while its feature is on.
import { db } from "../../db/index.js";
import { featureOn } from "../../core/feature-gate.js";
import { addMonthEndSection } from "../reports/management.js";
import { adrFigures } from "./adr.js";
import { errorFigures } from "./errors.js";
import { inspectionFigures } from "./inspections.js";
export function qualityPack(d, loc, from, to) {
    return {
        adr: featureOn("adr_reports") ? adrFigures(d, loc, from, to) : null,
        errors: featureOn("med_errors") ? errorFigures(d, loc, from, to) : null,
        inspections: featureOn("area_inspections") ? inspectionFigures(d, loc, from, to) : null,
    };
}
export const STAGE = { prescribing: "Prescribing", transcribing: "Transcribing", preparing: "Preparing", dispensing: "Dispensing", administration: "Giving to the patient",
    monitoring: "Monitoring", storage: "Storage", unknown: "Not known" };
const CAUSALITY = { definite: "Definite", probable: "Probable", possible: "Possible", doubtful: "Doubtful", none: "Not scored" };
const of = (ctx) => [db(), ctx.scope.all ? null : ctx.scope.loc, ctx.from, ctx.to];
const fraction = (pct) => (pct == null ? null : Math.round(pct * 10) / 1000);
addMonthEndSection({ key: "adr", feature: "adr_reports", after: "interventions", build: (ctx) => {
        const f = adrFigures(...of(ctx));
        return { key: "adr", title: "Side-effect reports", kpis: [
                { label: "Reports written", value: f.total, kind: "int" }, { label: "Serious", value: f.serious, kind: "int" }, { label: "Sent to the EDA", value: f.sent, kind: "int" },
                { label: "Prescriber told", value: fraction(f.prescriberToldShare), kind: "pct" },
            ], tables: [
                ...(f.medicines.length ? [{ title: "Suspected medicines", cols: [{ header: "Medicine", kind: "text" }, { header: "Reports", kind: "int" }, { header: "Serious", kind: "int" }], rows: f.medicines.map((m) => [m.name, m.n, m.serious]) }] : []),
                ...(f.total ? [{ title: "Likelihood (Naranjo)", cols: [{ header: "Likelihood", kind: "label" }, { header: "Reports", kind: "int" }], rows: f.causality.map((c) => [CAUSALITY[c.key] ?? c.key, c.n]) }] : []),
            ] };
    } });
addMonthEndSection({ key: "medErrors", feature: "med_errors", after: "interventions", build: (ctx) => {
        const f = errorFigures(...of(ctx));
        return { key: "medErrors", title: "Medication errors and near misses", kpis: [
                { label: "Reports of errors and near misses", value: f.errors, kind: "int" }, { label: "Reached the patient", value: f.reachedPatient, kind: "int" }, { label: "Near misses", value: f.nearMiss, kind: "int" },
                { label: "Near-miss share", value: fraction(f.nearMissShare), kind: "pct", note: "Of the errors where it is known" }, { label: "With harm (categories E to I)", value: f.harm, kind: "int" },
                { label: "Therapy problems", value: f.therapyProblems, kind: "int" }, { label: "Errors per 1000 dispensing movements", value: f.per1000, kind: "ratio" }, { label: "Still open", value: f.open, kind: "int" },
            ], tables: f.total ? [{ title: "By stage", cols: [{ header: "Stage", kind: "label" }, { header: "Reports", kind: "int" }], rows: f.stages.map((s) => [STAGE[s.key] ?? s.key, s.n]), total: ["Total", f.total] }] : [] };
    } });
addMonthEndSection({ key: "inspections", feature: "area_inspections", after: "fridges", build: (ctx) => {
        const f = inspectionFigures(...of(ctx));
        if (!f.areas)
            return null;
        return { key: "inspections", title: "Storage inspections", kpis: [
                { label: "Places inspected", value: f.inspected, kind: "int" }, { label: "Places to inspect", value: f.areas, kind: "int" }, { label: "Checks met", value: fraction(f.met), kind: "pct" },
                { label: "Corrective actions still open", value: f.open, kind: "int" },
            ], tables: [{ cols: [{ header: "Place", kind: "text" }, ...(ctx.scope.all ? [{ header: "Pharmacy", kind: "text" }] : []), { header: "Inspections", kind: "int" }, { header: "Last inspection", kind: "date" },
                        { header: "Checks met", kind: "pct" }, { header: "Not met", kind: "int" }, { header: "Still open", kind: "int" }],
                    rows: f.rows.map((r) => [r.name, ...(ctx.scope.all ? [r.pharmacy] : []), r.inspections, r.lastAt ? r.lastAt.slice(0, 10) : null, fraction(r.met), r.no, r.open]) }] };
    } });
