import { round3 } from "../../core/schedule.js";
import { accreditationPack } from "../records/routes.js";
import { admissions } from "../medrec/routes.js";
import { daysOfTherapy } from "../stewardship/dot.js";
import { catalogue, isSupply } from "./catalogue.js";
import { narcoticBook } from "./book.js";
import { openStock } from "./destruction.js";
import { dddReport } from "./ddd.js";
import { formularyState, outNow } from "./formulary.js";
import { safetyLists, yearAfter } from "./lists.js";
import { addEvidence } from "./evidence.js";
const LONG = 60;
const table = (title, columns, rows, max = LONG) => ({ title, columns, rows: rows.slice(0, max), ...(rows.length > max ? { more: rows.length - max } : {}) });
/** The sentences whose condition holds. */
const todo = (...x) => x.filter(([c]) => c).map(([, m]) => m.text);
const inPeriod = (c, col) => `${col} >= '${c.from}' AND ${col} < date('${c.to}', '+1 day')`;
const at = (c, col) => (c.loc == null ? "1=1" : `${col} = ${Number(c.loc)}`);
const count = (d, sql) => Number(d.get(sql).n);
const locs = (c) => (c.loc != null ? [c.loc] : c.d.all("SELECT id FROM locations WHERE active = 1").map((l) => l.id));
const pct = (n) => (n == null ? "—" : `${n}%`);
const share = (n, of) => (of ? Math.round((n / of) * 1000) / 10 : null);
// the accreditation pack's figures, worked out once per binder
const packs = new WeakMap();
const pack = (c) => packs.get(c) ?? packs.set(c, accreditationPack(c.d, c.loc, c.from, c.to)).get(c);
addEvidence({ key: "stewardship", title: "Antimicrobial approvals and days of therapy", feature: "stewardship", shows: { "MMS.02": [4, 5] }, link: "/clinical?tab=stewardship",
    build: (c) => {
        const u = daysOfTherapy(c.d, c.loc, c.from, c.to, c.today), r = u.restricted;
        return {
            figures: [{ label: "Days of therapy per 1000 patient-days", value: u.per1000 ?? "—" }, { label: "Days of therapy", value: u.dot }, { label: "Patient-days", value: u.patientDays },
                { label: "Restricted antimicrobials: use approved", value: pct(r.approvedShare) }],
            todo: todo([!u.byAgent.length, { text: "No antimicrobial use is measured: mark the items that are antimicrobials (Clinical → Stewardship)" }], [r.pending > 0, { text: `Days of a restricted antimicrobial given while its approval waited: ${r.pending}` }]),
            table: u.byAgent.length ? table("Days of therapy by medicine", [{ title: "Medicine", data: true }, { title: "Days of therapy", num: true }, { title: "Per 1000 patient-days", num: true }, { title: "Patients", num: true }], u.byAgent.map((a) => [a.name, a.dot, a.per1000 ?? "—", a.patients]), 30) : undefined,
        };
    } });
addEvidence({ key: "ddd", title: "Antimicrobial consumption in defined daily doses", feature: "ddd_report", shows: { "MMS.02": [5] }, link: "/clinical?tab=ddd",
    build: (c) => {
        const r = dddReport(c.d, c.loc, c.from, c.to, c.today);
        return {
            figures: [{ label: "Antibacterials: DDDs per 100 bed-days", value: r.totals.antibacterials.per100 ?? "—" }, { label: "Antifungals: DDDs per 100 bed-days", value: r.totals.antifungals.per100 ?? "—" },
                { label: "Bed-days", value: r.bedDays }, { label: "Items that could not be counted", value: r.unread.length }],
            todo: todo([!r.bedDays, { text: "No patient was in hospital in the period, so there are no bed-days to divide by" }], 
            // (the same tenth as the screen's warning)
            [Math.abs(r.outsideStay) > 0.1 * (r.totals.antibacterials.ddd + r.totals.antifungals.ddd + r.totals.other.ddd + Math.abs(r.outsideStay)), { text: "Much was given on days with no stay on record, so the rate is too low: choose a later period" }], [r.unread.length > 0, { text: `Antimicrobials that could not be counted: ${r.unread.length}. Give their ingredient or strength (Clinical → Consumption (DDD))` }]),
            table: r.drugs.length ? table("Defined daily doses by medicine", [{ title: "Medicine" }, { title: "ATC" }, { title: "DDDs", num: true }, { title: "Per 100 bed-days", num: true }], r.drugs.map((x) => [x.name, x.atc, x.ddd, x.per100 ?? "—"])) : undefined,
        };
    } });
