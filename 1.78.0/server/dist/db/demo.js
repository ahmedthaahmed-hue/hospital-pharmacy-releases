// The demo hospital: the repository's made-up data (db/pharmacy_demo.sqlite) made ready for people to try the system.
// A main server set up with "Demo data" gets, after the usual import (first-run.ts):
//   - its dates moved so the data is current: orders running, doses due today, history up to yesterday, batches
//     expiring at the same distance from today as when the demo was made;
//   - real stock in every pharmacy with patients (received like any delivery, with its stock movement), and the
//     demo's Rx and order templates in each of them;
//   - months of work for the analytics and reports (addDemoActivity): dispensing, returns, weekly deliveries and
//     write-offs, all moving real stock, so stock value, waste and stock-outs have a history;
//   - demo staff accounts to sign in with, one per role below the owner (DEMO_USERS, password DEMO_PASSWORD);
//   - the demo flag (setting system.demo), which shows a "Demo" ribbon on every screen and on its pharmacy PCs.
// Everything here only ever runs on demo data: first-run.ts calls it for the demo choice, dev-activity.ts for development.
import { addDemoAccreditation, removeDemoAccreditation } from "../modules/gahar/demo.js";
import { checkPinHash, hashPassword, hashShort, verifyPassword } from "../auth/passwords.js";
import { BUILTIN_ROLES, levelFor } from "../core/permissions.js";
import { checkDigit } from "../core/gs1.js";
import { createRequest, issue } from "../modules/transfers/service.js";
import { nowIso, toLocalDate, toLocalIso, addDays, parseLocal } from "../lib/time.js";
import { available, dispenseFEFO, returnToStock } from "../core/fefo.js";
import { round3 } from "../core/schedule.js";
import { withClock } from "../platform/clock.js";
import { addDemoQuality, removeDemoPlaces } from "../modules/quality/demo.js";
import { addDemoDesk, removeDemoPolicies } from "../modules/desk/demo.js";
import * as S from "../modules/stock/service.js";
/** Rows written by addDemoActivity carry this in dispenses.notes. */
export const DEMO_TAG = "demo-activity";
const TAG = DEMO_TAG;
export const DEMO_PASSWORD = "demo1234";
export const DEMO_USERS = [
    { username: "manager", name: "مدير الصيدلية (تجريبي)", role: "manager" },
    { username: "senior", name: "صيدلي أول (تجريبي)", role: "senior" },
    { username: "pharm", name: "صيدلي (تجريبي)", role: "pharmacist" },
    { username: "view", name: "مراجع (تجريبي)", role: "viewer" },
];
/** True on a server (or its pharmacy PCs) that runs the demo hospital. */
export function isDemo(db) {
    try {
        return db().get("SELECT value FROM settings WHERE key = 'system.demo'")?.value === "1";
    }
    catch {
        return false;
    } // no database open yet: certainly not a demo
}
// dates written as 'YYYY-MM-DDTHH:MM:SS' / 'YYYY-MM-DD' (other forms, e.g. the import's own UTC stamps, are left alone)
const DATETIMES = [["patients", "created_at"], ["patients", "updated_at"], ["batches", "created_at"],
    ["medication_orders", "created_at"], ["medication_orders", "updated_at"], ["medication_orders", "next_dispense_at"],
    ["dispenses", "at"], ["walkin_tickets", "created_at"], ["walkin_tickets", "dispensed_at"], ["walkin_lines", "created_at"],
    // (1.78) a patient's creatinine date follows its result (modules/labs/schema.ts), so it is not moved on its own below
    ["lab_results", "taken_at"], ["chat_messages", "created_at"]];
const DATES = [["medication_orders", "start_date"], ["batches", "expiry_date"]];
/**
 * Move every date of the demo data by whole days so that its last dispensing day becomes yesterday: orders are running,
 * today's doses are still to be dispensed. Batches without a real expiry (9999/2099 placeholders) keep theirs.
 * Returns the number of days moved.
 */
export function bringDemoToToday(db, now = new Date()) {
    const last = db.get("SELECT MAX(substr(at, 1, 10)) AS d FROM dispenses WHERE notes IS NOT ?", [TAG])?.d;
    if (!last)
        return 0;
    const shift = Math.round((parseLocal(toLocalDate(addDays(now, -1))).getTime() - parseLocal(last).getTime()) / 86_400_000);
    if (!shift)
        return 0;
    const by = `${shift >= 0 ? "+" : ""}${shift} days`;
    db.tx(() => {
        for (const [t, c] of DATETIMES)
            db.run(`UPDATE ${t} SET ${c} = strftime('%Y-%m-%dT%H:%M:%S', ${c}, ?) WHERE ${c} GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]'`, [by]);
        for (const [t, c] of DATES)
            db.run(`UPDATE ${t} SET ${c} = date(${c}, ?) WHERE ${c} GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]' AND ${c} < '2090-01-01'`, [by]);
    });
    return shift;
}
/**
 * Orders that had ended by the day the demo was made are started again a few days ago (each by its own number of
 * days, within its duration), so every patient has treatment running and doses due today.
 */
export function restartEndedOrders(db, now = new Date()) {
    const today = toLocalDate(now);
    return db.run(`UPDATE medication_orders SET start_date = date(?, '-' || (id % CAST(duration_days AS INTEGER)) || ' days')
     WHERE status = 'active' AND CAST(duration_days AS INTEGER) > 0 AND date(start_date, '+' || CAST(duration_days AS INTEGER) || ' days') <= ?`, [today, today]).changes;
}
/** The pharmacy with the most active patients: where the demo staff work. */
const busiestPharmacy = (db) => db.get(`SELECT l.id FROM locations l LEFT JOIN departments d ON d.location_id = l.id LEFT JOIN patients p ON p.department_id = d.id AND p.active = 1
   WHERE l.active = 1 GROUP BY l.id ORDER BY COUNT(p.id) DESC, l.id LIMIT 1`)?.id ?? null;
/**
 * The demo staff accounts (kept as they are when the name is taken, e.g. by the admin), working in the busiest
 * pharmacy; an admin without a home pharmacy opens there too.
 */
export function addDemoUsers(db) {
    const home = busiestPharmacy(db);
    const hash = hashPassword(DEMO_PASSWORD);
    for (const u of DEMO_USERS) {
        const r = BUILTIN_ROLES.find((x) => x.key === u.role);
        const roleId = db.get("SELECT id FROM roles WHERE key = ?", [u.role])?.id ?? null;
        db.run(`INSERT INTO users(username,display_name,password_hash,role,role_id,location_id,must_change_password,created_at) VALUES (?,?,?,?,?,?,0,?)
            ON CONFLICT(username) DO NOTHING`, [u.username, u.name, hash, levelFor(r.permissions), roleId, home, nowIso()]);
    }
    if (home)
        db.run("UPDATE users SET location_id = ? WHERE role = 'admin' AND location_id IS NULL", [home]);
}
/**
 * Real (non-TEMP) stock in every pharmacy that has patients, for the items its orders and the templates use and that it
 * has none of: received today as batch DEMO-<n>, with a spread of quantities and expiry dates so the stock screens
 * have something to show (a few low, a few expiring within weeks, one already expired). Written like a receipt: each
 * batch gets its 'receive' movement. Returns the number of batches.
 */
export function stockDemoPharmacies(db, now = new Date()) {
    const today = toLocalDate(now), at = toLocalIso(now);
    const pharmacies = db.all(`SELECT DISTINCT d.location_id AS id FROM patients p JOIN departments d ON d.id = p.department_id WHERE p.active = 1 AND d.location_id IS NOT NULL`);
    let n = 0;
    db.tx(() => {
        for (const { id: loc } of pharmacies) {
            const items = db.all(`SELECT DISTINCT item_id AS itemId FROM (
           SELECT o.item_id FROM medication_orders o JOIN patients p ON p.id = o.patient_id JOIN departments d ON d.id = p.department_id
            WHERE d.location_id = ? AND o.status = 'active'
           UNION SELECT item_id FROM rx_template_lines UNION SELECT item_id FROM order_template_lines)
         WHERE item_id NOT IN (SELECT item_id FROM batches WHERE location_id = ? AND is_placeholder = 0 AND qty > 0)
           AND item_id IN (SELECT id FROM items WHERE active = 1)
         ORDER BY item_id`, [loc, loc]);
            items.forEach(({ itemId }, i) => {
                const k = (i * 7919 + loc * 104729) % 100; // a fixed spread, the same on every install
                const qty = k < 8 ? 2 + (k % 6) : 20 + ((k * 37) % 380); // ~8 % low
                const days = k === 50 ? -10 : k % 10 === 3 ? 10 + k : 180 + k * 6; // one expired, ~10 % within weeks
                const expiry = toLocalDate(addDays(parseLocal(today), days));
                const b = db.run("INSERT INTO batches(item_id,location_id,batch_no,expiry_date,qty,is_placeholder,created_at) VALUES (?,?,?,?,?,0,?)", [itemId, loc, `DEMO-${loc}${String(i + 1).padStart(3, "0")}`, expiry, qty, at]).lastId;
                db.run("INSERT INTO stock_movements(at,batch_id,kind,qty_delta,note) VALUES (?,?,'receive',?,'demo stock')", [at, b, qty]);
                n++;
            });
        }
    });
    return n;
}
/** Template names in the demo data that were the old system's tests, not real templates. */
const TEST_NAMES = new Set(["6", "99", "101", "basic", "aa", "aaa", "sss", "ااا", "delete", "تجربة"]);
/**
 * The demo's Rx and order templates all belong to one pharmacy: every other pharmacy with patients and none of its own
 * gets a copy of the real-looking ones (active, two lines or more), so walk-ins and orders can be tried anywhere.
 */
