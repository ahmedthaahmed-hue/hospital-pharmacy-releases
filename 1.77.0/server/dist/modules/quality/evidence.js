// What the quality records show for GAHAR's medication standards (Records → GAHAR evidence, modules/gahar/evidence.ts).
// Counts only: no patient, no reporter and no text of a report goes into the binder.
import { addEvidence } from "../gahar/evidence.js";
import { adrFigures } from "./adr.js";
import { errorFigures } from "./errors.js";
import { inspectionFigures } from "./inspections.js";
import { STAGE } from "./pack.js";
const todo = (...x) => x.filter(([c]) => c).map(([, m]) => m.text);
const of = (c) => [c.d, c.loc, c.from, c.to];
const at = (c, col) => (c.loc == null ? "1=1" : `${col} = ${Number(c.loc)}`);
const count = (c, sql, p = []) => Number(c.d.get(sql, p).n);
const pct = (n) => (n == null ? "—" : `${n}%`);
addEvidence({ key: "adr", title: "Side-effect reports", feature: "adr_reports", shows: { "MMS.16": [3, 4, 5] }, link: "/records?tab=adr",
    build: (c) => {
        const f = adrFigures(...of(c));
        const period = `${at(c, "location_id")} AND reported_on >= ? AND reported_on <= ?`;
        const waiting = count(c, `SELECT COUNT(*) n FROM adr_reports WHERE ${period} AND sent_on IS NULL AND serious = 'yes'`, [c.from, c.to]);
        const noAction = count(c, `SELECT COUNT(*) n FROM adr_reports WHERE ${period} AND TRIM(COALESCE(action_taken, '')) = ''`, [c.from, c.to]);
        return { figures: [{ label: "Reports written", value: f.total }, { label: "Serious", value: f.serious }, { label: "Sent to the EDA", value: f.sent }, { label: "Prescriber told", value: f.prescriberTold }],
            todo: todo([!f.total, { text: "No side effect was reported in this period" }], [waiting > 0, { text: `Serious side effects not sent to the EDA yet: ${waiting}` }], [f.total > f.sent, { text: `Side-effect reports not sent yet: ${f.total - f.sent}` }], [f.total > f.prescriberTold, { text: `Side-effect reports that do not say the prescriber was told: ${f.total - f.prescriberTold}` }], [noAction > 0, { text: `Side-effect reports that do not say what was done: ${noAction}` }]),
            ...(f.medicines.length ? { table: { title: "Suspected medicines", columns: [{ title: "Medicine", data: true }, { title: "Reports", num: true }, { title: "Serious", num: true }],
                    rows: f.medicines.map((m) => [m.name, m.n, m.serious]) } } : {}) };
    } });
addEvidence({ key: "med_errors", title: "Medication errors and near misses", feature: "med_errors", shows: { "MMS.17": [2, 3] }, link: "/records?tab=errors",
    build: (c) => {
        const f = errorFigures(...of(c));
        return { figures: [{ label: "Reports of errors and near misses", value: f.errors }, { label: "Near misses", value: f.nearMiss }, { label: "Therapy problems", value: f.therapyProblems }, { label: "Studied and closed", value: f.closed }],
            todo: todo([!f.total, { text: "No error, near miss or therapy problem was reported in this period" }], [f.open > 0, { text: `Reports of errors not studied and closed yet: ${f.open}` }]),
            ...(f.total ? { table: { title: "By stage", columns: [{ title: "Stage" }, { title: "Reports", num: true }], rows: f.stages.map((s) => [STAGE[s.key] ?? s.key, s.n]) } } : {}) };
    } });
addEvidence({ key: "high_alert_errors", title: "Errors with high-alert medicines", feature: "med_errors", shows: { "MMS.06": [5] }, link: "/records?tab=errors",
    build: (c) => {
        const rows = c.d.all(`SELECT DISTINCT e.id, e.status FROM med_errors e JOIN med_error_items m ON m.error_id = e.id JOIN items i ON i.id = m.item_id
      WHERE i.high_alert = 1 AND ${at(c, "e.location_id")} AND e.occurred_on >= ? AND e.occurred_on <= ?`, [c.from, c.to]);
        const open = rows.filter((r) => r.status !== "closed").length;
        // none reported is an answer too: the errors as a whole are looked at under MMS.17
        return { figures: [{ label: "Reports with a high-alert medicine", value: rows.length }, { label: "Studied and closed", value: rows.length - open }],
            todo: todo([open > 0, { text: `Reports with a high-alert medicine not studied and closed yet: ${open}` }]) };
    } });
addEvidence({ key: "inspections", title: "Storage inspections", feature: "area_inspections", shows: { "MMS.04": [4] }, link: "/records?tab=inspections",
    build: (c) => {
        const f = inspectionFigures(...of(c));
        const end = c.to < c.today ? c.to : c.today;
        const age = (d) => (new Date(end).getTime() - new Date(d.slice(0, 10)).getTime()) / 86_400_000;
        const late = f.rows.filter((r) => !r.lastAt || age(r.lastAt) > r.every).length;
        return { figures: [{ label: "Places to inspect", value: f.areas }, { label: "Places inspected", value: f.inspected }, { label: "Checks met", value: pct(f.met) }, { label: "Corrective actions still open", value: f.open }],
            todo: todo([!f.areas, { text: "No place is set up for inspection (Records → Storage inspections)" }], [late > 0, { text: `Places overdue for their inspection, or never inspected: ${late}` }], [f.open > 0, { text: `Corrections from inspections still open: ${f.open}` }]),
            ...(f.areas ? { table: { title: "Storage inspections", columns: [{ title: "Place", data: true }, { title: "Pharmacy", data: true }, { title: "Inspections", num: true }, { title: "Last inspection", data: true }, { title: "Checks met", num: true }],
                    rows: f.rows.map((r) => [r.name, r.pharmacy, r.inspections, r.lastAt ? r.lastAt.slice(0, 10) : "—", pct(r.met)]) } } : {}) };
    } });
