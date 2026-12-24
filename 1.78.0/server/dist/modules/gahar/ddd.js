import { z } from "zod";
import { db } from "../../db/index.js";
import { audit, bad, can, notFound, parse, zDate, zNumber } from "../../lib/http.js";
import { addDays, now as clockNow, nowIso, parseLocal, toLocalDate } from "../../lib/time.js";
import { round3 } from "../../core/schedule.js";
import { featureOn } from "../../core/feature-gate.js";
import { buildVocab, formKind, shippedPack, splitInn, suggestItem } from "../../core/knowledge.js";
import { daysPresent, locationPatients, staysOf } from "../clinical/stays.js";
import { daysOfTherapy } from "../stewardship/dot.js";
import { catalogue, groupOf } from "./catalogue.js";
import { DDD_ROWS, DDD_SOURCE, dddRow, EXTRA_INGREDIENTS, sectionOf, TOTALS } from "./ddd-data.js";
import { allow } from "./gate.js";
let vocab = null;
function dddVocab() {
    if (!vocab) {
        const { pack } = shippedPack();
        const have = new Set(pack.content.ingredients.map((i) => i.inn));
        vocab = buildVocab(pack.content.groups, [...pack.content.ingredients, ...EXTRA_INGREDIENTS.filter((x) => !have.has(x.inn)).map((x) => ({ ...x, groups: [] }))]);
    }
    return vocab;
}
const WHO_INNS = new Set([...DDD_ROWS.map((r) => r.inn).filter(Boolean), "amphotericin b"]);
/** Text compared, with its numbers left alone (core/knowledge.ts foldName writes a doubled character once: 500 → 50). */
const plain = (s) => (s ?? "").normalize("NFKC").toLowerCase().replace(/[\u064B-\u065F\u0670\u0640]/g, "")
    .replace(/[أإآٱ]/g, "ا").replace(/ة/g, "ه").replace(/[ىی]/g, "ي").replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x660)).replace(/\s+/g, " ").trim();