export function shareDemoTemplates(db) {
    const cols = (t) => db.all(`PRAGMA table_info(${t})`).map((c) => c.name).filter((c) => c !== "id" && c !== "template_id").join(", ");
    const pharmacies = db.all(`SELECT DISTINCT d.location_id AS id FROM patients p JOIN departments d ON d.id = p.department_id WHERE p.active = 1 AND d.location_id IS NOT NULL`);
    let n = 0;
    db.tx(() => {
        for (const [head, lines] of [["rx_templates", "rx_template_lines"], ["order_templates", "order_template_lines"]]) {
            const keep = db.all(`SELECT t.id, t.name FROM ${head} t WHERE t.active = 1 AND (SELECT COUNT(*) FROM ${lines} l WHERE l.template_id = t.id) >= 2 ORDER BY t.id`)
                .filter((t) => !TEST_NAMES.has(t.name.trim().toLowerCase()));
            const c = cols(lines);
            for (const { id: loc } of pharmacies) {
                if (db.get(`SELECT 1 FROM ${head} WHERE location_id = ? AND active = 1`, [loc]))
                    continue;
                for (const t of keep) {
                    const copy = db.run(`INSERT INTO ${head}(name, location_id, active) VALUES (?, ?, 1)`, [t.name, loc]).lastId;
                    db.run(`INSERT INTO ${lines}(template_id, ${c}) SELECT ?, ${c} FROM ${lines} WHERE template_id = ? ORDER BY id`, [copy, t.id]);
                    n++;
                }
            }
        }
        // the test templates are not offered anywhere
        for (const head of ["rx_templates", "order_templates"])
            for (const name of TEST_NAMES)
                db.run(`UPDATE ${head} SET active = 0 WHERE lower(trim(name)) = ?`, [name]);
    });
    return n;
}
/** First names for the made-up patients (the demo's own, and more like them); the female ones tell addDemoSafety the sex. */
export const FEMALE_FIRST = ["آية", "هدى", "ريم", "نور", "فاطمة", "سارة", "سلمى", "مريم", "منى", "نورا", "ياسمين", "دينا",
    "رنا", "أسماء", "هبة", "شيماء", "إيمان", "ندى", "مروة", "رحاب", "سماح", "عبير", "نهى", "دعاء"];
const MALE_FIRST = ["أحمد", "محمد", "محمود", "مصطفى", "علي", "حسن", "إبراهيم", "يوسف", "عمر", "خالد", "طارق", "كريم",
    "عمرو", "حسام", "وليد", "شريف", "هشام", "ياسر", "سامح", "أيمن", "إسلام", "مينا", "بيتر", "رامي"];
const LAST_NAMES = ["فتحي", "كمال", "سالم", "حامد", "جمال", "فؤاد", "عبد الله", "رمضان", "شوقي", "منصور", "عادل", "سمير",
    "الشافعي", "عبد الرحمن", "السيد", "حسين", "إسماعيل", "عزت", "نصر", "صبري", "عثمان", "رشاد", "توفيق", "زكي", "شاكر", "مرسي"];
/** Patients per pharmacy the demo is filled up to (pharmacies with departments). */
export const DEMO_PATIENTS_PER_PHARMACY = 30;
/**
 * More patients for the demo (release 1.17): every pharmacy with departments is filled up to
 * DEMO_PATIENTS_PER_PHARMACY active patients. Each new one is a made-up patient — a first and a last name mixed from
 * the demo's own names (and more like them), "مريض تجريبي" in front like the others — modelled on one of the demo's
 * patients: their age band (birth date moved by up to a year), diagnosis and running orders (copied, with the dates
 * the demo has today), placed in the busier departments of the pharmacy. IDs 90005nnnn, so everything that works on the
 * demo's synthetic patients (IDs 9000…) includes them. Deterministic; adds nothing when the pharmacies are full.
 */
export function addDemoPatients(db, now = new Date()) {
    let s = 20261018 >>> 0;
    const rnd = () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    const cols = (t) => db.all(`PRAGMA table_info(${t})`).map((c) => c.name);
    const sources = db.all(`SELECT p.* FROM patients p WHERE p.id LIKE '9000%' AND p.active = 1
       AND EXISTS (SELECT 1 FROM medication_orders o WHERE o.patient_id = p.id AND o.status = 'active') ORDER BY p.id`);
    if (!sources.length)
        return 0;
    // the names: the demo's own first and last names, mixed with more like them; never one already used
    const own = sources.map((p) => String(p.name).replace("مريض تجريبي", "").trim().split(/\s+/));
    const firsts = [...new Set([...own.map((w) => w[0]).filter((f) => FEMALE_FIRST.includes(f) || MALE_FIRST.includes(f)), ...MALE_FIRST, ...FEMALE_FIRST])];
    const lasts = [...new Set([...own.map((w) => w.slice(1).join(" ")).filter(Boolean), ...LAST_NAMES])];
    const used = new Set(db.all("SELECT name FROM patients").map((r) => r.name));
    const nameFor = () => {
        for (let tries = 0; tries < 200; tries++) {
            const n = `مريض تجريبي ${firsts[Math.floor(rnd() * firsts.length)]} ${lasts[Math.floor(rnd() * lasts.length)]}`;
            if (!used.has(n)) {
                used.add(n);
                return n;
            }
        }
        return null;
    };
    const pCols = cols("patients"), oCols = cols("medication_orders").filter((c) => c !== "id"), aCols = cols("patient_allergies").filter((c) => c !== "id");
    const pharmacies = db.all(`SELECT l.id, (SELECT COUNT(*) FROM patients p JOIN departments d ON d.id = p.department_id WHERE d.location_id = l.id AND p.active = 1) AS n
     FROM locations l WHERE l.active = 1 AND EXISTS (SELECT 1 FROM departments d WHERE d.location_id = l.id AND d.active = 1) ORDER BY l.id`);
    let next = (db.get("SELECT MAX(CAST(substr(id, 6) AS INTEGER)) AS n FROM patients WHERE id LIKE '90005%' AND length(id) = 9")?.n ?? 0) + 1;
    const at = toLocalIso(now);
    let added = 0;
    db.tx(() => {
        for (const ph of pharmacies) {
            // the pharmacy's busier departments first (those with patients), then the rest; at most ten of them
            const depts = db.all(`SELECT d.id FROM departments d LEFT JOIN patients p ON p.department_id = d.id AND p.active = 1
         WHERE d.location_id = ? AND d.active = 1 GROUP BY d.id ORDER BY COUNT(p.id) DESC, d.id LIMIT 10`, [ph.id]).map((r) => r.id);
            for (let k = ph.n; k < DEMO_PATIENTS_PER_PHARMACY && next < 10000; k++) {
                const name = nameFor();
                if (!name)
                    return;
                const src = sources[Math.floor(rnd() * sources.length)];
                const id = `90005${String(next++).padStart(4, "0")}`;
                const dob = src.dob ? toLocalDate(addDays(parseLocal(String(src.dob).slice(0, 10)), Math.round((rnd() - 0.5) * 365))) : null;
                const row = { ...src, id, name, dob, department_id: depts[k % depts.length],
                    created_at: toLocalIso(addDays(now, -Math.floor(rnd() * 12))), updated_at: at };
                db.run(`INSERT INTO patients(${pCols.join(",")}) VALUES (${pCols.map(() => "?").join(",")})`, pCols.map((c) => row[c] ?? null));
                db.run(`INSERT INTO medication_orders(${oCols.join(",")}) SELECT ${oCols.map((c) => (c === "patient_id" ? "?" : c)).join(",")}
                FROM medication_orders WHERE patient_id = ? AND status = 'active' ORDER BY id`, [id, src.id]);
                db.run(`INSERT INTO patient_allergies(${aCols.join(",")}) SELECT ${aCols.map((c) => (c === "patient_id" ? "?" : c)).join(",")}
                FROM patient_allergies WHERE patient_id = ? ORDER BY id`, [id, src.id]);
                added++;
            }
        }
    });
    return added;
}
/** Turn the demo hospital into a ready-to-try system (after importing the demo data into an empty database). */
export function prepareDemo(db, now = new Date()) {
    const shiftedDays = bringDemoToToday(db, now);
    const restartedOrders = restartEndedOrders(db, now);
    const morePatients = addDemoPatients(db, now);
    addDemoUsers(db);
    const stockedBatches = stockDemoPharmacies(db, now);
    const sharedTemplates = shareDemoTemplates(db);
    const activity = addDemoActivity(db, { days: 120, now });
    const safety = addDemoSafety(db);
    const barcodes = addDemoBarcodes(db);
    const supply = addDemoSupply(db, now);
    const records = addDemoRecords(db, now);
    // (1.75) side effects, medication errors and storage inspections
    const quality = addDemoQuality(db, busiestPharmacy(db) ?? 0, now);
    const badges = addDemoBadges(db);
    const clinical = addDemoClinical(db);
    // (1.75) the formulary, the safety lists' approvals and destruction records (modules/gahar/demo.ts), with their features on
    const demoHome = busiestPharmacy(db);
    const accreditation = demoHome ? addDemoAccreditation(db, now, demoHome) : null;
    db.run("INSERT INTO settings(key,value) VALUES ('system.demo','1') ON CONFLICT(key) DO UPDATE SET value = excluded.value");
    // (1.74) the manager's reports (waste, stock-outs, the month-end pack) have months of history to show here
    db.run("INSERT INTO settings(key,value) VALUES ('feature.management_reports','1') ON CONFLICT(key) DO UPDATE SET value = excluded.value");
    // (1.78) the pharmacy desk: handovers, tasks, medicine questions, example policies and a training
    const desk = addDemoDesk(db, busiestPharmacy(db) ?? 0, now);
    for (const f of ["adr_reports", "med_errors", "area_inspections", "handover", "tasks", "drug_info", "policies"])
        db.run("INSERT INTO settings(key,value) VALUES (?,'1') ON CONFLICT(key) DO UPDATE SET value = excluded.value", [`feature.${f}`]);
    // the day the demo was made current: it is made again each midnight (platform/demo-reset.ts)
    db.run("INSERT OR REPLACE INTO schema_meta(key, value) VALUES ('demo_day', ?)", [toLocalDate(now)]);
    return { shiftedDays, restartedOrders, morePatients, stockedBatches, sharedTemplates, users: DEMO_USERS.map((u) => u.username), activity: activity.summary, safety, barcodes, supply, records, quality, desk, badges, clinical, accreditation };
}
/** Demo interaction rules (examples to show the checks; a real hospital's pharmacists write their own). */
const DEMO_RULES = [
    ["إينوكسابارين", "ديكلوفيناك", "major", "Bleeding risk: an anticoagulant with an NSAID", "Prefer paracetamol for pain; if both are needed, watch for bleeding",
        "خطر النزيف: مضاد تجلط مع مسكن من مضادات الالتهاب", "يُفضل الباراسيتامول للألم؛ وإن لزم الاثنان فراقب النزيف"],
    ["ديجوكسين", "كلاريثروميسين", "major", "Clarithromycin raises digoxin levels (toxicity)", "Choose another antibiotic or check the digoxin level",
        "الكلاريثروميسين يرفع مستوى الديجوكسين (سمية)", "اختر مضاداً حيوياً آخر أو افحص مستوى الديجوكسين"],
    ["ترامادول", "مورفين", "major", "Two opioids: breathing and sedation risk", "Confirm with the doctor that both are meant",
        "دواءان أفيونيان: خطر على التنفس وتهدئة زائدة", "تأكد مع الطبيب أن الاثنين مقصودان"],
    ["كلوبيدوغريل", "إينوكسابارين", "moderate", "More bleeding with an antiplatelet and an anticoagulant", "Watch for bleeding",
        "نزيف أكثر عند الجمع بين مضاد للصفائح ومضاد تجلط", "راقب النزيف"],
    ["ميثوتريكسات", "ديكلوفيناك", "major", "NSAIDs reduce methotrexate clearance (toxicity)", "Avoid together, or check with the doctor",
        "مضادات الالتهاب تقلل خروج الميثوتريكسات من الجسم (سمية)", "تجنّب الجمع بينهما، أو راجع الطبيب"],
    ["كلوريد البوتاسيوم", "كابتوبريل", "minor", "ACE inhibitor with potassium: check potassium", null,
        "مثبط الإنزيم المحول مع البوتاسيوم: افحص البوتاسيوم", null],
];
/**
 * Patient safety on the demo (release 1.4): the synthetic patients get a sex, a weight and height, and a mix of allergy
 * states (most "no known allergies", some not asked yet, a few with allergies — one against a medicine they are on, so
 * the check shows when that order is changed); the items the old system classed "عالية الخطورة" (high risk) are
 * high-alert; paracetamol gets dose limits; and a handful of example interaction rules. Deterministic; runs once.
 */