addEvidence({ key: "formulary", title: "Hospital formulary", feature: "formulary", shows: { "MMS.03": [2, 3, 5] }, link: "/records?tab=formulary",
    build: (c) => {
        const s = formularyState(c.d), m = s.missing;
        const ch = c.d.all(`SELECT c.kind, i.name, c.reason, v.version, v.approved_on FROM formulary_changes c JOIN items i ON i.id = c.item_id JOIN formulary_versions v ON v.id = c.version_id
      WHERE c.version_id > (SELECT MIN(id) FROM formulary_versions) AND ${inPeriod(c, "v.approved_on")} ORDER BY v.id DESC, c.kind, i.name`);
        return {
            figures: [{ label: "Version", value: s.latest?.version ?? "—", data: true }, { label: "Approved on", value: s.latest?.approvedOn ?? "—", data: true }, { label: "Approved by", value: s.latest?.approvedBy ?? "—", data: true },
                { label: "Medicines on the list", value: s.total }, { label: "Without indications", value: m.indications }, { label: "Without side effects", value: m.sideEffects }],
            todo: todo([!s.latest, { text: "No version of the formulary is approved yet" }], [!!s.latest && c.today > yearAfter(s.latest.approvedOn), { text: "The formulary was approved more than a year ago: review it and approve it again" }], [!!s.latest && m.indications + m.sideEffects > 0, { text: "Some medicines on the list have no indications or side effects written" }], [s.pending.length > 0 && !!s.latest, { text: `Additions and deletions waiting for the committee: ${s.pending.length}` }]),
            table: ch.length ? table("Added and taken off in the period", [{ title: "Version", data: true }, { title: "Approved on", data: true }, { title: "Change" }, { title: "Medicine", data: true }, { title: "Reason", data: true }], ch.map((x) => [x.version, x.approved_on, x.kind === "add" ? "Added" : "Taken off", x.name, x.reason])) : undefined,
        };
    } });
addEvidence({ key: "shortage", title: "Shortage notices", feature: "formulary", shows: { "MMS.03": [6] }, link: "/records?tab=formulary",
    build: (c) => {
        const notices = count(c.d, `SELECT COUNT(*) n FROM shortage_notices WHERE ${at(c, "location_id")} AND ${inPeriod(c, "at")}`);
        const out = locs(c).reduce((n, l) => n + outNow(c.d, l).length, 0);
        return { figures: [{ label: "Notices sent in the period", value: notices }, { label: "Out of stock now", value: out }],
            todo: todo([!notices && out > 0, { text: "Medicines are out of stock and no notice was sent in the period" }]) };
    } });
addEvidence({ key: "ven", title: "Vital, essential and non-essential medicines", feature: "ven", shows: { "MMS.03": [4] }, link: "/clinical?tab=abcven",
    build: (c) => {
        const meds = catalogue(c.d, "active = 1").filter((i) => !isSupply(i)), done = meds.filter((i) => i.ven).length;
        return { figures: [{ label: "Vital", value: meds.filter((i) => i.ven === "V").length }, { label: "Essential", value: meds.filter((i) => i.ven === "E").length },
                { label: "Non-essential", value: meds.filter((i) => i.ven === "N").length }, { label: "Not classed", value: meds.length - done }],
            todo: todo([done === 0, { text: "No medicine has a VEN class yet (Clinical → ABC × VEN)" }], [done > 0 && done < meds.length * 0.9, { text: "More than a tenth of the medicines have no VEN class" }]) };
    } });
