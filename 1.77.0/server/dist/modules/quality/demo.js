import { addDays, toLocalDate, toLocalIso } from "../../lib/time.js";
import { withClock } from "../../platform/clock.js";
import { ageYears } from "../patients/scope.js";
import { initialsOf, medicinesOf, naranjoScore, tradeAndGeneric } from "./adr.js";
/** The names of the places the demo inspects, by which they are found again. */
const PLACES = ["الصيدلية", "مخزن الصيدلية"], WARD = "أدوية القسم — ";
/** Starting real use (platform/real-use.ts): the demo's places to inspect go; the hospital lists its own. */
export const removeDemoPlaces = (db) => db.run(`DELETE FROM inspection_areas WHERE every_days = 30 AND ((name = ? AND kind = 'pharmacy') OR (name = ? AND kind = 'store')
    OR (kind = 'ward' AND name IN (SELECT ? || name FROM departments))) AND id NOT IN (SELECT area_id FROM inspections)`, [...PLACES, WARD]).changes;
export function addDemoQuality(db, home, now = new Date()) {
    if (db.get("SELECT 1 FROM inspection_areas"))
        return { reactions: 0, errors: 0, inspections: 0 };
    const at = (daysBack, h, m = 0) => { const d = addDays(now, -daysBack); d.setHours(h, m, 0, 0); return toLocalIso(d > now ? now : d); };
    const day = (daysBack) => toLocalDate(addDays(now, -daysBack));
    const user = (name) => db.get("SELECT id, display_name FROM users WHERE username = ?", [name]);
    const pharm = user("pharm"), senior = user("senior") ?? pharm, manager = user("manager") ?? senior;
    const pats = db.all("SELECT p.* FROM patients p JOIN departments d ON d.id = p.department_id WHERE d.location_id = ? AND p.active = 1 AND EXISTS (SELECT 1 FROM medication_orders o WHERE o.patient_id = p.id AND o.status = 'active') ORDER BY p.id LIMIT 12", [home]);
    const depts = db.all("SELECT id, name FROM departments WHERE location_id = ? AND active = 1 ORDER BY id LIMIT 4", [home]);
    // (by the active ingredient, a stocked one first; none: the record names no medicine)
    const itemLike = (word) => db.get(`SELECT i.id, i.name, i.active_ingredient FROM items i WHERE i.active = 1 AND (i.active_ingredient LIKE ? OR i.name LIKE ?)
    ORDER BY (SELECT COUNT(*) FROM batches b WHERE b.item_id = i.id AND b.is_placeholder = 0) DESC, i.id LIMIT 1`, [`%${word}%`, `%${word}%`]);
    const out = { reactions: 0, errors: 0, inspections: 0 };
    db.tx(() => {
        // ---- side effects
        const reaction = (p, r) => {
            if (!p)
                return;
            const meds = withClock(addDays(now, -r.back), () => medicinesOf(db, p.id, home));
            const it = itemLike(r.suspect);
            let sus = meds.find((m) => m.itemId === it?.id);
            if (!sus && it)
                sus = { itemId: it.id, name: tradeAndGeneric(it.name, it.active_ingredient), strength: null, usedFor: null, dose: null, route: null, startedOn: day(r.started + 1), stoppedOn: null, batchNo: db.get("SELECT batch_no b FROM batches WHERE item_id = ? AND location_id = ? AND is_placeholder = 0 ORDER BY id LIMIT 1", [it.id, home])?.b ?? null };
            const answers = r.naranjo ? Object.fromEntries(r.naranjo.map((a, i) => [`q${i + 1}`, a])) : null;
            const sent = r.sentBack != null;
            const id = db.run(`INSERT INTO adr_reports(location_id, status, patient_id, initials, sex, weight_kg, age, description, started_on, stopped_on, dechallenge, rechallenge, outcome, serious, serious_reasons,
          reporter_kind, reporter_name, reporter_specialty, reporter_address, reported_on, comments, action_taken, prescriber, prescriber_told_at, prescriber_told_by, naranjo, naranjo_score, sent_on, sent_how, sent_reference, sent_by,
          closed_at, closed_by, closed_note, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [home, r.status, p.id, initialsOf(p.name), p.sex, p.weight_kg, ageYears(p.dob) == null ? null : String(ageYears(p.dob)), r.text, day(r.started), r.stopped == null ? null : day(r.stopped), r.dech, r.rech, r.outcome,
                r.serious, r.reasons ? JSON.stringify(r.reasons) : null, r.kind, r.reporter, r.specialty ?? null, "المستشفى التجريبي", day(r.back), p.diagnosis ?? null, r.done, r.doctor, r.told ? at(r.back, 12, 20) : null, r.told ? r.by : null,
                answers ? JSON.stringify(answers) : null, naranjoScore(answers), sent ? day(r.sentBack) : null, sent ? "online" : null, r.ref ?? null, sent ? senior?.id ?? null : null,
                r.status === "closed" ? at(Math.max(0, r.sentBack - 9), 11) : null, r.status === "closed" ? senior?.id ?? null : null, r.status === "closed" ? "تحسن المريض وخرج" : null, r.by, at(r.back, 12), at(r.sentBack ?? r.back, 12, 30)]).lastId;
            const line = (m, suspected) => db.run("INSERT INTO adr_medicines(report_id, suspected, item_id, name, strength, used_for, dose, route, started_on, stopped_on, batch_no) VALUES (?,?,?,?,?,?,?,?,?,?,?)", [id, suspected, m.itemId, m.name, m.strength, m.usedFor, m.dose, m.route, m.startedOn, suspected ? day(Math.min(r.started, r.back)) : m.stoppedOn, m.batchNo]);
            if (sus)
                line(sus, 1);
            for (const m of meds.filter((m) => m !== sus).slice(0, 4))
                line(m, 0);
            out.reactions++;
        };
        const [y, n, u] = ["yes", "no", "unknown"];
        reaction(pats[1], { back: 54, suspect: "سيفترياكسون", text: "طفح جلدي وحكة في الصدر والذراعين بعد ساعة من الجرعة الثانية", started: 54, stopped: 52, dech: y, rech: "not_retaken", outcome: "recovered", serious: n,
            kind: "pharmacist", reporter: pharm?.display_name ?? "Pharmacist", done: "أوقف الدواء، وأُعطي مضاد هيستامين، وصُرف بديل من مجموعة أخرى", doctor: "د. طارق حسني", told: true, naranjo: [y, y, y, u, n, u, u, u, n, y], status: "closed", sentBack: 53, ref: "DEMO-1041", by: pharm?.id ?? null });
        reaction(pats[3], { back: 17, suspect: "ليفوفلوكساسين", text: "احمرار الوجه والرقبة وانخفاض الضغط أثناء التسريب الوريدي", started: 17, stopped: 17, dech: y, rech: n, outcome: "recovered", serious: y, reasons: ["intervention", "prolonged"],
            kind: "physician", reporter: "د. منى الشافعي", specialty: "الباطنة", done: "أوقف التسريب، ثم أُعيد ببطء على مدى ساعتين مع مضاد هيستامين", doctor: "د. منى الشافعي", told: true, naranjo: [y, y, y, n, n, u, u, y, u, y], status: "sent", sentBack: 15, ref: "DEMO-1077", by: senior?.id ?? null });
        reaction(pats[5], { back: 6, suspect: "كلوبيدوغريل", text: "نزيف من اللثة وكدمات في الذراعين", started: 7, stopped: null, dech: u, rech: "not_retaken", outcome: "recovering", serious: y, reasons: ["hospitalization"],
            kind: "nurse", reporter: "هدى سمير", done: "أُجريت تحاليل السيولة، وأوقف الدواء حتى تظهر النتيجة", doctor: "د. كريم عادل", told: true, naranjo: [y, y, u, u, u, u, u, u, u, y], status: "draft", by: pharm?.id ?? null });
        reaction(pats[7], { back: 1, suspect: "ترامادول", text: "غثيان شديد ودوخة بعد الجرعة", started: 1, stopped: null, dech: u, rech: "not_retaken", outcome: "recovering", serious: n,
            kind: "pharmacist", reporter: pharm?.display_name ?? "Pharmacist", done: "أُبلغ الطبيب لمراجعة الجرعة", doctor: "", told: false, status: "draft", by: pharm?.id ?? null });
        // ---- errors, near misses and therapy problems: [days back, kind, reached, stage, type, category, medicine, factors, what happened, done, why, prevention, status]
        const E = [
            [118, "error", "no", "prescribing", "wrong_dose", "B", "باراسيتامول", ["calculation"], "جرعة طفل كُتبت بجرعة البالغ، ولاحظها الصيدلي عند المراجعة", "صُحّحت الجرعة مع الطبيب قبل الصرف", "الوزن غير مكتوب في الأمر", "كتابة الوزن في كل أوامر الأطفال", "closed"],
            [111, "error", "no", "dispensing", "wrong_medicine", "B", "دوبامين", ["look_alike", "interruption"], "جُهّز دوبامين بدل دوبيوتامين واكتُشف عند المراجعة الثانية", "استُبدل قبل خروجه من الصيدلية", "العبوتان متجاورتان على الرف", "فصل العبوتين ووضع ملصق التشابه", "closed"],
            [97, "error", "yes", "administration", "wrong_time", "C", "سيفترياكسون", ["workload", "handover"], "جرعة الثامنة مساءً أُعطيت في الحادية عشرة", "أُعيد ضبط مواعيد الجرعات التالية", "تسليم الشفت دون ذكر الجرعة المتأخرة", "إضافة الجرعات المتأخرة إلى نموذج التسليم", "closed"],
            [88, "error", "no", "transcribing", "wrong_route", "B", "ميترونيدازول", ["unclear_order"], "نُقل الأمر وريدياً وهو بالفم", "روجع الطبيب وصُحّح الأمر", "خط غير واضح في الأمر", "إدخال الأوامر مباشرة على النظام", "closed"],
            [80, "therapy_problem", "yes", "prescribing", "unnecessary", null, "برازول", ["missing_information"], "دواء للمعدة مستمر بعد انتهاء سببه", "أوقفه الطبيب", "لا يوجد تاريخ إيقاف في الأمر", "كتابة المدة مع كل أمر", "closed"],
            [71, "error", "yes", "administration", "omission", "D", "إينوكسابارين", ["shortage"], "لم تُعطَ جرعة المساء لعدم وجود الدواء في القسم", "أُعطيت الجرعة وتوبع المريض ليومين دون ضرر", "نفد مخزون القسم ولم يُطلب", "مراجعة مخزون القسم يومياً", "closed"],
            [62, "error", "no", "preparing", "wrong_label", "B", "كلوريد البوتاسيوم", ["labelling"], "محلول محضّر دون ملصق التحذير", "أُضيف الملصق قبل التسليم", "نفدت ملصقات التحذير", "حد أدنى لمخزون الملصقات", "closed"],
            [55, "error", "no", "storage", "expired", "B", "أدرينالين", ["storage"], "أمبول منتهي الصلاحية في عربة الطوارئ عند الفحص الشهري", "استُبدل في الحال", "لم يُسجَّل أقرب تاريخ عند آخر فحص", "كتابة أقرب تاريخ على ختم العربة", "closed"],
            [48, "error", "yes", "administration", "wrong_dose", "D", "إنسولين", ["verbal_order", "calculation"], "أُعطيت 12 وحدة بدل 10 بعد أمر شفهي", "قيس السكر كل ساعة ولم ينخفض", "الأمر الشفهي لم يُعَد قراءته", "إعادة قراءة كل أمر شفهي وكتابته", "closed"],
            [40, "error", "no", "prescribing", "allergy", "B", "أوجمنتين", ["missing_information"], "وُصف بنسلين لمريض لديه حساسية مسجلة", "استُبدل بعد إنذار النظام", "لم تُراجع الحساسية وقت الكتابة", "مراجعة الحساسية مع كل أمر جديد", "closed"],
            [33, "error", "yes", "monitoring", "monitoring", "D", "ديجوكسين", ["workload"], "لم يُطلب تحليل البوتاسيوم رغم وصفه من الطبيب", "طُلب التحليل وكان طبيعياً", "لا يوجد تذكير بالتحاليل", "إضافة التحليل إلى ورقة المتابعة", "analysed"],
            [26, "error", "yes", "dispensing", "wrong_form", "E", "ديلتيازيم", ["look_alike", "unfamiliar"], "صُرفت الأقراص العادية بدل ممتدة المفعول فانخفض ضغط المريض مؤقتاً", "أُعطي محلول وريدي وتحسن الضغط خلال ساعة", "الاسمان متشابهان في قائمة الأصناف", "كتابة ممتد المفعول في أول الاسم", "closed"],
            [20, "error", "no", "administration", "wrong_patient", "B", "سيفوتاكسيم", ["interruption"], "كاد الدواء يُعطى لمريض السرير المجاور، ولاحظت الممرضة اختلاف الاسم", "أُعيد الدواء إلى مريضه", "التحقق كان برقم السرير", "التحقق من الاسم والرقم قبل كل جرعة", "analysed"],
            [13, "error", "no", "prescribing", "wrong_duration", "A", "ميروبينيم", ["unclear_order"], "أمر مضاد حيوي بلا مدة", "سُئل الطبيب وكُتبت المدة", null, null, "new"],
            [9, "therapy_problem", "yes", "monitoring", "dose_high", null, "أميكاسين", [], "مستوى الدواء في الدم أعلى من المطلوب", "خُفضت الجرعة", null, null, "new"],
            [5, "error", "unknown", "administration", "wrong_rate", null, "أميودارون", ["equipment"], "سرعة التسريب على المضخة غير المكتوبة في الأمر", "ضُبطت السرعة وأُبلغ الطبيب", null, null, "new"],
            [2, "error", "no", "dispensing", "wrong_medicine", null, "كلوربرومازين", [], "عبوتان متشابهتان وُضعتا في نفس الدرج", "فُصلتا", null, null, "new"],
        ];
        E.forEach(([back, kind, reached, stage, type, category, med, factors, text, done, why, prevent, status], i) => {
            const anonymous = i === 8 || i === 16, reporter = anonymous ? null : (i % 3 ? pharm : senior)?.id ?? null;
            const analysed = status !== "new", when = anonymous ? `${day(back)}T00:00:00` : at(back, 9 + (i % 10), (i * 7) % 60);
            const review = at(Math.max(0, back - 3), 13), it = itemLike(med);
            const id = db.run(`INSERT INTO med_errors(ref, location_id, status, anonymous, reporter_id, reported_at, occurred_on, kind, reached, stage, type, category, department_id, patient_id, description, action_taken, factors, analysis,
          prevention, informed, analysed_by, analysed_at, closed_by, closed_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [`demo-quality-error-${String(i + 1).padStart(3, "0")}`, home, status, anonymous ? 1 : 0, reporter, when, day(back), kind, reached, stage, type, analysed ? category : null, depts[i % Math.max(1, depts.length)]?.id ?? null,
                anonymous || reached !== "yes" ? null : pats[i % Math.max(1, pats.length)]?.id ?? null, text, done, analysed ? JSON.stringify(factors) : null, why, prevent,
                analysed ? JSON.stringify({ prescriber: day(back), quality: day(Math.max(0, back - 3)), ...(category && category >= "D" ? { ptc: day(Math.max(0, back - 7)), leaders: day(Math.max(0, back - 3)) } : {}) }) : null,
                analysed ? manager?.id ?? null : null, analysed ? review : null, status === "closed" ? manager?.id ?? null : null, status === "closed" ? at(Math.max(0, back - 8), 14) : null, analysed ? review : when]).lastId;
            if (it)
                db.run("INSERT INTO med_error_items(error_id, item_id, name) VALUES (?,?,?)", [id, it.id, it.name]);
            out.errors++;
        });
        // ---- the places inspected: [name, kind, department, days since each inspection]
        const places = [
            [PLACES[0], "pharmacy", null, [92, 61, 31, 4]], [PLACES[1], "store", null, [88, 58, 29]],
            ...depts.slice(0, 3).map((x, i) => [`${WARD}${x.name}`, "ward", x.id, [[85, 55, 24], [79, 47], []][i]]),
        ];
        for (const [name, kind, dept, backs] of places) {
            const area = db.run("INSERT INTO inspection_areas(location_id, name, kind, department_id, every_days, active, created_at) VALUES (?,?,?,?,30,1,?)", [home, name, kind, dept, at(backs.length ? 95 : 6, 9)]).lastId;
            const checks = db.all(`SELECT id, text, text_ar FROM inspection_items WHERE active = 1 AND for_${kind} = 1 ORDER BY sort, id`);
            backs.forEach((back, k) => {
                const last = k === backs.length - 1;
                const n1 = db.run("INSERT INTO inspections(area_id, location_id, at, user_id, present, note) VALUES (?,?,?,?,?,NULL)", [area, home, at(back, 11, 10 * k), (k % 2 ? senior : pharm)?.id ?? null, kind === "ward" ? "هدى سمير" : null]).lastId;
                checks.forEach((c, i) => {
                    const no = i === (k * 5 + backs.length * 3) % checks.length || (k === 0 && i === 6);
                    const open = no && last, due = back - (kind === "store" ? 14 : 7);
                    db.run("INSERT INTO inspection_results(inspection_id, item_id, text, text_ar, result, note, action, due_on, closed_at, closed_by, closed_note) VALUES (?,?,?,?,?,?,?,?,?,?,?)", [n1, c.id, c.text, c.text_ar, no ? "no" : "yes", no ? "لم يتحقق عند المرور" : null, no ? "تصحيحه وإبلاغ المسؤول" : null, no ? day(due) : null,
                        no && !open ? at(back - 5, 12) : null, no && !open ? senior?.id ?? null : null, no && !open ? "تم التصحيح" : null]);
                });
                out.inspections++;
            });
        }
    });
    return out;
}