export function addDemoSafety(db) {
    const at = nowIso();
    const patients = db.all("SELECT id, dob, name FROM patients WHERE id LIKE '9000%' ORDER BY id");
    // the made-up names' first names (after "مريض تجريبي") tell the sex
    const female = (name) => FEMALE_FIRST.includes(name.replace("مريض تجريبي", "").trim().split(/\s+/)[0] ?? "");
    let allergic = 0;
    patients.forEach((p, i) => {
        const age = p.dob ? Math.max(0, new Date(at).getFullYear() - Number(p.dob.slice(0, 4))) : 40;
        const kg = age < 2 ? 4 + age * 5 : age < 14 ? 10 + age * 3 : 55 + ((i * 7) % 40);
        const cm = age < 2 ? 55 + age * 20 : age < 14 ? 80 + age * 6 : 155 + ((i * 5) % 30);
        const status = i % 9 === 4 ? "unknown" : "nka";
        db.run("UPDATE patients SET sex = ?, weight_kg = ?, weight_at = ?, height_cm = ?, height_at = ?, allergy_status = ? WHERE id = ?", [female(p.name) ? "F" : "M", kg, at, cm, at, status, p.id]);
    });
    // a few allergies: against the class of antibiotics, and against an ingredient one of their running orders contains
    const add = (patientId, kind, value, reaction, severity) => {
        if (db.get("SELECT 1 FROM patient_allergies WHERE patient_id = ? AND value = ?", [patientId, value]))
            return;
        db.run("INSERT INTO patient_allergies(patient_id, kind, value, reaction, severity, active, created_at, updated_at) VALUES (?,?,?,?,?,1,?,?)", [patientId, kind, value, reaction, severity, at, at]);
        db.run("UPDATE patients SET allergy_status = 'has' WHERE id = ?", [patientId]);
        allergic++;
    };
    const onOrder = db.all(`SELECT o.patient_id, i.active_ingredient ai FROM medication_orders o JOIN items i ON i.id = o.item_id
     WHERE o.patient_id LIKE '9000%' AND o.status = 'active' AND IFNULL(TRIM(i.active_ingredient),'') <> '' AND i.active_ingredient NOT LIKE '%+%'
     GROUP BY o.patient_id ORDER BY o.patient_id LIMIT 2`);
    for (const o of onOrder)
        add(o.patient_id, "ingredient", o.ai, "طفح جلدي", "moderate");
    const others = patients.filter((p) => !onOrder.some((o) => o.patient_id === p.id));
    if (others[3])
        add(others[3].id, "class", "مضاد حيوي", "حساسية شديدة", "severe");
    if (others[11])
        add(others[11].id, "other", "بنسلين", "ضيق تنفس", "severe");
    if (others[17])
        add(others[17].id, "ingredient", "ديكلوفيناك", "تورم", "mild");
    // high-alert: the old system's own "high risk" class
    const highAlert = db.run("UPDATE items SET high_alert = 1 WHERE TRIM(class) = 'عالية الخطورة' AND high_alert = 0").changes;
    // dose limits for paracetamol tablets and infusion (the strength is in mg)
    db.run(`UPDATE items SET dose_unit = 'mg', max_single_dose = 1000, max_daily_dose = 4000, max_single_per_kg = 15, max_daily_per_kg = 60
          WHERE active_ingredient = 'باراسيتامول' AND strength IN ('500', '1000') AND dose_unit IS NULL`);
    let rules = 0;
    for (const [a, b, severity, message, advice, messageAr, adviceAr] of DEMO_RULES) {
        if (db.get("SELECT 1 FROM interaction_rules WHERE a_value = ? AND b_value = ?", [a, b]))
            continue;
        db.run(`INSERT INTO interaction_rules(a_kind, a_value, b_kind, b_value, severity, message, advice, message_ar, advice_ar, active, created_at, updated_at)
            VALUES ('ingredient', ?, 'ingredient', ?, ?, ?, ?, ?, ?, 1, ?, ?)`, [a, b, severity, `${message} (demo example)`, advice, `${messageAr} (مثال تجريبي)`, adviceAr, at, at]);
        rules++;
    }
    // (1.67) the second pharmacist for high-alert medicines, and the kidney dose checks, are on in the demo
    for (const k of ["safety.high_alert_double_check", "feature.renal_doses"])
        db.run("INSERT INTO settings(key, value) VALUES (?, '1') ON CONFLICT(key) DO UPDATE SET value = '1'", [k]);
    const renal = addDemoRenal(db, at);
    return { patients: patients.length, allergic, highAlert, rules, ...renal };
}
/**
 * Kidney dose rules on the demo (well-known adult ones, marked "(demo example)": a real hospital's pharmacists write
 * their own), and a serum creatinine for the demo patients — a few of those on these medicines with a low clearance, so
 * the check shows when their order is changed.
 */
export function addDemoRenal(db, at) {
    const day = at.slice(0, 10);
    const items = (ai, form) => db.all(`SELECT id FROM items WHERE TRIM(active_ingredient) = ? ${form ? "AND form LIKE ?" : ""} AND active = 1`, form ? [ai, `%${form}%`] : [ai]).map((r) => r.id);
    const rule = (itemId, below, action, note, lim = {}) => {
        if (db.get("SELECT 1 FROM item_renal_rules WHERE item_id = ? AND crcl_below = ? AND action = ?", [itemId, below, action]))
            return 0;
        if (action === "limit")
            db.run("UPDATE items SET dose_unit = 'mg' WHERE id = ? AND dose_unit IS NULL", [itemId]);
        db.run(`INSERT INTO item_renal_rules(item_id, crcl_below, action, max_single_dose, max_daily_dose, max_daily_per_kg, note, created_at, updated_at)
            VALUES (?,?,?,?,?,?,?,?,?)`, [itemId, below, action, lim.single ?? null, lim.daily ?? null, lim.dailyPerKg ?? null, `${note} (demo example)`, at, at]);
        return 1;
    };
    let renalRules = 0;
    for (const id of items("ميتفورمين")) {
        renalRules += rule(id, 30, "avoid", "Lactic acidosis risk: stop metformin below 30 mL/min");
        renalRules += rule(id, 45, "review", "Do not start below 45 mL/min; on it already, review the dose (at most 1000 mg a day)");
    }
    for (const id of items("إينوكسابارين"))
        renalRules += rule(id, 30, "limit", "Below 30 mL/min: treatment 1 mg/kg once a day; prophylaxis 20 mg once a day", { dailyPerKg: 1 });
    for (const id of items("سيبروفلوكساسين", "اقراص"))
        renalRules += rule(id, 30, "limit", "Below 30 mL/min: 250–500 mg every 24 hours", { daily: 500 });
    for (const id of items("سيبروفلوكساسين", "وريد"))
        renalRules += rule(id, 30, "limit", "Below 30 mL/min: 200–400 mg every 18–24 hours", { daily: 400 });
    for (const id of items("جنتاميسين", "وريد"))
        renalRules += rule(id, 60, "review", "Reduced kidney function: lengthen the dosing interval and dose by levels");
    // a creatinine for every other demo patient (normal for most); a low clearance for those on the medicines above
    const ruled = db.all(`SELECT DISTINCT o.patient_id id FROM medication_orders o JOIN item_renal_rules r ON r.item_id = o.item_id
     WHERE o.patient_id LIKE '9000%' AND o.status = 'active' ORDER BY o.patient_id LIMIT 3`).map((r) => r.id);
    let creatinine = 0;
    db.all("SELECT id FROM patients WHERE id LIKE '9000%' AND creatinine_umol IS NULL ORDER BY id").forEach((p, i) => {
        const high = ruled.includes(p.id);
        if (!high && i % 2)
            return;
        db.run("UPDATE patients SET creatinine_umol = ?, creatinine_at = ? WHERE id = ?", [high ? 265 : 70 + ((i * 13) % 40), day, p.id]);
        creatinine++;
    });
    return { renalRules, creatinine };
}
/** A made-up price in EGP for an item (the same on every install): what the demo's deliveries cost. */
export const demoPrice = (itemNo) => Math.round((2 + ((itemNo * 37) % 180)) * 100) / 100 / (itemNo % 3 === 0 ? 1 : 4);
/** Notes of the stock movements the demo activity writes (deliveries, write-offs, counts): how a re-run finds them. */
const ACTIVITY_NOTE = "Demo activity";
/**
 * Takes away what an earlier addDemoActivity wrote: its dispenses and returns (and their stock movements), its
 * deliveries, write-offs and counts, each batch put back as it was, the batches it created, and its walk-in tickets.
 */