const LOCAL = /كريم|مرهم|جل |بخاخ|قطره|العين|عين|الجلد|جلديه|الاذن|غسول|محلول موضعي|\b(cream|ointment|gel|eye|ear|topical|spray|drops)\b/;
const toG = [
    [/مليون|million|\bmu\b|\bmiu\b/, 1, "MU"],
    [/وحده|وحدات|\biu\b|\bunits?\b/, 1e-6, "MU"],
    [/مكجم|ميكرو|mcg|µg|μg/, 1e-6, "g"],
    [/مجم|ملجم|ملليجرام|مليجرام|\bmg\b/, 1e-3, "g"],
    [/جم|جرام|\bgm?\b|\bgram/, 1, "g"],
];
const num = (s) => { const n = Number(s.replace(",", ".")); return Number.isFinite(n) && n > 0 ? n : null; };
/** The strength as written: its number or numbers ("500/500"), and what they count. */
export function readStrength(strength, unit) {
    const s = plain(strength), u = plain(unit);
    if (!/\d/.test(s))
        return "no_strength";
    // "500 mg/5 ml", a unit per ml, a percentage: how much a bottle or ampoule holds is not said
    if (/%|\/\s*\d*[.,]?\d*\s*(مل|ml|لتر)/.test(`${s} ${u}`) || /(مل|ml)\b/.test(u))
        return "per_volume";
    const m = /^\D{0,3}(\d+(?:[.,]\d+)?)((?:\s*[/+]\s*\d+(?:[.,]\d+)?)*)\s*(.*)$/.exec(s);
    if (!m)
        return "no_strength";
    const parts = [m[1], ...m[2].split(/[/+]/).filter((x) => x.trim())].map((x) => num(x.trim()));
    if (parts.some((p) => p == null))
        return "no_strength";
    // the unit written with the number ("1 million") says more than the unit's own field
    const f = [m[3], u].map((t) => toG.find(([re]) => t && re.test(t))).find(Boolean);
    if (!f)
        return "no_strength";
    return { parts: parts.map((p) => p * f[1]), unit: f[2] };
}
/** What one dispensing unit of an item counts for: its WHO row and the amount of the ingredient in it. */
export function readItem(i, set) {
    const none = (unread, row = null, excluded = null) => ({ row, amount: null, how: null, unread, excluded, confirmed });
    const s = i.inn_confirmed_at && i.inn ? null : suggestItem(dddVocab(), i);
    const confirmed = !s;
    const inns = s ? (s.unknown.length || s.close || s.fromName ? [] : s.inns) : splitInn(i.inn);
    if (set && !set.counted)
        return none(null, null, "hospital");
    let row = dddRow(set?.ddd_row ?? null);
    if (!row) {
        const text = plain([i.form, i.unit, i.class, i.name].filter(Boolean).join(" ")) + " ";
        if (LOCAL.test(text))
            return none(null, null, "local");
        if (!inns.length)
            return none("no_ingredient");
        if (inns.includes("amphotericin b"))
            return none("choose_row");
        const mains = DDD_ROWS.filter((r) => r.inn && (r.partners ? inns.length === 2 && inns.includes(r.inn) && inns.some((x) => x !== r.inn && r.partners.includes(x)) : inns.length === 1 && inns[0] === r.inn));
        if (!mains.length)
            return none("no_ddd");
        const kind = formKind(i);
        if (!kind)
            return none("route");
        row = mains.find((r) => r.route === (kind === "oral" ? "O" : "P")) ?? null;
        if (!row)
            return none("no_ddd");
    }
    if (set?.amount)
        return { row, amount: set.amount, how: "typed", unread: null, excluded: null, confirmed };
    const u = plain(i.unit), f = plain(i.form);
    if (row.route === "O" && /شراب|معلق|نقط|syrup|susp|drops/.test(`${f} ${u}`))
        return none("liquid", row);
    if (/علبه|كرتونه|\bbox|\bpack/.test(u))
        return none("box", row);
    if (row.route === "O" ? !/قرص|اقراص|كبسول|كيس|اكياس|فوار|tab|cap|sachet/.test(u) : !/امبول|فيال|زجاج|كيس|سرنج|amp|vial|bottle|bag|syringe/.test(u))
        return none("unit", row);
    const st = readStrength(i.strength, i.strength_unit);
    if (typeof st === "string")
        return none(st, row);
    if (st.unit !== row.unit)
        return none("wrong_unit", row);
    const ok = (amount, how) => ({ row, amount: Math.round(amount * 1e9) / 1e9, how, unread: null, excluded: null, confirmed });
    const total = st.parts.reduce((n, p) => n + p, 0);
    if (row.whole)
        return ok(total, "strength");
    if (st.parts.length > 1) {
        // "500/125": in the order the ingredients are written
        const at = inns.indexOf(row.inn);
        return inns.length === st.parts.length && at >= 0 ? ok(st.parts[at], "part") : none("combination", row);
    }
    if (!row.partners)
        return ok(total, "strength");
    const main = TOTALS[row.id]?.[String(Math.round(total * 1e6) / 1e6)];
    return main ? ok(main, "total") : none("combination", row);
}
/** Whether an item belongs in this report at all: marked antimicrobial, or its ingredient is an antibiotic or antifungal. */
export function isAntimicrobial(i, r) {
    if (r.row || i.abx || i.abx_restricted)
        return true;
    const g = groupOf(i);
    if (g.key === "antivirals" || /^(J05|P01B)/.test(g.atc ?? ""))
        return false;
    const s = i.inn_confirmed_at && i.inn ? splitInn(i.inn) : suggestItem(dddVocab(), i).inns;
    return /^(J01|J02|D01)/.test(g.atc ?? "") || s.some((x) => WHO_INNS.has(x)) || /مضاد حيوي|antibiotic/i.test(i.class ?? "");
}
const r1 = (n) => Math.round((n + Number.EPSILON) * 10) / 10, r2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;
export function dddReport(d, loc, from, to, today, typedBedDays = null) {
    const patients = locationPatients(d, loc), stays = staysOf(d, patients);
    const pinfo = new Map(patients.map((p) => [p.id, p]));
    let bedDays = 0;
    const monthDays = new Map(), deptDays = new Map();
    for (let m = from.slice(0, 7); m <= to.slice(0, 7); m = toLocalDate(addDays(parseLocal(`${m}-28`), 7)).slice(0, 7))
        monthDays.set(m, 0);
    const present = new Map();
    for (const p of patients) {
        const days = daysPresent(stays.get(p.id) ?? [], from, to, today);
        bedDays += days.size;
        present.set(p.id, days);
        for (const x of days)
            monthDays.set(x.slice(0, 7), (monthDays.get(x.slice(0, 7)) ?? 0) + 1);
        if (days.size)
            deptDays.set(p.department ?? "—", (deptDays.get(p.department ?? "—") ?? 0) + days.size);
    }
    const settings = new Map(d.all("SELECT item_id, counted, ddd_row, amount FROM ddd_items").map((s) => [s.item_id, s]));
    const items = new Map(catalogue(d).map((i) => { const r = readItem(i, settings.get(i.id)); return [i.id, { i, r }]; }).filter(([, x]) => isAntimicrobial(x.i, x.r)));
    const given = d.all(`SELECT x.item_id, x.patient_id, substr(x.at, 1, 10) AS day, x.type = 'return' AS back, SUM(CASE WHEN x.type = 'return' THEN -x.qty ELSE x.qty END) AS q
     FROM dispenses x WHERE x.item_id IN (SELECT value FROM json_each(?)) AND x.patient_id IS NOT NULL AND x.at >= ? AND x.at < date(?, '+1 day')
     GROUP BY x.item_id, x.patient_id, substr(x.at, 1, 10), x.type = 'return'`, [JSON.stringify([...items.keys()]), from, to]);
    // outside the hospital's beds: walk-ins and carts, at this pharmacy
    const other = d.all(`SELECT x.item_id, SUM(CASE WHEN x.type = 'return' THEN -x.qty ELSE x.qty END) AS q FROM dispenses x
     WHERE x.item_id IN (SELECT value FROM json_each(?)) AND x.at >= ? AND x.at < date(?, '+1 day') ${loc == null ? "" : "AND x.location_id = ?"}
       AND (x.patient_id IS NULL OR x.patient_id NOT IN (SELECT id FROM patients)) GROUP BY x.item_id`, [JSON.stringify([...items.keys()]), from, to, ...(loc == null ? [] : [loc])]);
    const qtyOf = new Map();
    const zero = () => ({ antibacterials: 0, antifungals: 0, other: 0 });
    let outside = 0;
    const total = zero(), byMonth = new Map(), byDept = new Map();
    const byDrug = new Map();
    const put = (m, k, sec, n) => { const s = m.get(k) ?? m.set(k, zero()).get(k); s[sec] += n; };
    for (const g of given) {
        const p = pinfo.get(g.patient_id);
        if (!p)
            continue;
        const { i, r } = items.get(g.item_id);
        // a day with no stay on record has no bed-day to be divided by (a patient imported while in hospital, whose stay
        // begins with the import): apart. What came back after the discharge still counts back. With the hospital's own
        // bed-days those days are in the figure divided by, so it counts in the totals and by medicine.
        const inStay = g.back ? (stays.get(p.id) ?? []).some((x) => x.from.slice(0, 10) <= g.day) : present.get(p.id).has(g.day);
        if (!inStay) {
            if (r.row && r.amount)
                outside += (g.q * r.amount) / r.row.ddd;
            if (typedBedDays == null)
                continue;
        }
        qtyOf.set(g.item_id, (qtyOf.get(g.item_id) ?? 0) + g.q);
        if (!r.row || !r.amount)
            continue;
        const n = (g.q * r.amount) / r.row.ddd, sec = sectionOf(r.row.atc);
        total[sec] += n;
        if (inStay) {
            put(byMonth, g.day.slice(0, 7), sec, n);
            put(byDept, p.department ?? "—", sec, n);
        }
        // one drug, its tablets and injections on one line (oral metronidazole has another ATC code: a line of its own section)
        const k = `${r.row.name}|${sec}`;
        const x = byDrug.get(k) ?? byDrug.set(k, { name: r.row.name, atc: r.row.atc, section: sec, oral: 0, parenteral: 0, unconfirmed: false, agents: new Set() }).get(k);
        if (r.row.route === "O")
            x.oral += n;
        else
            x.parenteral += n;
        x.unconfirmed ||= !r.confirmed;
        x.agents.add(i.active_ingredient?.trim() || i.selection_name || i.name);
    }
    const bd = typedBedDays ?? bedDays;
    const per = (n, days) => (days > 0 ? r2((n / days) * 100) : null);
    const fig = (s, days) => Object.fromEntries(Object.entries(s).map(([k, n]) => [k, { ddd: r1(n), per100: per(n, days) }]));
    const dot = featureOn("stewardship") ? daysOfTherapy(d, loc, from, to, today) : null;
    const dotAgent = new Map(dot?.byAgent.map((a) => [a.key, a.dot])), dotDept = new Map(dot?.byDepartment.map((a) => [a.key, a]));
    const line = (i) => ({ itemId: i.id, name: i.name, strength: i.strength, strengthUnit: i.strength_unit, form: i.form, unit: i.unit });
    const used = [...items.values()].filter((x) => Math.abs(qtyOf.get(x.i.id) ?? 0) > 0.0005);
    return {
        from, to, all: loc == null, source: DDD_SOURCE, bedDays, typedBedDays, totals: fig(total, bd),
        drugs: [...byDrug.values()].map(({ agents, ...x }) => {
            const n = x.oral + x.parenteral, seen = [...agents].filter((a) => dotAgent.has(a));
            return { ...x, oral: r1(x.oral), parenteral: r1(x.parenteral), ddd: r1(n), per100: per(n, bd), dot: dot && seen.length ? seen.reduce((s, a) => s + dotAgent.get(a), 0) : null };
        }).sort((a, b) => a.section.localeCompare(b.section) || b.ddd - a.ddd || a.name.localeCompare(b.name)),
        months: [...monthDays].map(([month, days]) => ({ month, bedDays: days, ...fig(byMonth.get(month) ?? zero(), days) })),
        departments: [...new Set([...deptDays.keys(), ...byDept.keys()])].map((name) => ({ name, bedDays: deptDays.get(name) ?? 0, ...fig(byDept.get(name) ?? zero(), deptDays.get(name) ?? 0),
            dot: dot ? dotDept.get(name)?.dot ?? 0 : null, dotPer1000: dot ? dotDept.get(name)?.per1000 ?? null : null }))
            .sort((a, b) => (b.antibacterials.per100 ?? 0) - (a.antibacterials.per100 ?? 0) || a.name.localeCompare(b.name)),
        elsewhere: r1(other.reduce((n, o) => { const r = items.get(o.item_id).r; return n + (r.row && r.amount ? (o.q * r.amount) / r.row.ddd : 0); }, 0)),
        outsideStay: r1(outside),
        unread: used.filter((x) => x.r.unread).map((x) => ({ ...line(x.i), qty: round3(qtyOf.get(x.i.id)), why: x.r.unread })).sort((a, b) => b.qty - a.qty),
        readings: used.filter((x) => x.r.row && x.r.amount).map(({ i, r }) => ({ ...line(i), atc: r.row.atc, drug: r.row.name, route: r.row.route, amount: r.amount, amountUnit: r.row.unit, ddd: r.row.ddd, how: r.how,
            confirmed: r.confirmed, qty: round3(qtyOf.get(i.id)), ddds: r1((qtyOf.get(i.id) * r.amount) / r.row.ddd) })).sort((a, b) => a.drug.localeCompare(b.drug)),
        excluded: used.filter((x) => x.r.excluded).map((x) => ({ itemId: x.i.id, name: x.i.name, why: x.r.excluded, qty: round3(qtyOf.get(x.i.id)) })),
        dot: dot ? { dot: dot.dot, per1000: dot.per1000 } : null,
    };
}
export default async function ddd(app) {
    app.get("/ddd", async (req) => {
        allow(req, "ddd_report", "analytics", "reports");
        const q = parse(z.object({ from: zDate.optional(), to: zDate.optional(), all: z.coerce.number().optional(),
            bedDays: z.preprocess((v) => (v === "" ? undefined : v), zNumber(z.coerce.number({ error: "Bed-days must be a number" }).positive("Bed-days must be more than 0").max(10_000_000)).optional()) }), req.query);
        const today = toLocalDate(clockNow()), to = q.to ?? today, from = q.from ?? toLocalDate(addDays(parseLocal(to), -29));
        if (from > to)
            throw bad("The start of the period is after its end");
        if ((parseLocal(to).getTime() - parseLocal(from).getTime()) / 86_400_000 > 366)
            throw bad("Choose a period of a year at most");
        return dddReport(db(), q.all && can(req.ctx, "pharmacies.all") ? null : req.ctx.locationId, from, to, today, q.bedDays ?? null);
    });
    /** The WHO rows to choose from when an item is corrected. */
    app.get("/ddd/rows", async (req) => {
        allow(req, "ddd_report", "analytics", "reports", "items");
        return { source: DDD_SOURCE, rows: DDD_ROWS.map(({ id, atc, route, name, ddd, unit }) => ({ id, atc, route, name, ddd, unit })) };
    });
    app.get("/ddd/items/:id", async (req) => {
        allow(req, "ddd_report", "analytics", "reports", "items");
        const [i] = catalogue(db(), "id = ?", [String(req.params.id)]);
        if (!i)
            throw notFound("Item");
        const set = db().get("SELECT item_id, counted, ddd_row, amount FROM ddd_items WHERE item_id = ?", [i.id]);
        const r = readItem(i);
        return { itemId: i.id, name: i.name, strength: i.strength, strengthUnit: i.strength_unit, form: i.form, unit: i.unit,
            setting: set ? { counted: !!set.counted, row: set.ddd_row, amount: set.amount } : null, read: { row: r.row?.id ?? null, amount: r.amount, unread: r.unread, excluded: r.excluded } };
    });
    /** An item's own ingredient, route and amount per unit, or that it is not counted; all empty: as read again. */
    app.put("/ddd/items/:id", async (req) => {
        allow(req, "ddd_report", "items");
        const id = String(req.params.id);
        const b = parse(z.object({ counted: z.boolean().default(true), row: z.string().trim().max(20).nullish().transform((v) => v || null),
            amount: zNumber(z.coerce.number({ error: "The amount must be a number" }).positive("The amount must be more than 0").max(1000, "The amount is in grams (or million units): this is too large")).nullish().transform((v) => v ?? null) }), req.body);
        if (!db().get("SELECT 1 FROM items WHERE id = ?", [id]))
            throw notFound("Item");
        if (b.row && !dddRow(b.row))
            throw bad("Choose the drug from the WHO list");
        if (b.counted && !b.row && !b.amount)
            db().run("DELETE FROM ddd_items WHERE item_id = ?", [id]);
        else
            db().run(`INSERT INTO ddd_items(item_id, counted, ddd_row, amount, user_id, at) VALUES (?,?,?,?,?,?)
      ON CONFLICT(item_id) DO UPDATE SET counted = excluded.counted, ddd_row = excluded.ddd_row, amount = excluded.amount, user_id = excluded.user_id, at = excluded.at`, [id, b.counted ? 1 : 0, b.row, b.amount, req.ctx.userId, nowIso()]);
        audit(req, "ddd.item", "item", id, b);
        return { ok: true };
    });
}