addEvidence({ key: "fridges", title: "Fridge temperatures", feature: "fridges", shows: { "MMS.04": [1] }, link: "/records?tab=fridges",
    build: (c) => {
        const f = pack(c).fridges, low = f.filter((x) => x.compliance != null && x.compliance < 95);
        const noAction = count(c.d, `SELECT COUNT(*) n FROM fridge_readings r JOIN fridges f ON f.id = r.fridge_id WHERE ${at(c, "f.location_id")} AND r.out_of_range = 1 AND TRIM(COALESCE(r.action, '')) = '' AND ${inPeriod(c, "r.at")}`);
        return { figures: [{ label: "Fridges", value: f.length }, { label: "Readings taken", value: f.reduce((n, x) => n + x.readings, 0) }, { label: "Readings due", value: f.reduce((n, x) => n + x.expected, 0) },
                { label: "Out of range", value: f.reduce((n, x) => n + x.outOfRange, 0) }],
            todo: todo([!f.length, { text: "No fridge is set up (Records → Fridges)" }], [low.length > 0, { text: `Fridges with fewer than 95% of their readings: ${low.length}` }], [noAction > 0, { text: `Readings out of range with nothing written about what was done: ${noAction}` }]),
            table: f.length ? table("Fridge readings", [{ title: "Fridge", data: true }, { title: "Range" }, { title: "Readings", num: true }, { title: "Compliance", num: true }, { title: "Out of range", num: true }, { title: "Lowest / highest" }], f.map((x) => [x.name, `${x.minC}–${x.maxC} °C`, `${x.readings} / ${x.expected}`, pct(x.compliance), x.outOfRange, x.lowest == null ? "" : `${x.lowest} / ${x.highest} °C`])) : undefined };
    } });
addEvidence({ key: "carts", title: "Emergency carts", feature: "carts", shows: { "MMS.05": [2, 3, 4] }, link: "/records?tab=carts",
    build: (c) => {
        const rows = c.d.all(`SELECT c.id, c.name, l.name AS pharmacy, c.check_every_days AS every, c.created_at,
        (SELECT MAX(k.at) FROM cart_checks k WHERE k.cart_id = c.id AND k.at < date(?, '+1 day')) AS last,
        (SELECT k.status FROM cart_checks k WHERE k.cart_id = c.id AND k.at < date(?, '+1 day') ORDER BY k.at DESC, k.id DESC LIMIT 1) AS status,
        (SELECT COUNT(*) FROM cart_checks k WHERE k.cart_id = c.id AND ${inPeriod(c, "k.at")}) AS checks
      FROM carts c JOIN locations l ON l.id = c.location_id WHERE c.active = 1 AND ${at(c, "c.location_id")} ORDER BY l.name, c.name`, [c.to, c.to]);
        const end = c.to < c.today ? c.to : c.today;
        const age = (x) => (new Date(end).getTime() - new Date((x.last ?? x.created_at).slice(0, 10)).getTime()) / 86_400_000;
        const late = rows.filter((x) => age(x) > x.every), short = rows.filter((x) => x.status === "needs_restock");
        return { figures: [{ label: "Carts and ward cupboards", value: rows.length }, { label: "Checks in the period", value: rows.reduce((n, x) => n + x.checks, 0) }, { label: "Check overdue", value: late.length }, { label: "Left short at the last check", value: short.length }],
            todo: todo([!rows.length, { text: "No emergency cart is set up (Records → Emergency carts)" }], [late.length > 0, { text: `Carts and ward cupboards overdue for a check: ${late.length}` }], [short.length > 0, { text: `Carts and ward cupboards left short at their last check: ${short.length}` }]),
            table: rows.length ? table("Cart checks", [{ title: "Cart", data: true }, { title: "Pharmacy", data: true }, { title: "Checks", num: true }, { title: "Last check", data: true }], rows.map((x) => [x.name, x.pharmacy, x.checks, x.last ? x.last.slice(0, 10) : "—"])) : undefined };
    } });