function removeDemoActivity(db) {
    const oldTickets = db.all(`SELECT DISTINCT t.id FROM walkin_tickets t JOIN dispenses d ON d.walkin_ticket_id = t.id
     WHERE d.notes = ? AND t.patient_ref LIKE 'DEMO-%'`, [TAG]).map((r) => r.id);
    const mine = `(m.dispense_id IN (SELECT id FROM dispenses WHERE notes = '${TAG}') OR (m.kind IN ('receive','adjust') AND m.note LIKE '${ACTIVITY_NOTE}%'))`;
    db.run(`UPDATE batches SET qty = ROUND(qty - (SELECT SUM(m.qty_delta) FROM stock_movements m WHERE m.batch_id = batches.id AND ${mine}), 3)
          WHERE id IN (SELECT m.batch_id FROM stock_movements m WHERE ${mine})`);
    db.run(`DELETE FROM stock_movements WHERE id IN (SELECT m.id FROM stock_movements m WHERE ${mine})`);
    const removed = db.run("DELETE FROM dispenses WHERE notes = ?", [TAG]).changes;
    for (const id of oldTickets)
        db.run("DELETE FROM walkin_tickets WHERE id = ? AND patient_ref LIKE 'DEMO-%'", [id]);
    db.run(`DELETE FROM batches WHERE batch_no LIKE 'DA-%' AND is_placeholder = 0 AND ABS(qty) < 0.0005
          AND NOT EXISTS (SELECT 1 FROM stock_movements m WHERE m.batch_id = batches.id) AND NOT EXISTS (SELECT 1 FROM dispenses d WHERE d.batch_id = batches.id)`);
    return { removed, removedTickets: oldTickets.length };
}
/**
 * Realistic work over the last `days` days in every active pharmacy with departments, for the synthetic patients (IDs
 * 9000…) and the items that have batches there, done as the pharmacy would do it so that every stock figure has a
 * history (release 1.74): dispensing and returns through core/fefo.ts (real batches first, by expiry, then TEMP stock),
 * each at its own time; a delivery each Sunday of the items running low, at a made-up price (a few items' delivery comes
 * a fortnight late, so they run out); some deliveries close to their expiry date; and write-offs through the stock
 * service — expired stock each week, packs broken now and then, a recalled lot, a lost pack, and the counts at each
 * month's end. Shift peaks around 06:00 / 12:00 / 18:00, a weekend dip (Fri/Sat), a long-tail item popularity (so ABC
 * classes mean something), ~3–6 % returns and walk-in tickets. Controlled medicines are left to addDemoRecords (their
 * register). The stock on record before the window is moved to the day before it. Every dispense carries
 * notes = DEMO_TAG and every other movement a note starting ACTIVITY_NOTE: running it again first takes the previous run
 * away (removeDemoActivity). Deterministic for a seed.
 */
