import { addDays, toLocalDate, toLocalIso } from "../../lib/time.js";
/** Ends every title the demo writes, by which they are found again. */
const EXAMPLE = " (مثال للتجربة)";
/** Starting real use (platform/real-use.ts): the demo's example policies go; the hospital's own stay. */
export function removeDemoPolicies(db) {
    const ids = db.all("SELECT id FROM policies WHERE title LIKE ?", [`%${EXAMPLE}`]).map((r) => r.id);
    for (const id of ids) {
        for (const t of ["policy_files", "policy_reads"])
            db.run(`DELETE FROM ${t} WHERE version_id IN (SELECT id FROM policy_versions WHERE policy_id = ?)`, [id]);
        db.run("DELETE FROM policy_versions WHERE policy_id = ?", [id]);
        db.run("DELETE FROM policies WHERE id = ?", [id]);
    }
    return ids.length;
}
export function addDemoDesk(db, home, now = new Date()) {
    if (!home || db.get("SELECT 1 FROM shift_handovers") || db.get("SELECT 1 FROM policies"))
        return { handovers: 0, tasks: 0, questions: 0, policies: 0 };
    const when = (back, h, m = 0) => { const d = addDays(now, -back); d.setHours(h, m, 0, 0); return d; };
    const at = (back, h, m = 0) => { const d = when(back, h, m); return toLocalIso(d > now ? now : d); };
    const day = (back) => toLocalDate(addDays(now, -back));
    const user = (n) => db.get("SELECT id, display_name n FROM users WHERE username = ?", [n]);
    const pharm = user("pharm"), senior = user("senior") ?? pharm, manager = user("manager") ?? senior;
    if (!pharm || !senior || !manager)
        return { handovers: 0, tasks: 0, questions: 0, policies: 0 };
    const pats = db.all("SELECT p.id, p.department_id AS dept FROM patients p JOIN departments d ON d.id = p.department_id WHERE d.location_id = ? AND p.active = 1 ORDER BY p.id LIMIT 8", [home]);
    const items = db.all("SELECT DISTINCT i.id, i.name FROM items i JOIN batches b ON b.item_id = i.id WHERE b.location_id = ? AND b.is_placeholder = 0 AND i.active = 1 ORDER BY i.id LIMIT 40", [home]);
    const depts = db.all("SELECT id FROM departments WHERE location_id = ? AND active = 1 ORDER BY id LIMIT 4", [home]);
    const out = { handovers: 0, tasks: 0, questions: 0, policies: 0 };
    db.tx(() => {
        /* ---- handovers: morning and evening, the last one waiting */
        const note = (h, back, hour, text, x) => db.run("INSERT INTO shift_notes(location_id, handover_id, text, urgent, patient_id, item_id, department_id, created_by, created_at, updated_at, done_at, done_by, done_note) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)", [home, h, text, x.urgent ? 1 : 0, x.patient ?? null, x.item ?? null, x.dept ?? null, x.by, at(back, hour), at(back, hour), x.done ? at(x.done[0], x.done[1]) : null, x.done ? x.done[2] : null, x.done ? x.done[3] : null]);
        const names = items.slice(3, 6).map((i) => i.name);
        let last = 0;
        for (let back = 14; back >= 0; back--) {
            const from = back % 2 ? pharm : senior, to = back % 2 ? senior : pharm;
            const figures = [{ key: "verify", n: 2 + (back % 3), names: [] }, ...(back % 4 === 0 ? [{ key: "out", n: 1, names: names.slice(0, 1) }] : []), ...(back % 5 === 0 ? [{ key: "fridges", n: 1, names: ["ثلاجة الأنسولين"] }] : [])];
            const t = back === 0 ? toLocalIso(addDays(now, 0)) : at(back, 20);
            if (back === 0 && now.getHours() < 8)
                break;
            last = db.run("INSERT INTO shift_handovers(location_id, at, from_user_id, figures, received_at, received_by) VALUES (?,?,?,?,?,?)", [home, back === 0 ? at(0, 8) : t, from.id, JSON.stringify(figures), back === 0 ? null : at(back, 20, 10 + back), back === 0 ? null : to.id]).lastId;
            out.handovers++;
            if (back === 9)
                note(last, 9, 18, "أُرسل طلب تحويل للأصناف الناقصة إلى المخزن الرئيسي، يُتابع وصوله صباحًا", { by: from.id, done: [8, 10, to.id, "وصل التحويل واستُلم"] });
            if (back === 4)
                note(last, 4, 19, "اتصل القسم بخصوص جرعة ناقصة، وسُلّمت باليد", { dept: depts[1]?.id, by: from.id, done: [4, 21, to.id, null] });
        }
        note(last, 1, 19, "الطبيب سيغيّر أمر هذا المريض بعد نتيجة المزرعة: راجعوا الأمر قبل صرف الجرعة التالية", { urgent: true, patient: pats[2]?.id, by: senior.id });
        note(last, 1, 18, "الكمية الباقية تكفي حتى الغد فقط، والتوريد متوقع صباحًا", { item: items[4]?.id, by: senior.id });
        note(last, 2, 17, "القسم يطلب مراجعة رصيد الأدوية لديه مع التمريض", { dept: depts[0]?.id, by: pharm.id });
        /* ---- tasks: nothing that the fridges, inspections or controlled counts already remind about */
        const task = (title, repeat, due, x = {}) => {
            const id = db.run("INSERT INTO tasks(location_id, title, note, user_id, repeat, due_at, anchor, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)", [home, title, x.note ?? null, x.user ?? null, repeat, toLocalIso(due), due.getDate(), senior.id, at(20, 9), at(20, 9)]).lastId;
            for (const [d, t, by] of x.done ?? [])
                db.run("INSERT INTO task_done(task_id, location_id, due_at, done_at, done_by) VALUES (?,?,?,?,?)", [id, home, d, t, by]);
            out.tasks++;
        };
        const ahead = (days, h) => when(-days, h);
        task("التأكد من وجود لفة ملصقات احتياطية وورق للطابعة", "day", when(0, 23), { done: [3, 2, 1].map((b) => [at(b, 23), at(b, 20, b * 7), b % 2 ? pharm.id : senior.id]) });
        task("إرسال قائمة الأصناف القريبة من انتهاء الصلاحية إلى الأقسام", "week", ahead(2, 12), { note: "تُطبع من المخزون ← انتهاء الصلاحية", done: [[at(5, 12), at(5, 11, 30), senior.id]] });
        task("الرد على إدارة المشتريات بخصوص موعد التوريد القادم", "none", when(1, 14), { user: senior.id });
        task("مراجعة أسعار الأصناف الجديدة مع المشتريات", "month", ahead(9, 13));
        /* ---- questions about medicines */
        const ask = (back, h, q) => {
            const id = db.run(`INSERT INTO drug_questions(location_id, asked_at, asker_kind, asker_name, department_id, patient_id, question, category, urgency, answer, refs, minutes, answered_by, answered_at, checked_by, checked_at, created_by, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [home, at(back, h), q.kind, q.name, q.dept ?? null, q.patient ?? null, q.text, q.category, q.urgency, q.answer ?? null, q.refs ?? null, q.minutes ?? null,
                q.answer ? q.by : null, q.answer ? at(back, h, Math.min(59, q.minutes ?? 20)) : null, q.checked ?? null, q.checked ? at(Math.max(0, back - 1), 10) : null, q.by ?? pharm.id, at(back, h), at(back, h)]).lastId;
            const it = q.item == null ? undefined : items[q.item];
            if (it)
                db.run("INSERT INTO drug_question_items(question_id, item_id, name) VALUES (?,?,?)", [id, it.id, it.name]);
            out.questions++;
        };
        const leaflet = "النشرة الداخلية للعبوة", web = "موقع هيئة الدواء المصرية";
        ask(24, 11, { kind: "nurse", name: "هدى سمير", dept: depts[0]?.id, item: 2, text: "كيف يُحفظ الدواء بعد فتح العبوة؟", category: "storage", urgency: "today", answer: "كما هو مكتوب في قسم الحفظ بالنشرة: أُرسلت صورة منه إلى القسم، ويُكتب تاريخ الفتح على العبوة", refs: leaflet, minutes: 10, by: pharm.id, checked: senior.id });
        ask(16, 13, { kind: "doctor", name: "د. كريم عادل", dept: depts[1]?.id, item: 7, text: "ما البديل المتوفر لدينا إذا نفد هذا الصنف؟", category: "alternative", urgency: "now", answer: "عُرضت على الطبيب الأصناف المتوفرة بنفس المادة الفعالة من شاشة المخزون، واختار البديل بنفسه", refs: "قائمة أدوية المستشفى", minutes: 5, by: senior.id, checked: manager.id });
        ask(9, 9, { kind: "patient", name: "أسرة مريض", item: 5, text: "هل يمكن أخذ الدواء مع الطعام؟", category: "administration", urgency: "today", answer: "شُرحت لهم التعليمات المكتوبة في النشرة، وطُبعت نشرة المريض من النظام", refs: leaflet, minutes: 8, by: pharm.id });
        ask(3, 12, { kind: "doctor", name: "د. منى الشافعي", dept: depts[2]?.id, item: 9, text: "هل صدر تحذير جديد بخصوص هذا الدواء؟", category: "side_effect", urgency: "days", answer: "روجعت التحذيرات المنشورة وأُرسل الرابط إلى الطبيبة", refs: web, minutes: 25, by: senior.id });
        ask(0, Math.max(0, now.getHours() - 1), { kind: "nurse", name: "سارة محمود", dept: depts[0]?.id, patient: pats[1]?.id, item: 11, text: "هل يمكن طحن هذه الأقراص لمريض يتغذى بالأنبوب؟", category: "administration", urgency: "now", by: pharm.id });
        /* ---- policies and training */
        const policy = (title, category, standard, body, from, review, readBy) => {
            const id = db.run("INSERT INTO policies(title, category, standard, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?)", [title + EXAMPLE, category, standard, manager.id, at(from, 10), at(from, 10)]).lastId;
            const v = db.run("INSERT INTO policy_versions(policy_id, version, status, effective_on, review_on, body, created_by, created_at, updated_at, published_by, published_at) VALUES (?,1,'published',?,?,?,?,?,?,?,?)", [id, day(from), toLocalDate(addDays(now, review)), body, manager.id, at(from, 10), at(from, 11), manager.id, at(from, 11)]).lastId;
            for (const [u, back] of readBy)
                db.run("INSERT INTO policy_reads(version_id, user_id, at) VALUES (?,?,?)", [v, u, at(back, 12)]);
            out.policies++;
        };
        policy("تسليم وتسلّم الوردية بين الصيادلة", "staff", null, "هذا نص مثال للتجربة: يكتب كل مستشفى سياساته بنفسه.\n\n1. يكتب الصيدلي في نهاية ورديته ما يجب أن يعرفه من يليه، ثم يضغط زر التسليم.\n2. يقرأ الصيدلي التالي التسليم قبل بدء العمل ويضغط زر الاستلام.\n3. ما لم يُنجز ينتقل إلى الوردية التالية حتى يُنجز.", 120, 245, [[senior.id, 110], [pharm.id, 108], [manager.id, 120]]);
        policy("التعامل مع الأدوية عالية الخطورة", "high_alert", "MMS.06", "هذا نص مثال للتجربة: يكتب كل مستشفى سياساته بنفسه.\n\n1. قائمة الأدوية عالية الخطورة معتمدة وتُراجع كل عام (السلامة ← القوائم).\n2. تُحفظ منفصلة وعليها ملصق التحذير.\n3. يراجع صيدلي ثانٍ صرفها.", 60, 305, [[senior.id, 58], [manager.id, 60]]);
        policy("استدعاء الأدوية والأدوية المنتهية والتالفة", "storage", "MMS.08", "هذا نص مثال للتجربة: يكتب كل مستشفى سياساته بنفسه.\n\n1. عند وصول إشعار استدعاء توقف التشغيلة فورًا في كل الصيدليات (المخزون ← الاستدعاء والإيقاف).\n2. تُعزل الكميات وتوضع عليها علامة.\n3. تُعدم أو تُرد إلى المورد بمحضر.", 350, 12, [[senior.id, 340], [pharm.id, 338], [manager.id, 350]]);
        for (const u of [pharm, senior])
            db.run("INSERT INTO training_records(user_id, topic, standard, held_on, trainer, result, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)", [u.id, "التعامل مع الأدوية عالية الخطورة", "MMS.06", day(57), manager.n, u === senior ? "passed" : "attended", manager.id, at(57, 14), at(57, 14)]);
        db.run("INSERT INTO training_records(person, topic, held_on, trainer, result, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)", ["مساعد الصيدلي أمين فؤاد", "ترتيب الأرفف وقراءة تواريخ الصلاحية", day(30), senior.n, "attended", senior.id, at(30, 13), at(30, 13)]);
    });
    return out;
}