const LIST_TEXT = { none: "The list has never been approved here", late: "The list was approved more than a year ago: review it and approve it again", empty: "No item is on the list yet (Safety → High-alert, look-alike and dose limits)" };
for (const list of ["high_alert", "lasa"])
    addEvidence({
        key: list, title: list === "high_alert" ? "High-alert medicines and concentrated electrolytes" : "Look-alike and sound-alike medicines", feature: "safety_lists",
        shows: list === "high_alert" ? { "MMS.06": [2] } : { "MMS.07": [2] }, link: `/safety?tab=lists&list=${list}`,
        build: (c) => {
            const s = safetyLists(c.d, c.today), a = list === "high_alert" ? s.highAlert.approval : s.lasa.approval, n = s.ids[list].length;
            const strength = (i) => { const n = (i.strength ?? "").trim(); return n && n !== "-" ? [n, i.strengthUnit].filter(Boolean).join(" ") : ""; };
            const rows = list === "high_alert"
                ? [...s.highAlert.concentrated.map((i) => [i.tallMan || i.name, i.ingredient, strength(i), "Concentrated electrolyte"]), ...s.highAlert.others.map((i) => [i.tallMan || i.name, i.ingredient, strength(i), "High alert"])]
                : [...s.lasa.groups.flatMap((g) => g.items.map((i) => [i.tallMan || i.name, i.ingredient, strength(i), g.name])), ...s.lasa.alone.map((i) => [i.tallMan || i.name, i.ingredient, strength(i), "—"])];
            return {
                figures: [{ label: "Items on the list", value: n }, ...(list === "high_alert" ? [{ label: "Concentrated electrolytes", value: s.highAlert.concentrated.length }] : [{ label: "Groups", value: s.lasa.groups.length }]),
                    { label: "Approved on", value: a?.approvedOn ?? "—", data: true }, { label: "Approved by", value: a?.approvedBy ?? "—", data: true }],
                todo: todo([!n, { text: LIST_TEXT.empty }], [n > 0 && !a, { text: LIST_TEXT.none }], [!!a?.overdue, { text: LIST_TEXT.late }], [!!a && a.added + a.removed > 0, { text: `Items added or taken off since the list was approved: ${a ? a.added + a.removed : 0}` }], [list === "high_alert" && s.suggested.length > 0, { text: `Injections that look like concentrated electrolytes, not decided yet: ${s.suggested.length} (Safety → Lists)` }]),
                table: rows.length ? table("The list", [{ title: "Medicine", data: true }, { title: "Active ingredient", data: true }, { title: "Strength", data: true }, list === "high_alert" ? { title: "Kind" } : { title: "Group", data: true }], rows, 200) : undefined,
            };
        }
    });
addEvidence({ key: "high_alert_checks", title: "High-alert warnings before dispensing", feature: "high_alert", shows: { "MMS.06": [3, 5] }, link: "/safety?tab=log",
    build: (c) => {
        const rows = c.d.all(`SELECT action, COUNT(*) n FROM safety_alerts WHERE kind = 'high_alert' AND ${at(c, "location_id")} AND ${inPeriod(c, "at")} GROUP BY action`);
        const n = (...a) => rows.filter((r) => a.includes(r.action)).reduce((s, r) => s + r.n, 0), marked = count(c.d, "SELECT COUNT(*) n FROM items WHERE active = 1 AND high_alert = 1");
        const on = c.d.get("SELECT value FROM settings WHERE key = 'safety.enabled'")?.value !== "0";
        return { figures: [{ label: "Items marked high-alert", value: marked }, { label: "Warnings shown in the period", value: n(...rows.map((r) => r.action)) }, { label: "Work stopped after a warning", value: n("cancelled") }],
            todo: todo([!marked, { text: "No item is marked high-alert, so no warning shows (Safety → High-alert, look-alike and dose limits)" }], [!on, { text: "The safety checks are switched off (Admin → Settings)" }]) };
    } });
addEvidence({ key: "recalls", title: "Recalls and quarantines", feature: "recalls", shows: { "MMS.08": [3] }, link: "/stock",
    build: (c) => {
        const r = pack(c).recalls;
        const open = c.d.get(`SELECT COUNT(*) AS n, COALESCE(SUM(q), 0) AS q FROM (SELECT h.id, (SELECT SUM(b.qty) FROM batches b WHERE b.item_id = h.item_id AND b.batch_no = h.batch_no COLLATE NOCASE AND ${at(c, "b.location_id")}) AS q
      FROM batch_holds h WHERE h.active = 1 AND h.kind = 'recall') WHERE q > 0.0005`);
        return { figures: [{ label: "Recalls and quarantines started", value: r.length }, { label: "Recalled batches still on the shelf", value: open.n }, { label: "Units", value: round3(open.q) }],
            todo: todo([open.n > 0, { text: `Recalled batches still on the shelf, on hold: ${open.n}. Return or destroy them` }]),
            table: r.length ? table("Recalls and quarantines started", [{ title: "Date", data: true }, { title: "Kind" }, { title: "Medicine", data: true }, { title: "Batch", data: true }, { title: "Reason", data: true }], r.map((x) => [String(x.at).slice(0, 10), x.kind === "recall" ? "Recall" : "Quarantine", x.itemName, x.batchNo, x.reason])) : undefined };
    } });