export function addDemoActivity(db, { days = 120, seed = 42, now = new Date() } = {}) {
    // deterministic PRNG (mulberry32) so a re-run with the same seed produces the same picture
    let s = seed >>> 0;
    const rnd = () => {
        s = (s + 0x6d2b79f5) >>> 0;
        let t = s;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = (a) => a[Math.floor(rnd() * a.length)];
    function weighted(entries) {
        const total = entries.reduce((n, [, w]) => n + w, 0);
        let r = rnd() * total;
        for (const [v, w] of entries)
            if ((r -= w) <= 0)
                return v;
        return entries[entries.length - 1][0];
    }
    /** Cumulative-weight sampler for large weighted lists. */
    function sampler(values, weights) {
        const cum = [];
        let acc = 0;
        for (const w of weights)
            cum.push((acc += w));
        return () => {
            const r = rnd() * acc;
            let lo = 0, hi = cum.length - 1;
            while (lo < hi) {
                const mid = (lo + hi) >> 1;
                if (cum[mid] < r)
                    lo = mid + 1;
                else
                    hi = mid;
            }
            return values[lo];
        };
    }
    const gauss = (x, mu, sd) => Math.exp(-((x - mu) ** 2) / (2 * sd * sd));
    // hour-of-day weights: three shift peaks + a daytime floor + a quiet night
    const HOUR_W = Array.from({ length: 24 }, (_, h) => 5 * gauss(h, 6, 0.9) + 3.2 * gauss(h, 12, 1.1) + 2.6 * gauss(h, 18, 1.1) + (h >= 8 && h <= 22 ? 0.35 : 0.08));
    const hourOf = sampler(Array.from({ length: 24 }, (_, h) => h), HOUR_W);
    function typeFor(hour) {
        if (hour >= 5 && hour <= 7)
            return weighted([["run_24h", 60], ["selected_times", 22], ["drip", 10], ["manual", 8]]);
        if (hour >= 11 && hour <= 13)
            return weighted([["midday", 50], ["selected_times", 28], ["manual", 12], ["drip", 10]]);
        if (hour >= 17 && hour <= 19)
            return weighted([["selected_times", 58], ["manual", 25], ["drip", 17]]);
        return weighted([["manual", 50], ["selected_times", 30], ["drip", 20]]);
    }
    const FIRST = ["أحمد", "محمد", "محمود", "مصطفى", "علي", "حسن", "إبراهيم", "يوسف", "عمر", "خالد", "سارة", "منى", "هدى", "آية", "فاطمة", "مريم", "نورا", "ريم"];
    const LAST = ["فتحي", "كمال", "سالم", "حامد", "جمال", "فؤاد", "عبد الله", "رمضان", "شوقي", "منصور", "عادل", "سمير"];
    const QTY_UNITS = [1, 1, 1, 1, 2, 2, 0.5, 3, 1, 4, 10, 0.25];
    const today = toLocalDate(now);
    const nowTs = toLocalIso(now);
    const dayOf = (back) => toLocalDate(addDays(parseLocal(today), -back));
    const first = dayOf(days - 1);
    const opening = `${dayOf(days)}T08:00:00`;
    /** fn as if done at `at` (the stock service and FEFO take their time and dates from the clock). */
    const at$ = (at, fn) => withClock(parseLocal(at), fn);
    const STOCKED = 140; // the most used items have stock on record; the long tail is given from temporary (TEMP) stock
    return db.tx(() => {
        const { removed, removedTickets } = removeDemoActivity(db);
        const insTicket = db.raw.prepare("INSERT INTO walkin_tickets(created_at,location_id,patient_ref,patient_name,user_id,dispensed_at) VALUES (?,?,?,?,?,?)");
        const insLine = db.raw.prepare(`INSERT INTO walkin_lines(ticket_id,line_no,item_id,unit,qty,to_dispense,to_print,dispensed_qty,created_at) VALUES (?,?,?,?,?,1,1,?,?)`);
        const locations = db.all(`SELECT l.id, l.name FROM locations l WHERE l.active = 1
         AND EXISTS (SELECT 1 FROM departments dep WHERE dep.location_id = l.id AND dep.active = 1) ORDER BY l.id`);
        const summary = [];
        let ticketNo = (db.get("SELECT COUNT(*) AS n FROM walkin_tickets WHERE patient_ref LIKE 'DEMO-%'")?.n ?? 0) + 1;
        let lotNo = 0;
        for (const loc of locations) {
            const patients = db.all(`SELECT p.id, p.name FROM patients p JOIN departments dep ON dep.id = p.department_id
         WHERE dep.location_id = ? AND p.id LIKE '9000%' ORDER BY p.id`, [loc.id]);
            // the items with batches here (controlled medicines apart: addDemoRecords writes their register)
            const items = db.all(`SELECT i.id AS itemId, i.item_no AS itemNo, MAX(i.unit) AS unit, MAX(b.is_placeholder = 0) AS real, MAX(b.is_placeholder = 1) AS temp
         FROM batches b JOIN items i ON i.id = b.item_id
         WHERE b.location_id = ? AND i.active = 1 AND i.controlled IS NULL AND TRIM(IFNULL(i.class, '')) <> 'اصناف جدول'
         GROUP BY i.id ORDER BY i.id`, [loc.id]);
            if (!items.length) {
                summary.push({ location: loc.name, lines: 0, returns: 0, tickets: 0, deliveries: 0, writeOffs: 0, skipped: "no batches" });
                continue;
            }
            const users = db.all("SELECT id, role FROM users WHERE active = 1 AND role <> 'viewer' AND (location_id = ? OR role = 'admin') ORDER BY id", [loc.id]);
            const userOf = users.length
                ? sampler(users.map((u) => u.id), users.map((u) => (u.role === "admin" ? 1 : 4)))
                : () => null;
            // the stock on record before the window (the import, the demo's first stock) was there the day before it
            db.run(`UPDATE stock_movements SET at = ? WHERE at > ? AND (kind = 'import' OR (kind = 'receive' AND note = 'demo stock'))
              AND batch_id IN (SELECT id FROM batches WHERE location_id = ?)`, [opening, opening, loc.id]);
            // long-tail popularity: random ranking (items with real, non-TEMP stock tend to rank higher), then Zipf-like
            // weights 1/rank^1.15; each item gets a typical quantity per line
            const shuffle = (a) => { for (let i = a.length - 1; i > 0; i--) {
                const j = Math.floor(rnd() * (i + 1));
                [a[i], a[j]] = [a[j], a[i]];
            } return a; };
            const realPool = shuffle(items.filter((it) => it.real)), tempPool = shuffle(items.filter((it) => !it.real));
            const ranked = [];
            while (realPool.length || tempPool.length)
                ranked.push((realPool.length && (!tempPool.length || rnd() < 0.6) ? realPool : tempPool).pop());
            // stock on record: the most used items, and every item that already has some; an item with neither real nor TEMP
            // stock here could not be given at all
            const stocked = new Set(ranked.filter((it, r) => r < STOCKED || it.real).map((it) => it.itemId));
            const usable = ranked.filter((it) => stocked.has(it.itemId) || it.temp);
            const itemOf = sampler(usable, usable.map((_, r) => 1 / Math.pow(r + 1, 1.15)));
            const unitQty = new Map(usable.map((it) => [it.itemId, pick(QTY_UNITS)]));
            const patientOf = patients.length ? sampler(patients, patients.map(() => 0.4 + rnd())) : null;
            // a few items' delivery comes a fortnight late, once: they run out (the stock-out report)
            const lateItems = new Set([...stocked].filter((_, i) => i % 9 === 4));
            const lateWeek = Math.max(1, Math.floor(days / 7 / 2));
            const byNo = new Map(items.map((it) => [it.itemId, it]));
            // ---- the plan: every event of the window, then the demand it makes on each item, day by day ----
            const base = Math.min(140, 28 + patients.length * 4);
            const evs = [];
            const demand = new Map();
            const want = (itemId, d, qty) => { const a = demand.get(itemId) ?? demand.set(itemId, new Float64Array(days + 28)).get(itemId); a[d] += qty; };
            for (let back = days - 1; back >= 0; back--) {
                const d = days - 1 - back;
                const day = dayOf(back);
                const wd = parseLocal(day).getDay();
                const weekend = wd === 5 || wd === 6 ? 0.6 : 1; // Friday / Saturday
                const trend = 0.85 + 0.3 * ((days - back) / days); // gentle growth over the period
                const n = Math.max(0, Math.round(base * weekend * trend * (0.8 + 0.4 * rnd())));
                const ts = (h, m = Math.floor(rnd() * 60)) => `${day}T${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(Math.floor(rnd() * 60)).padStart(2, "0")}`;
                if (d === 0 || wd === 0)
                    evs.push({ at: ts(d === 0 ? 7 : 9, 0), ord: 0, kind: "deliver", user: userOf(), late: d > 0 && Math.floor(d / 7) >= lateWeek && Math.floor(d / 7) < lateWeek + 2 });
                if (wd === 0 && d > 0)
                    evs.push({ at: ts(10, 30), ord: 1, kind: "expired", user: userOf() });
                if (rnd() < 0.1)
                    evs.push({ at: ts(15), ord: 1, kind: "damage", user: userOf() });
                if (rnd() < 0.012)
                    evs.push({ at: ts(16), ord: 1, kind: "lost", user: userOf() });
                if (d === Math.floor(days * 0.55))
                    evs.push({ at: ts(11), ord: 1, kind: "recall", user: userOf() });
                if (back > 0 && dayOf(back - 1).slice(0, 7) !== day.slice(0, 7))
                    evs.push({ at: ts(21), ord: 1, kind: "count", user: userOf() });
                const todays = [];
                for (let i = 0; i < n; i++) {
                    const hour = hourOf();
                    const at = ts(hour);
                    if (at > nowTs)
                        continue; // nothing in the future
                    if (!patientOf || rnd() < 0.12) {
                        // one walk-in ticket with 1–4 lines dispensed together
                        const count = weighted([[1, 40], [2, 30], [3, 20], [4, 10]]);
                        const lines = [];
                        for (let ln = 1; ln <= count; ln++) {
                            const it = itemOf();
                            if (lines.some((l) => l.itemId === it.itemId))
                                continue;
                            lines.push({ itemId: it.itemId, qty: unitQty.get(it.itemId) * (rnd() < 0.7 ? 1 : 2) });
                            want(it.itemId, d, lines[lines.length - 1].qty);
                        }
                        evs.push({ at, ord: 2, kind: "walkin", lines, ref: `DEMO-W${String(ticketNo++).padStart(5, "0")}`, name: `مريض تجريبي ${pick(FIRST)} ${pick(LAST)}`, user: userOf() });
                        continue;
                    }
                    const p = patientOf();
                    const it = itemOf();
                    const type = typeFor(hour);
                    const qty = unitQty.get(it.itemId) * weighted([[1, 60], [2, 25], [3, 10], [0.5, 5]]);
                    const runId = type === "manual" ? `demo-m-${loc.id}-${day}-${i}` : `demo-${type}-${loc.id}-${day}-${hour}`;
                    const e = { at, ord: 2, kind: "dispense", patientId: p.id, patientName: p.name, type, line: { itemId: it.itemId, qty }, runId, user: userOf() };
                    evs.push(e);
                    todays.push(e);
                    want(it.itemId, d, qty);
                }
                // ~3–6 % of the day's inpatient lines come back as returns a few hours later
                const rate = 0.03 + 0.03 * rnd();
                for (const src of todays) {
                    if (rnd() >= rate)
                        continue;
                    const at = toLocalIso(new Date(parseLocal(src.at).getTime() + (1 + rnd() * 10) * 3_600_000));
                    if (at > nowTs)
                        continue;
                    const qty = rnd() < 0.7 ? src.line.qty : Math.max(0.25, Math.round(src.line.qty * rnd() * 4) / 4);
                    evs.push({ at, ord: 3, kind: "return", src, line: { itemId: src.line.itemId, qty }, user: userOf() });
                }
            }
            evs.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.ord - b.ord));
            const need = (itemId, d, n) => { const a = demand.get(itemId); if (!a)
                return 0; let q = 0; for (let i = d; i < Math.min(a.length, d + n); i++)
                q += a[i]; return q; };
            const dIndex = (at) => Math.round((parseLocal(at.slice(0, 10)).getTime() - parseLocal(first).getTime()) / 86_400_000);
            // (never the old system's scheduled items: their register gets its own receipt and doses later, addDemoRecords. A
            // write-off from here came before the receipt, on the days when the draw fell on one)
            const realBatches = (at, minQty = 0) => db.all(`SELECT b.id, b.qty, b.item_id, b.expiry_date FROM batches b JOIN items i ON i.id = b.item_id
         WHERE b.location_id = ? AND b.is_placeholder = 0 AND b.qty > ? AND i.controlled IS NULL AND TRIM(IFNULL(i.class, '')) <> 'اصناف جدول' AND (b.expiry_date IS NULL OR b.expiry_date >= ?) ORDER BY b.id`, [loc.id, minQty, at.slice(0, 10)]);
            const writeOff = (id, newQty, why, note, user) => {
                try {
                    S.adjust(db, id, round3(newQty), null, `${ACTIVITY_NOTE}: ${note}`, user, why);
                    return 1;
                }
                catch {
                    return 0;
                }
            };
            // ---- doing it, in time order ----
            let lines = 0, returns = 0, tickets = 0, deliveries = 0, writeOffs = 0;
            for (const e of evs)
                at$(e.at, () => {
                    const d = dIndex(e.at);
                    switch (e.kind) {
                        case "deliver": {
                            // what is running low against the next four weeks' use, up to four and a half weeks of it
                            const lines = [];
                            for (const itemId of stocked) {
                                if (e.late && lateItems.has(itemId))
                                    continue;
                                const use = need(itemId, d, 28);
                                if (use <= 0)
                                    continue;
                                const have = available(db, itemId, loc.id, { includePlaceholders: false });
                                if (have >= use * 0.5)
                                    continue;
                                const qty = Math.max(1, Math.ceil(use * 1.1 - have));
                                const yy = Number(e.at.slice(2, 4));
                                // most deliveries keep one to two years; one in fifteen is close to its date (it may expire before it is used)
                                const short = rnd() < 0.065;
                                const expiry = toLocalDate(addDays(parseLocal(e.at.slice(0, 10)), short ? 20 + Math.floor(rnd() * 25) : 300 + Math.floor(rnd() * 400)));
                                const lot = `DA-${yy}${"ABCDEFGHJK"[lotNo % 10]}${String(++lotNo).padStart(4, "0")}`; // e.g. DA-26C0412
                                lines.push({ itemId, batchNo: lot, expiry, qty, unitPrice: demoPrice(byNo.get(itemId)?.itemNo ?? 0) });
                            }
                            if (lines.length) {
                                S.receive(db, loc.id, lines, e.user, `${ACTIVITY_NOTE}: weekly delivery`);
                                deliveries += lines.length;
                            }
                            break;
                        }
                        case "dispense": {
                            const r = dispenseFEFO(db, { locationId: loc.id, itemId: e.line.itemId, qty: e.line.qty, type: e.type, patientId: e.patientId, patientName: e.patientName,
                                userId: e.user, runId: e.runId, notes: TAG });
                            e.got = r.lines.filter((l) => !l.placeholder).map((l) => ({ batchNo: l.batchNo, expiry: l.expiry, qty: l.qty }));
                            if (r.dispensed > 0)
                                lines++;
                            break;
                        }
                        case "walkin": {
                            const t = Number(insTicket.run(e.at, loc.id, e.ref, e.name, e.user, e.at).lastInsertRowid);
                            tickets++;
                            e.lines.forEach((l, i) => {
                                const r = dispenseFEFO(db, { locationId: loc.id, itemId: l.itemId, qty: l.qty, type: "walkin", patientId: e.ref, patientName: e.name, ticketId: t,
                                    userId: e.user, runId: `demo-w-${t}`, notes: TAG });
                                insLine.run(t, i + 1, l.itemId, byNo.get(l.itemId)?.unit ?? null, l.qty, r.dispensed, e.at);
                                if (r.dispensed > 0)
                                    lines++;
                            });
                            break;
                        }
                        case "return": {
                            // back into the batch it came from (a dose given from TEMP stock is not returned: it has no batch on record)
                            const from = e.src?.got?.[0];
                            if (!from)
                                break;
                            returnToStock(db, { locationId: loc.id, itemId: e.line.itemId, qty: Math.min(from.qty, e.line.qty), batchNo: from.batchNo, expiry: from.expiry,
                                patientId: e.src.patientId, patientName: e.src.patientName, userId: e.user, notes: TAG });
                            returns++;
                            break;
                        }
                        case "expired": {
                            // each week, what expired more than a week ago is written off (what expired since is still on the shelf)
                            const cut = toLocalDate(addDays(parseLocal(e.at.slice(0, 10)), -7));
                            for (const b of db.all(`SELECT b.id, b.qty FROM batches b JOIN items i ON i.id = b.item_id WHERE b.location_id = ? AND b.is_placeholder = 0 AND b.qty > 0
               AND i.controlled IS NULL AND TRIM(IFNULL(i.class, '')) <> 'اصناف جدول' AND b.expiry_date IS NOT NULL AND b.expiry_date < ? ORDER BY b.id`, [loc.id, cut]))
                                writeOffs += writeOff(b.id, 0, "expired", "expired stock written off", e.user);
                            break;
                        }
                        case "damage":
                        case "lost": {
                            const list = realBatches(e.at, 1);
                            if (!list.length)
                                break;
                            const b = list[Math.floor(rnd() * list.length)];
                            const q = Math.min(b.qty, e.kind === "lost" ? pick([1, 2, 5]) : pick([1, 1, 2, 0.5]));
                            writeOffs += writeOff(b.id, b.qty - q, e.kind === "lost" ? "lost" : "damaged", e.kind === "lost" ? "not found on the shelf" : "broken in handling", e.user);
                            break;
                        }
                        case "recall": {
                            const list = realBatches(e.at, 5);
                            if (list.length)
                                writeOffs += writeOff(list[Math.floor(rnd() * list.length)].id, 0, "recalled", "recalled lot taken off the shelf", e.user);
                            break;
                        }
                        case "count": {
                            // the month's count: a few batches a little off, mostly short
                            const list = realBatches(e.at, 3);
                            for (let k = 0; k < 4 && list.length; k++) {
                                const b = list.splice(Math.floor(rnd() * list.length), 1)[0];
                                const diff = pick([-1, -0.5, -2, -1, 1]);
                                writeOffs += writeOff(b.id, b.qty + diff, diff < 0 ? "count" : null, "month-end count", e.user);
                            }
                            break;
                        }
                    }
                });
            // the long tail, given from TEMP stock, has a price too (a value in the reports)
            for (const it of usable)
                db.run("UPDATE items SET unit_price = ? WHERE id = ? AND unit_price IS NULL", [demoPrice(it.itemNo), it.itemId]);
            summary.push({ location: loc.name, lines, returns, tickets, deliveries, writeOffs });
        }
        return { removed, removedTickets, summary };
    });
}
/** The made-up product code (GTIN-14) the demo gives an item: Egypt's prefix 622, a made-up maker 9999, the item number. */
export function demoGtin(itemNo) {
    const body = `062299${String(itemNo % 10_000_000).padStart(7, "0")}`;
    return body + checkDigit(body);
}
/**
 * Barcodes and recalls on the demo (release 1.5): every item with stock gets a made-up product code (so its packs can be
 * scanned: print one from Admin → Labels or type it), one batch is quarantined at the busiest pharmacy, and the most
 * dispensed lot there is recalled, so "Who received it" has patients to show.
 */
