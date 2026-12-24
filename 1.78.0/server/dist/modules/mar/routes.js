import { z } from "zod";
import { db } from "../../db/index.js";
import { bad, HttpError, notFound, parse, zDate, zId } from "../../lib/http.js";
import { addDays, now as clockNow, nowIso, parseLocal, slotKey, toLocalDate } from "../../lib/time.js";
import { anchorOf, endOf, isOnDemandDrip, isPrn, isSingleDose, medicalDay, medicalDayOf, planForWindow } from "../../core/schedule.js";
import { featureOn } from "../../core/feature-gate.js";
import { loadOrderRows, ordersWithSchedule, scheduleSettings, schedOf } from "../orders/view.js";
import { verificationMode } from "../clinical/schema.js";
import { assertLocalDepartment, patientInLocation, patientView, PATIENT_SELECT } from "../patients/scope.js";
import { reader } from "../quality/shared.js";
const F = "mar_sheet";
export const SHEET_DAYS = [1, 3, 7];
function sheetOf(d, p, from, days) {
    const s = scheduleSettings(d), windows = Array.from({ length: days }, (_, i) => medicalDayOf(toLocalDate(addDays(parseLocal(from), i)), s.dayStart));
    const first = windows[0].start, last = windows[days - 1].end;
    const rows = loadOrderRows(d, "o.patient_id = ? AND o.status <> 'stopped'", [p.id]);
    const abx = new Map(ordersWithSchedule(d, rows).map((v) => [v.id, v.stewardship?.state ?? null]));
    const unverified = verificationMode() !== "off";
    const timed = [], prn = [], infusions = [], leftOut = [];
    for (const r of rows) {
        const o = schedOf(r), end = endOf(o), anchor = anchorOf(o);
        const base = {
            orderId: r.id, item: r.item_tall_man || r.item_name, fullName: r.item_full_name, conc: [r.item_conc, r.item_conc_unit].filter(Boolean).join(" ") || null, unit: r.unit ?? null, highAlert: !!r.item_high_alert,
            dose: r.dose ?? null, drugAmount: r.drug_amount ?? null, bagVolumeMl: r.bag_volume_ml ?? null, dripRate: r.drip_rate ?? null, qtyPerDose: r.qty_per_dose, frequencyHours: r.frequency_hours ?? null, once: isSingleDose(o) && !isOnDemandDrip(o) && !isPrn(o),
            route: r.route ?? null, orderType: r.order_type, secItem: r.sec_item_name ?? null, notes: r.notes ?? null, startsAt: slotKey(anchor), endsAt: end ? slotKey(end) : null,
            unverified: unverified && r.verified_at == null, approval: abx.get(r.id) === "pending" || abx.get(r.id) === "refused" ? abx.get(r.id) : null,
        };
        const out = (why) => leftOut.push({ ...base, why });
        if (r.status === "hold") {
            out("hold");
            continue;
        }
        if (isPrn(o) || isOnDemandDrip(o)) {
            if (anchor > last) {
                out("not_started");
                continue;
            }
            if (end && end <= first) {
                out("ended");
                continue;
            }
            // the days it may be given on: it can start or end inside the sheet
            const on = windows.map((w) => anchor <= w.end && !(end && end <= w.start));
            if (isPrn(o))
                prn.push({ ...base, on, maxPerDay: r.prn_max_per_day ?? null, minHours: r.prn_min_hours ?? null, indication: r.prn_indication ?? null });
            else
                infusions.push({ ...base, on });
            continue;
        }
        const doses = windows.map((w) => planForWindow(o, w).slots.map(slotKey));
        if (doses.some((x) => x.length)) {
            timed.push({ ...base, doses });
            continue;
        }
        const why = planForWindow(o, windows[days - 1]).skip;
        out(why === "not_started" || anchor > last ? "not_started" : why === "ended" ? "ended" : "no_dose");
    }
    const allergies = featureOn("allergies") ? d.all("SELECT value, reaction, severity FROM patient_allergies WHERE patient_id = ? AND active = 1 ORDER BY severity = 'severe' DESC, id", [p.id]) : [];
    const v = patientView(p);
    return {
        patient: { id: v.id, name: v.name, department: v.department, bed: v.bed, age: v.age, dob: v.dob, sex: v.sex, weightKg: v.weightKg, weightAt: v.weightAt, notes: v.notes, unidentified: v.unidentified != null },
        /** none_recorded: nobody asked, or it was not written; nka: no known allergies */
        allergies: { state: !featureOn("allergies") ? "off" : allergies.length ? "has" : v.allergyStatus === "nka" ? "nka" : "none_recorded", list: allergies },
        timed, prn, infusions, leftOut,
    };
}
export default async function routes(app) {
    app.get("/", async (req) => {
        reader(req, F);
        const q = parse(z.object({ patientId: z.string().trim().max(30).optional(), departmentId: zId.optional(), from: zDate.optional(), days: z.coerce.number().refine((n) => SHEET_DAYS.includes(n), "Choose 1, 3 or 7 days").default(1) }), req.query);
        if (!q.patientId === !q.departmentId)
            throw bad("Choose a patient or a department");
        const d = db(), loc = req.ctx.locationId, s = scheduleSettings(d);
        const today = medicalDay(clockNow(), s.dayStart).label, from = q.from ?? today;
        if (from > toLocalDate(addDays(parseLocal(today), 31)))
            throw bad("Choose a day in the coming month");
        let patients, department = null;
        if (q.patientId) {
            const p = patientInLocation(d, q.patientId, loc);
            if (!p.active)
                throw new HttpError(409, "Patient is inactive — restore them first");
            patients = [p];
        }
        else {
            const dep = d.get("SELECT name, location_id FROM departments WHERE id = ?", [q.departmentId]);
            if (!dep || dep.location_id !== loc)
                throw notFound("Department");
            assertLocalDepartment(d, q.departmentId, loc);
            department = dep.name;
            patients = d.all(`${PATIENT_SELECT} WHERE p.active = 1 AND p.department_id = ? ORDER BY p.bed IS NULL, LENGTH(p.bed), p.bed, p.name`, [q.departmentId]);
        }
        const sheets = patients.map((p) => sheetOf(d, p, from, q.days)), any = (x) => x.timed.length + x.prn.length + x.infusions.length > 0;
        return {
            at: nowIso(), from, dayStart: s.dayStart, department,
            days: Array.from({ length: q.days }, (_, i) => { const w = medicalDayOf(toLocalDate(addDays(parseLocal(from), i)), s.dayStart); return { day: w.label, start: slotKey(w.start), end: slotKey(w.end) }; }),
            sheets: q.patientId ? sheets : sheets.filter(any),
            /** Patients of the department with nothing to give in these days: named, not printed. */
            empty: q.patientId ? [] : sheets.filter((x) => !any(x)).map((x) => ({ id: x.patient.id, name: x.patient.name, bed: x.patient.bed, leftOut: x.leftOut.length })),
        };
    });
}