addEvidence({ key: "destruction", title: "Destruction of expired and damaged medicines", feature: "destruction_records", shows: { "MMS.08": [3, 4] }, link: "/records?tab=destruction",
    build: (c) => {
        const rows = c.d.all(`SELECT r.no, r.year, r.held_on, r.method, l.name AS pharmacy, (SELECT COUNT(*) FROM destruction_lines x WHERE x.record_id = r.id) AS lines FROM destruction_records r JOIN locations l ON l.id = r.location_id
      WHERE r.status = 'done' AND ${at(c, "r.location_id")} AND ${inPeriod(c, "r.held_on")} ORDER BY r.held_on DESC, r.id DESC`);
        const open = locs(c).flatMap((l) => openStock(c.d, l, c.today)), shelf = open.filter((o) => o.source === "shelf" && o.reason !== "damaged").length;
        return { figures: [{ label: "Records completed in the period", value: rows.length }, { label: "Batches waiting to be destroyed", value: open.length }, { label: "Expired or recalled, still on the shelf", value: shelf }],
            todo: todo([open.length > 0, { text: `Expired, damaged or recalled batches waiting to be destroyed: ${open.length}` }]),
            table: rows.length ? table("Destruction records", [{ title: "No.", data: true }, { title: "Date", data: true }, { title: "Pharmacy", data: true }, { title: "Batches", num: true }, { title: "Method", data: true }], rows.map((r) => [`${r.no}/${r.year}`, r.held_on, r.pharmacy, r.lines, r.method])) : undefined };
    } });
addEvidence({ key: "controlled", title: "Narcotic and psychotropic medicines", feature: "controlled", shows: { "MMS.09": [4] }, link: "/records?tab=controlled",
    build: (c) => {
        const p = pack(c).controlled, diff = p.reduce((n, x) => n + (x.discrepancies ?? 0), 0), counted = p.filter((x) => x.checks > 0).length;
        const books = locs(c).flatMap((l) => narcoticBook(c.d, l, c.from, c.to)), temp = books.filter((b) => b.tempGiven > 0).length;
        // those that were in the cupboard or moved
        const checked = new Set(p.filter((x) => x.checks > 0).map((x) => x.itemId)), uncounted = new Set(books.map((b) => b.itemId).filter((x) => !checked.has(x))).size;
        return { figures: [{ label: "Controlled medicines", value: p.length }, { label: "Counted with a witness in the period", value: counted }, { label: "Counts with a difference", value: diff }],
            todo: todo([!p.length, { text: "No item is marked narcotic or psychotropic (Records → Controlled medicines)" }], [uncounted > 0, { text: `Controlled medicines not counted with a witness in the period: ${uncounted}` }], [diff > 0, { text: `Counts that found a difference: ${diff}. Show what was done about each` }], [temp > 0, { text: `Controlled medicines given from temporary stock, which is in no balance: ${temp}` }]),
            table: books.length ? table("Received, given out and remaining", [{ title: "Medicine", data: true }, { title: "Kind" }, { title: "Opening", num: true }, { title: "In", num: true }, { title: "Out", num: true }, { title: "Closing", num: true }], books.map((b) => [b.name, b.controlled === "narcotic" ? "Narcotic" : "Psychotropic", b.opening, b.in, b.out, b.closing])) : undefined };
    } });
addEvidence({ key: "med_rec", title: "Medication reconciliation at admission", feature: "med_rec", shows: { "MMS.10": [3, 4, 5] }, link: "/clinical?tab=medrec",
    build: (c) => {
        const f = admissions(c.d, c.loc, c.from, c.to).figure;
        return { figures: [{ label: "Admissions", value: f.admissions }, { label: "Reconciled within 24 hours", value: pct(f.share) }, { label: "Reconciled later", value: f.late }, { label: "Not reconciled", value: f.notReconciled }],
            todo: todo([f.notReconciled > 0, { text: `Admissions not reconciled: ${f.notReconciled}` }], [f.share != null && f.share < 90, { text: "Fewer than 90% of admissions were reconciled within 24 hours" }]) };
    } });