export function addDemoBarcodes(db) {
    const at = nowIso();
    const items = db.all("SELECT DISTINCT i.id, i.item_no FROM items i JOIN batches b ON b.item_id = i.id AND b.is_placeholder = 0 WHERE i.active = 1");
    let codes = 0;
    for (const i of items)
        codes += db.run("INSERT OR IGNORE INTO item_barcodes(code, item_id, created_at) VALUES (?,?,?)", [demoGtin(i.item_no), i.id, at]).changes;
    const home = busiestPharmacy(db);
    let holds = 0;
    if (home && !db.get("SELECT 1 FROM batch_holds")) {
        const recall = db.get(`SELECT b.item_id, b.batch_no FROM dispenses x JOIN batches b ON b.id = x.batch_id
       WHERE b.location_id = ? AND b.is_placeholder = 0 AND b.qty > 0 GROUP BY b.id ORDER BY COUNT(*) DESC LIMIT 1`, [home]);
        if (recall)
            holds += db.run(`INSERT INTO batch_holds(item_id, batch_no, location_id, kind, reason, reference, active, created_at) VALUES (?,?,NULL,'recall',?,?,1,?)`, [recall.item_id, recall.batch_no, "Demo recall: possible contamination (made up)", "Demo circular 1/2026", at]).changes;
        const quarantine = db.get(`SELECT item_id, batch_no FROM batches WHERE location_id = ? AND is_placeholder = 0 AND qty > 0 AND item_id <> ? ORDER BY qty DESC LIMIT 1`, [home, recall?.item_id ?? ""]);
        if (quarantine)
            holds += db.run(`INSERT INTO batch_holds(item_id, batch_no, location_id, kind, reason, active, created_at) VALUES (?,?,?,'quarantine',?,1,?)`, [quarantine.item_id, quarantine.batch_no, home, "Demo: packs found damaged on the shelf", at]).changes;
    }
    return { codes, holds };
}
/**
 * Supply on the demo (release 1.6): the main store (a pharmacy named like "Main Storage") holds stock of the items the
 * busiest pharmacy uses, with made-up prices; two made-up suppliers and a purchase order sent to one; minimum and
 * maximum levels at the busiest pharmacy (a few below their minimum, so a request is suggested); one request from it to
 * the main store waiting to be issued, and one transfer on its way to be received.
 */
const DEMO_SUPPLIERS = [["شركة النيل للأدوية (تجريبي)", "0223456789"], ["المتحدة للتوزيع الطبي (تجريبي)", "0233334444"]];
export function addDemoSupply(db, now = new Date()) {
    const home = busiestPharmacy(db);
    const store = db.get("SELECT id FROM locations WHERE active = 1 AND (name LIKE '%main%' OR name LIKE '%store%' OR name LIKE '%مخزن%') ORDER BY id LIMIT 1")?.id;
    if (!home || !store || store === home || db.get("SELECT 1 FROM suppliers"))
        return { storeBatches: 0, transfers: 0 };
    const today = toLocalDate(now), at = toLocalIso(now);
    const items = db.all(`SELECT b.item_id, i.item_no, SUM(b.qty) qty FROM batches b JOIN items i ON i.id = b.item_id
     WHERE b.location_id = ? AND b.is_placeholder = 0 AND b.qty > 0 AND i.active = 1 GROUP BY b.item_id ORDER BY b.item_id`, [home]);
    let storeBatches = 0;
    db.tx(() => {
        items.forEach((it, i) => {
            const price = demoPrice(it.item_no); // made-up EGP prices (the demo activity's deliveries cost the same)
            db.run("UPDATE items SET unit_price = ? WHERE id = ?", [price, it.item_id]);
            db.run("UPDATE batches SET unit_cost = ? WHERE item_id = ? AND is_placeholder = 0 AND unit_cost IS NULL", [price, it.item_id]);
            const expiry = toLocalDate(addDays(parseLocal(today), 240 + (i % 9) * 40));
            const b = db.run("INSERT INTO batches(item_id,location_id,batch_no,expiry_date,qty,is_placeholder,unit_cost,created_at) VALUES (?,?,?,?,?,0,?,?)", [it.item_id, store, `MS-${String(i + 1).padStart(4, "0")}`, expiry, 500 + ((i * 131) % 1500), price, at]).lastId;
            db.run("INSERT INTO stock_movements(at,batch_id,kind,qty_delta,note) SELECT ?, id, 'receive', qty, 'demo stock (main store)' FROM batches WHERE id = ?", [at, b]);
            storeBatches++;
            // levels at the busiest pharmacy: every 4th item; a few set above what it holds
            if (i % 4 === 0) {
                const min = i % 12 === 0 ? Math.ceil(it.qty * 1.5) : Math.max(5, Math.floor(it.qty / 4));
                db.run("INSERT OR IGNORE INTO stock_levels(item_id, location_id, min_qty, max_qty, updated_at) VALUES (?,?,?,?,?)", [it.item_id, home, min, min * 3, at]);
            }
        });
        for (const [name, phone] of DEMO_SUPPLIERS)
            db.run("INSERT INTO suppliers(name, phone, active, created_at) VALUES (?,?,1,?)", [name, phone, at]);
        const sup = db.get("SELECT id FROM suppliers ORDER BY id LIMIT 1").id;
        const po = db.run("INSERT INTO purchase_orders(supplier_id, location_id, status, reference, created_at, sent_at) VALUES (?,?,'sent','DEMO-PO-1',?,?)", [sup, store, at, at]).lastId;
        for (const it of items.slice(0, 4))
            db.run("INSERT INTO purchase_order_lines(po_id, item_id, qty, unit_price) SELECT ?, id, 200, unit_price FROM items WHERE id = ?", [po, it.item_id]);
    });
    // a request waiting at the main store, and a transfer on its way to the busiest pharmacy
    const pick = (from, n) => items.slice(from, from + n).map((it) => ({ itemId: it.item_id, qty: 20 }));
    createRequest(db, { from: store, to: home, lines: pick(0, 3), note: "Demo: weekly top-up", userId: null });
    const sent = createRequest(db, { from: store, to: home, lines: pick(3, 2), note: "Demo: urgent", userId: null });
    issue(db, sent, null, null);
    return { storeBatches, transfers: 2 };
}
/** What the demo makes of a scheduled medicine: psychotropic for the names it knows, narcotic for the rest (a guess). */
const DEMO_CONTROLLED = `CASE WHEN ${["ميدازولام", "ديازيبام", "كلونازيبام", "لورازيبام", "فينوباربيتال", "دورميكم", "كالميام", "ليريكا", "بريجابالين"]
    .map((n) => `(name || ' ' || IFNULL(selection_name, '')) LIKE '%${n}%'`).join(" OR ")} THEN 'psychotropic' ELSE 'narcotic' END`;
const DEMO_FRIDGES = [["ثلاجة الأنسولين", 2], ["ثلاجة اللقاحات", 3]];
const DEMO_CARTS = ["عربة الطوارئ — الاستقبال", "مخزون القسم — الباطنة"];
/**
 * Records on the demo (release 1.7): the items the old system classed "اصناف جدول" (scheduled) are controlled (the
 * benzodiazepines and pregabalin psychotropic, the rest narcotic), with a month of doses to patients in their register,
 * each counted with a witness yesterday (one with a broken ampoule);
 * two fridges at the busiest pharmacy read over the last 30 days (a few readings missed, one out of range with what was
 * done); an emergency cart checked 25 days ago and a ward-stock cupboard never checked (due); and a dozen pharmacist
 * interventions with their outcomes. Deterministic; runs once.
 */
export function addDemoRecords(db, now = new Date()) {
    const home = busiestPharmacy(db);
    if (!home || db.get("SELECT 1 FROM fridges"))
        return { controlled: 0, readings: 0, interventions: 0 };
    let s = 1707;
    const rnd = () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    const at = (daysBack, h, m = 0) => { const d = addDays(now, -daysBack); d.setHours(h, m, 0, 0); return toLocalIso(d); };
    const users = db.all("SELECT id FROM users WHERE active = 1 AND username IN ('manager','senior','pharm') ORDER BY id").map((u) => u.id);
    const [u1, u2] = [users[0] ?? null, users[1] ?? users[0] ?? null];
    let readings = 0;
    const out = db.tx(() => {
        const controlled = db.run(`UPDATE items SET controlled = ${DEMO_CONTROLLED} WHERE TRIM(class) = 'اصناف جدول' AND controlled IS NULL`).changes;
        // their register: the demo stock arrived a month ago, and patients got doses since (each with its movement)
        const pats0 = db.all("SELECT p.id, p.name FROM patients p JOIN departments d ON d.id = p.department_id WHERE d.location_id = ? AND p.active = 1 ORDER BY p.id LIMIT 8", [home]);
        const cdBatches = db.all(`SELECT b.id, b.item_id, b.qty FROM batches b JOIN items i ON i.id = b.item_id WHERE i.controlled IS NOT NULL AND b.location_id = ? AND b.is_placeholder = 0 AND b.qty > 0 ORDER BY b.id`, [home]);
        for (const b of cdBatches) {
            db.run("UPDATE stock_movements SET at = ? WHERE batch_id = ? AND kind = 'receive' AND note = 'demo stock'", [at(30, 9, 15), b.id]);
            let left = b.qty;
            for (let n = 0; n < 8 && pats0.length; n++) {
                const q = 1 + Math.floor(rnd() * 2);
                if (left - q < 5)
                    break;
                const pt = pats0[Math.floor(rnd() * pats0.length)];
                const when = at(20 - n * 2 - Math.floor(rnd() * 2), 6 + Math.floor(rnd() * 14), Math.floor(rnd() * 60));
                const dId = db.run(`INSERT INTO dispenses(at,location_id,patient_id,patient_name,item_id,batch_id,qty,type,user_id,notes) VALUES (?,?,?,?,?,?,?,'manual',?,'demo (records)')`, [when, home, pt.id, pt.name, b.item_id, b.id, q, u1]).lastId;
                db.run("INSERT INTO stock_movements(at,batch_id,kind,qty_delta,dispense_id,user_id) VALUES (?,?,'dispense',?,?,?)", [when, b.id, -q, dId, u1]);
                db.run("UPDATE batches SET qty = ROUND(qty - ?, 3) WHERE id = ?", [q, b.id]);
                left -= q;
            }
        }
        const cds = db.all(`SELECT i.id, COALESCE(SUM(b.qty),0) q FROM items i JOIN batches b ON b.item_id = i.id AND b.location_id = ? AND b.is_placeholder = 0
       WHERE i.controlled IS NOT NULL GROUP BY i.id ORDER BY i.id`, [home]);
        cds.forEach((c, i) => {
            const broken = i === 0 && c.q >= 1;
            db.run("INSERT INTO cd_checks(item_id, location_id, at, expected, counted, note, user_id, witness_id) VALUES (?,?,?,?,?,?,?,?)", [c.id, home, at(1, 21, 30), c.q, broken ? c.q - 1 : c.q, broken ? "أمبول مكسور — محضر رقم 14" : null, u1, u2]);
        });
        // fridges: twice / three times a day, mostly 3.5–6.5 °C
        const fridge = (name, perDay) => db.run("INSERT INTO fridges(location_id, name, min_c, max_c, readings_per_day, active, created_at) VALUES (?,?,2,8,?,1,?)", [home, name, perDay, at(40, 8)]).lastId;
        const fs = DEMO_FRIDGES.map(([name, perDay]) => fridge(name, perDay));
        const hours = [[8], [8, 20], [8, 14, 20]];
        for (let day = 29; day >= 0; day--) {
            fs.forEach((f, fi) => {
                for (const h of hours[fi === 0 ? 1 : 2]) {
                    if (day === 0 && h > now.getHours())
                        continue;
                    if (rnd() < 0.04)
                        continue; // a reading missed now and then
                    let t = Math.round((3.5 + rnd() * 3) * 10) / 10, action = null, mx = null;
                    if (fi === 0 && day === 12 && h === 8) {
                        t = 9.4;
                        mx = 10.1;
                        action = "الباب كان مفتوحاً طوال الليل: أُغلق، ونُقل الأنسولين لثلاجة اللقاحات، وأُبلغت الصيانة";
                    }
                    db.run("INSERT INTO fridge_readings(fridge_id, at, temp_c, min_c, max_c, out_of_range, action, user_id) VALUES (?,?,?,?,?,?,?,?)", [f, at(day, h, Math.floor(rnd() * 20)), t, mx != null ? 3.1 : null, mx, action ? 1 : 0, action, u1]);
                    readings++;
                }
            });
        }
        // an emergency cart (checked 25 days ago) and a ward-stock cupboard (never checked)
        const dept = db.get("SELECT id FROM departments WHERE location_id = ? AND active = 1 ORDER BY id LIMIT 1", [home])?.id ?? null;
        const stocked = db.all(`SELECT i.id FROM items i JOIN batches b ON b.item_id = i.id AND b.location_id = ? AND b.is_placeholder = 0 AND b.qty > 0
       WHERE i.active = 1 GROUP BY i.id ORDER BY (i.name LIKE '%أدرينالين%' OR i.name LIKE '%اتروبين%' OR i.name LIKE '%أتروبين%' OR i.name LIKE '%أميودارون%') DESC, SUM(b.qty) DESC LIMIT 10`, [home]);
        const cart = (name, kind, items) => {
            const id = db.run("INSERT INTO carts(location_id, department_id, name, kind, check_every_days, active, created_at) VALUES (?,?,?,?,30,1,?)", [home, dept, name, kind, at(60, 9)]).lastId;
            items.forEach((it, i) => db.run("INSERT INTO cart_items(cart_id, item_id, par_qty) VALUES (?,?,?)", [id, it.id, [2, 5, 10][i % 3]]));
            return id;
        };
        const c1 = cart(DEMO_CARTS[0], "emergency", stocked.slice(0, 6));
        cart(DEMO_CARTS[1], "ward_stock", stocked.slice(4, 10));
        const k = db.run("INSERT INTO cart_checks(cart_id, at, seal_no, status, note, user_id) VALUES (?,?,?,?,?,?)", [c1, at(25, 10), "S-20418", "ok", null, u1]).lastId;
        stocked.slice(0, 6).forEach((it, i) => db.run("INSERT INTO cart_check_lines(check_id, item_id, present, nearest_expiry, restocked) VALUES (?,?,?,?,0)", [k, it.id, [2, 5, 10][i % 3], toLocalDate(addDays(now, 40 + i * 60))]));
        // interventions
        const pats = db.all("SELECT p.id FROM patients p JOIN departments d ON d.id = p.department_id WHERE d.location_id = ? AND p.active = 1 ORDER BY p.id LIMIT 12", [home]);
        const anItem = (i) => stocked[i % Math.max(1, stocked.length)]?.id ?? null;
        const cases = [
            ["renal", "تصفية الكرياتينين 28 مل/د: الجرعة أعلى من المناسب", "تقليل الجرعة إلى النصف", "accepted", "major"],
            ["interaction", "تداخل بين مضاد التجلط ومسكن غير ستيرويدي", "استبدال المسكن بباراسيتامول", "accepted", "major"],
            ["dose", "الجرعة مكتوبة مرتين يومياً والمعتاد مرة", "مرة واحدة يومياً", "modified", "moderate"],
            ["duplicate", "مضادان حيويان من نفس المجموعة", "إيقاف أحدهما", "accepted", "moderate"],
            ["route", "الدواء الفموي مطلوب والمريض لا يبلع", "تحويله لشراب أو وريد", "accepted", "minor"],
            ["iv_compatibility", "لا يُعطى مع المحلول المكتوب في نفس الخط", "خط منفصل أو محلول ملحي", "accepted", "moderate"],
            ["allergy", "المريض لديه حساسية مسجلة لنفس المجموعة", "بديل من مجموعة أخرى", "accepted", "major"],
            ["indication", "لا يوجد سبب مكتوب لمضاد الحموضة", "إيقافه عند الخروج", "rejected", "minor"],
            ["monitoring", "يحتاج مستوى الدواء في الدم بعد الجرعة الرابعة", "طلب المستوى", "accepted", "moderate"],
            ["dose", "جرعة الأطفال محسوبة على وزن قديم", "إعادة الحساب على الوزن الحالي", "modified", "major"],
            ["other", "مدة العلاج غير مكتوبة", "تحديد المدة بسبعة أيام", "pending", "minor"],
            ["interaction", "دواءان يطيلان QT معاً", "رسم قلب ومتابعة", "pending", "moderate"],
        ];
        cases.forEach(([kind, problem, rec, outcome, sig], i) => {
            const when = at(28 - i * 2, 10 + (i % 6));
            db.run(`INSERT INTO interventions(at, location_id, patient_id, item_id, kind, problem, recommendation, prescriber, outcome, significance, user_id, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, [when, home, pats[i % Math.max(1, pats.length)]?.id ?? null, anItem(i), kind, problem, rec, ["د. أحمد سامي", "د. منى عادل", "د. كريم فؤاد"][i % 3], outcome, sig, u1, when]);
        });
        return { controlled, readings, interventions: cases.length };
    });
    return out;
}
/** Badges and PINs on the demo (release 1.8): each demo account gets a badge (printable from Admin → Users) and the PIN 1234. */
export const DEMO_PIN = "1234";
export function addDemoBadges(db) {
    const pin = hashShort(DEMO_PIN);
    let n = 0;
    DEMO_USERS.forEach((u, i) => {
        n += db.run("UPDATE users SET badge_code = ?, pin_hash = ? WHERE username = ? AND badge_code IS NULL", [`HPDE${String(i + 1).padStart(10, "0")}`, pin, u.username]).changes;
    });
    return n;
}
/**
 * Clinical extras on the demo (release 1.9): the latest few orders at the busiest pharmacy wait for a second
 * pharmacist's check (Clinical → Verify orders); items get a VEN class — the old system's high-risk and scheduled items
 * vital, vitamins and supplements non-essential, the rest essential.
 */
export function addDemoClinical(db) {
    const home = busiestPharmacy(db);
    if (!home)
        return { unverified: 0, ven: 0 };
    db.run("UPDATE medication_orders SET verified_at = COALESCE(verified_at, created_at)");
    const unverified = db.run(`UPDATE medication_orders SET verified_at = NULL, verified_by = NULL WHERE id IN (
      SELECT o.id FROM medication_orders o JOIN patients p ON p.id = o.patient_id JOIN departments d ON d.id = p.department_id
      WHERE d.location_id = ? AND o.status = 'active' AND p.active = 1 ORDER BY o.created_at DESC, o.id DESC LIMIT 4)`, [home]).changes;
    const ven = db.run(`UPDATE items SET ven = ${DEMO_VEN} WHERE ven IS NULL AND active = 1`).changes;
    return { unverified, ven };
}
/** The VEN class the demo gives an item, from its old class and its name (a guess). */
const DEMO_VEN = `CASE WHEN TRIM(class) IN ('عالية الخطورة', 'اصناف جدول') OR high_alert = 1 THEN 'V'
  WHEN name LIKE '%فيتامين%' OR name LIKE '%مكمل%' OR name LIKE '%فوار%' THEN 'N' ELSE 'E' END`;
/* ---------------- Leaving the demo (platform/real-use.ts) ---------------- */
/**
 * (1.75) A demo account: one of DEMO_USERS under its own name, or still with the password everyone can read in the
 * documentation. The administrator may have taken one of the names himself in the setup wizard (the demo then leaves his
 * account alone), and an account given both another name and another password has been made someone's own.
 */
export function isDemoAccount(u) {
    const d = DEMO_USERS.find((x) => x.username === u.username);
    if (DEMO_USERS.some((x) => x.name === u.display_name.trim()))
        return true;
    return !!d && verifyPassword(DEMO_PASSWORD, u.password_hash);
}
/** Takes the demo's badges and its PIN from the accounts that stay (the administrator's, if it carries a demo name). */
export function dropDemoBadges(db) {
    let n = 0;
    for (const u of db.all(`SELECT id, badge_code, pin_hash FROM users WHERE badge_code LIKE 'HPDE%' OR username IN (${DEMO_USERS.map((x) => `'${x.username}'`).join(",")})`)) {
        const badge = !!u.badge_code?.startsWith("HPDE"), pin = !!u.pin_hash && checkPinHash(DEMO_PIN, u.pin_hash);
        if (!badge && !pin)
            continue;
        db.run("UPDATE users SET badge_code = CASE WHEN ? THEN NULL ELSE badge_code END, pin_hash = CASE WHEN ? THEN NULL ELSE pin_hash END WHERE id = ?", [badge ? 1 : 0, pin ? 1 : 0, u.id]);
        n++;
    }
    return n;
}
/**
 * (1.75) What the demo made up in the hospital's setup, taken out before real use: its suppliers, product codes, prices,
 * example rules (marked "(demo example)"), dose limits, controlled and VEN classes, fridges, carts, and the old
 * system's test templates. Only what is still as the demo made it: a value or a name the hospital has changed is the
 * hospital's. The old system's own data (the catalogue, its high-risk class) stays. Returns how many of each went.
 */
export function removeDemoMadeUp(db) {
    return db.tx(() => {
        const out = {};
        out.suppliers = db.run(`DELETE FROM suppliers WHERE name IN (${DEMO_SUPPLIERS.map(() => "?").join(",")})`, DEMO_SUPPLIERS.map(([n]) => n)).changes;
        let codes = 0, prices = 0;
        for (const i of db.all("SELECT id, item_no, unit_price FROM items")) {
            codes += db.run("DELETE FROM item_barcodes WHERE code = ? AND item_id = ?", [demoGtin(i.item_no), i.id]).changes;
            if (i.unit_price != null && Math.abs(i.unit_price - demoPrice(i.item_no)) < 0.0001)
                prices += db.run("UPDATE items SET unit_price = NULL WHERE id = ?", [i.id]).changes;
        }
        out.productCodes = codes;
        out.prices = prices;
        out.exampleRules = db.run("DELETE FROM interaction_rules WHERE message LIKE '%(demo example)%'").changes
            + db.run("DELETE FROM item_renal_rules WHERE note LIKE '%(demo example)%'").changes;
        out.doseLimits = db.run(`UPDATE items SET dose_unit = NULL, max_single_dose = NULL, max_daily_dose = NULL, max_single_per_kg = NULL, max_daily_per_kg = NULL
      WHERE active_ingredient = 'باراسيتامول' AND strength IN ('500', '1000') AND dose_unit = 'mg'
        AND max_single_dose = 1000 AND max_daily_dose = 4000 AND max_single_per_kg = 15 AND max_daily_per_kg = 60`).changes;
        // (the unit the demo's kidney rules set on their items, now with nothing to limit)
        db.run(`UPDATE items SET dose_unit = NULL WHERE active_ingredient IN ('إينوكسابارين', 'سيبروفلوكساسين') AND dose_unit = 'mg'
      AND COALESCE(max_single_dose, max_daily_dose, max_single_per_kg, max_daily_per_kg) IS NULL AND id NOT IN (SELECT item_id FROM item_renal_rules)`);
        out.controlled = db.run(`UPDATE items SET controlled = NULL WHERE TRIM(class) = 'اصناف جدول' AND controlled = ${DEMO_CONTROLLED}`).changes;
        out.ven = db.run(`UPDATE items SET ven = NULL WHERE ven = ${DEMO_VEN}`).changes;
        const count = (sql, args) => db.run(sql, args).changes;
        out.fridges = DEMO_FRIDGES.reduce((n, [name, perDay]) => n + count("DELETE FROM fridges WHERE name = ? AND min_c = 2 AND max_c = 8 AND readings_per_day = ?", [name, perDay]), 0);
        out.carts = 0;
        for (const c of db.all(`SELECT id FROM carts WHERE name IN (${DEMO_CARTS.map(() => "?").join(",")})`, DEMO_CARTS)) {
            db.run("DELETE FROM cart_items WHERE cart_id = ?", [c.id]);
            out.carts += count("DELETE FROM carts WHERE id = ?", [c.id]);
        }
        let templates = 0;
        for (const [head, lines] of [["rx_templates", "rx_template_lines"], ["order_templates", "order_template_lines"]])
            for (const t of db.all(`SELECT id, name FROM ${head} WHERE active = 0`)) {
                if (!TEST_NAMES.has(t.name.trim().toLowerCase()))
                    continue;
                db.run(`DELETE FROM ${lines} WHERE template_id = ?`, [t.id]);
                templates += count(`DELETE FROM ${head} WHERE id = ?`, [t.id]);
            }
        out.testTemplates = templates;
        Object.assign(out, removeDemoAccreditation(db));
        out.inspectionPlaces = removeDemoPlaces(db);
        out.examplePolicies = removeDemoPolicies(db);
        return out;
    });
}