addEvidence({ key: "orders", title: "How complete the orders are", shows: { "MMS.11": [3] }, link: "/",
    build: (c) => {
        const supplies = new Set(catalogue(c.d).filter(isSupply).map((i) => i.id));
        const rows = c.d.all(`SELECT o.item_id, o.dose, o.route, o.frequency_hours, o.drip_rate, o.duration_days, t.is_regular FROM medication_orders o JOIN patients p ON p.id = o.patient_id JOIN departments dp ON dp.id = p.department_id
      LEFT JOIN order_types t ON t.code = o.order_type WHERE ${at(c, "dp.location_id")} AND ${inPeriod(c, "o.created_at")}`).filter((o) => !supplies.has(o.item_id));
        const blank = (s) => !s?.trim() || s.trim() === "-";
        const dose = rows.filter((o) => blank(o.dose)).length, route = rows.filter((o) => blank(o.route)).length, freq = rows.filter((o) => o.is_regular && !o.frequency_hours && !o.drip_rate).length;
        const whole = rows.filter((o) => !blank(o.dose) && !blank(o.route) && !(o.is_regular && !o.frequency_hours && !o.drip_rate)).length;
        return { figures: [{ label: "Orders written in the period", value: rows.length }, { label: "With dose, route and frequency", value: pct(share(whole, rows.length)) }, { label: "No dose", value: dose }, { label: "No route", value: route }, { label: "No frequency", value: freq }],
            todo: todo([rows.length > 0 && whole < rows.length * 0.95, { text: `Orders with no dose, route or frequency written: ${rows.length - whole}` }]) };
    } });
addEvidence({ key: "interventions", title: "Pharmacists' interventions", feature: "interventions", shows: { "MMS.11": [5], "MMS.12": [5] }, link: "/records?tab=interventions",
    build: (c) => {
        const r = pack(c).interventions, n = (...o) => r.filter((x) => !o.length || o.includes(x.outcome)).reduce((s, x) => s + x.n, 0);
        return { figures: [{ label: "Interventions recorded", value: n() }, { label: "Accepted by the prescriber", value: n("accepted", "modified") }, { label: "Not accepted", value: n("rejected") }, { label: "Waiting for an answer", value: n("pending") }],
            todo: todo([!n(), { text: "No intervention was recorded in the period" }]) };
    } });
addEvidence({ key: "verification", title: "Orders checked by a second pharmacist", feature: "order_verification", shows: { "MMS.12": [3] }, link: "/clinical?tab=verify",
    build: (c) => {
        const r = c.d.get(`SELECT COUNT(*) AS n, SUM(CASE WHEN o.verified_at IS NOT NULL THEN 1 ELSE 0 END) AS done, SUM(CASE WHEN o.verified_at IS NULL AND o.status <> 'stopped' AND p.active = 1 THEN 1 ELSE 0 END) AS waiting
      FROM medication_orders o JOIN patients p ON p.id = o.patient_id JOIN departments dp ON dp.id = p.department_id WHERE ${at(c, "dp.location_id")} AND ${inPeriod(c, "o.created_at")}`);
        return { figures: [{ label: "Orders written in the period", value: r.n }, { label: "Checked", value: pct(share(r.done ?? 0, r.n)) }, { label: "Waiting for a check now", value: r.waiting ?? 0 }],
            todo: todo([(r.waiting ?? 0) > 0, { text: `Orders waiting for a second pharmacist: ${r.waiting}` }]) };
    } });
addEvidence({ key: "safety_checks", title: "Automatic safety checks of orders", feature: "alert_log", shows: { "MMS.12": [3] }, link: "/safety?tab=log",
    build: (c) => {
        const s = pack(c).safety;
        const n = (...a) => s.filter((x) => !a.length || a.includes(x.action)).reduce((t, x) => t + x.n, 0);
        const none = count(c.d, `SELECT COUNT(*) n FROM safety_alerts WHERE ${at(c, "location_id")} AND ${inPeriod(c, "at")} AND action = 'overridden' AND TRIM(COALESCE(reason, '')) = ''`);
        return { figures: [{ label: "Warnings recorded in the period", value: n() }, { label: "Work stopped after a warning", value: n("cancelled") }, { label: "Went ahead with a reason", value: n("overridden") }],
            todo: todo([none > 0, { text: `Warnings passed with no reason written: ${none}` }]) };
    } });
addEvidence({ key: "dispensing", title: "Dispensing recorded in the system", shows: { "MMS.14": [2] }, link: "/reports",
    build: (c) => {
        const r = c.d.get(`SELECT COUNT(*) AS n, COUNT(DISTINCT patient_id) AS patients, COUNT(DISTINCT item_id) AS items FROM dispenses WHERE type <> 'return' AND ${at(c, "location_id")} AND ${inPeriod(c, "at")}`);
        return { figures: [{ label: "Dispenses in the period", value: r.n }, { label: "Patients", value: r.patients }, { label: "Different items", value: r.items }],
            todo: todo([!r.n, { text: "Nothing was dispensed in the period" }]) };
    } });
