import { addDays, toLocalDate, toLocalIso } from "../../lib/time.js";
import { catalogue, ingredientsOf, isSupply, looksConcentrated } from "./catalogue.js";
import { approve, propose } from "./formulary.js";
import { completeRecord, createRecord, openStock } from "./destruction.js";
import { safetyLists } from "./lists.js";
const TEXTS = {
    paracetamol: ["خافض للحرارة ومسكن للألم الخفيف والمتوسط", "تلف الكبد عند تجاوز الجرعة القصوى، طفح جلدي نادر"],
    omeprazole: ["قرحة المعدة والاثني عشر، ارتجاع المريء", "صداع، إسهال، نقص الماغنسيوم مع الاستعمال الطويل"],
    furosemide: ["الاستسقاء وارتشاح الرئة، ضغط الدم المرتفع", "نقص البوتاسيوم، جفاف، هبوط الضغط"],
    ceftriaxone: ["عدوى الجهاز التنفسي والبولي والدم الحساسة له", "حساسية، إسهال، لا يخلط مع المحاليل المحتوية على الكالسيوم"],
    metronidazole: ["العدوى اللاهوائية والأميبا", "غثيان، طعم معدني، يمنع معه الكحول"],
    enoxaparin: ["الوقاية من الجلطات الوريدية وعلاجها", "نزيف، نقص الصفائح الدموية"],
    amlodipine: ["ضغط الدم المرتفع، الذبحة الصدرية المستقرة", "تورم القدمين، صداع، احمرار الوجه"],
    metformin: ["السكري من النوع الثاني", "غثيان، إسهال، الحماض اللبني نادر في قصور الكلى"],
};
/** Who "approved" the demo's formulary and lists, and the reasons of its formulary requests: by these they are found again. */
const APPROVER = "لجنة الدواء والعلاج — د. منى عادل";
const REASONS = { first: "القائمة الأولى", later: "طلب من قسم الباطنة: لا يوجد بديل في القائمة", unused: "لم يُصرف منذ عام، ويوجد بديل في القائمة", stopped: "توقفت الشركة عن إنتاجه" };
const PAIRS = [["Anexate / Ranexa", [["انيكسات", "ANexate"], ["رانيكسا", "RANexa"]]],
    ["Colomycin / Colchicine", [["كولوميسين", "coloMYCIN"], ["كولشيسين", "colCHICINE"]]], ["Devarol / Cevarol", [["ديفارول", null], ["سيفارول", null]]], ["Dolphin / Folvin", [["دولفين", null], ["فولفين", null]]]];
export function addDemoAccreditation(db, now, home) {
    if (db.get("SELECT 1 FROM formulary_versions"))
        return null;
    const day = (n) => toLocalDate(addDays(now, -n)), at = (n, h) => toLocalIso(new Date(addDays(now, -n).setHours(h, 0, 0, 0)));
    const uid = (u) => db.get("SELECT id FROM users WHERE username = ?", [u])?.id ?? null;
    const manager = uid("manager"), senior = uid("senior"), pharm = uid("pharm");
    return db.tx(() => {
        for (const k of ["formulary", "safety_lists", "destruction_records", "ddd_report", "gahar_binder"])
            db.run("INSERT OR REPLACE INTO settings(key, value) VALUES (?, '1')", [`feature.${k}`]);
        const meds = catalogue(db, "active = 1").filter((i) => !isSupply(i));
        for (const i of meds) {
            const inns = ingredientsOf(i).inns, t = inns.length === 1 ? TEXTS[inns[0]] : undefined;
            if (t)
                db.run("UPDATE items SET indications = COALESCE(indications, ?), side_effects = COALESCE(side_effects, ?) WHERE id = ?", [t[0], t[1], i.id]);
        }
        // the formulary: the whole catalogue but a few, then a second version
        const later = meds.filter((_, n) => n % 47 === 11).slice(0, 4), never = meds.filter((_, n) => n % 47 === 23).slice(0, 5).map((i) => i.id);
        const first = meds.filter((i) => !later.includes(i) && !never.includes(i.id)).map((i) => i.id);
        propose(db, first, "add", REASONS.first, manager, at(200, 11));
        approve(db, { version: "1.0", approvedOn: day(195), approvedBy: APPROVER, note: null }, manager, at(195, 13));
        propose(db, later.map((i) => i.id), "add", REASONS.later, senior, at(50, 10));
        if (first[30])
            propose(db, [first[30]], "remove", REASONS.unused, senior, at(48, 10));
        approve(db, { version: "1.1", approvedOn: day(40), approvedBy: APPROVER, note: "اجتماع اللجنة الدوري" }, manager, at(40, 13));
        if (first[60])
            propose(db, [first[60]], "remove", REASONS.stopped, pharm, at(3, 12));
        // look-alike names of the catalogue, two with tall-man letters
        const find = (n) => meds.find((i) => i.name.trim().startsWith(n) && !i.lasa_group);
        for (const [g, names] of PAIRS) {
            const found = names.map(([n, tall]) => ({ i: find(n), tall }));
            if (found.every((f) => f.i))
                for (const f of found)
                    db.run("UPDATE items SET lasa_group = COALESCE(lasa_group, ?), tall_man_name = COALESCE(tall_man_name, ?) WHERE id = ?", [g, f.tall, f.i.id]);
        }
        const s = safetyLists(db, day(0));
        // potassium and magnesium: one decided, the others left as suggestions to decide
        if (s.suggested[0])
            db.run("UPDATE items SET concentrated_electrolyte = 1, high_alert = 1 WHERE id = ?", [s.suggested[0].id]);
        for (const [list, ago] of [["high_alert", 120], ["lasa", 400]]) {
            const ids = safetyLists(db, day(0)).ids[list];
            if (ids.length)
                db.run("INSERT INTO safety_list_approvals(list, approved_on, approved_by, note, item_ids, user_id, at) VALUES (?,?,?,?,?,?,?)", [list, day(ago), APPROVER, null, JSON.stringify(ids), manager, at(ago, 13)]);
        }
        // destruction: what was written off before is in last month's minutes; the rest waits, some of it in a draft
        const committee = [{ name: "د. منى عادل", job: "مدير الصيدلية" }, { name: "أ. حسام فتحي", job: "مكافحة العدوى" }, { name: "أ. سمير نبيل", job: "الشؤون الإدارية" }];
        const base = { place: "محرقة النفايات الطبية بالمستشفى", method: "حرق في محرقة النفايات الطبية", committee, note: null };
        const line = (o) => ({ source: o.source, batchId: o.batchId, movementId: o.movementId, qty: o.qty, reason: o.reason });
        const old = openStock(db, home, day(0)).filter((o) => o.source === "written_off" && !o.controlled && o.at < at(22, 0));
        let done = 0;
        if (old.length) {
            const id = createRecord(db, home, { ...base, heldOn: day(20), reference: "خطاب إدارة الصيدلة رقم 118", lines: old.slice(0, 40).map(line) }, manager, at(21, 10));
            completeRecord(db, id, manager, null, at(20, 12));
            done++;
        }
        const wait = openStock(db, home, day(0)).slice(0, 5);
        if (wait.length)
            createRecord(db, home, { ...base, heldOn: day(0), reference: null, lines: wait.map(line) }, senior, at(1, 11));
        // a shortage notice
        const none = db.all(`SELECT i.id FROM items i JOIN formulary_items f ON f.item_id = i.id WHERE i.ven IN ('V', 'E')
      AND EXISTS (SELECT 1 FROM batches b WHERE b.item_id = i.id AND b.location_id = ?) AND NOT EXISTS (SELECT 1 FROM batches b WHERE b.item_id = i.id AND b.location_id = ? AND b.is_placeholder = 0 AND b.qty > 0) ORDER BY i.id LIMIT 3`, [home, home]);
        if (none.length) {
            const n = db.run("INSERT INTO shortage_notices(location_id, at, note, user_id) VALUES (?,?,?,?)", [home, at(6, 9), "برجاء كتابة البديل حتى توافر الصنف", senior]).lastId;
            for (const x of none)
                db.run("INSERT INTO shortage_notice_lines(notice_id, item_id, out_since, alternative, expected) VALUES (?,?,?,?,?)", [n, x.id, day(9), "البديل المتاح من نفس المجموعة: راجع الصيدلي", "خلال أسبوعين"]);
        }
        return { medicines: first.length, destroyed: done };
    });
}
/**
 * Starting real use (platform/real-use.ts): the formulary and the lists no committee approved, and the item details
 * written for the demo, go; what the hospital approved itself stays, whole.
 */
export function removeDemoAccreditation(db) {
    const out = {};
    // the hospital's first version of its own approved the whole list as it stood: what the demo had put on it is its now
    const own = db.get("SELECT id FROM formulary_versions WHERE approved_by <> ? ORDER BY id LIMIT 1", [APPROVER]);
    const demoVersions = "SELECT id FROM formulary_versions WHERE approved_by = ?";
    if (own)
        db.run(`UPDATE formulary_items SET version_id = ? WHERE version_id IN (${demoVersions})`, [own.id, APPROVER]);
    else
        db.run(`DELETE FROM formulary_items WHERE version_id IN (${demoVersions})`, [APPROVER]);
    const reasons = Object.values(REASONS);
    db.run(`DELETE FROM formulary_changes WHERE version_id IN (${demoVersions}) OR (version_id IS NULL AND reason IN (${reasons.map(() => "?").join(",")}))`, [APPROVER, ...reasons]);
    db.run("DELETE FROM formulary_changes WHERE version_id IS NULL AND kind = 'remove' AND item_id NOT IN (SELECT item_id FROM formulary_items)");
    out.formularyVersions = db.run("DELETE FROM formulary_versions WHERE approved_by = ?", [APPROVER]).changes;
    out.listApprovals = db.run("DELETE FROM safety_list_approvals WHERE approved_by = ?", [APPROVER]).changes;
    const approved = (list) => new Set(db.all("SELECT item_ids AS ids FROM safety_list_approvals WHERE list = ?", [list]).flatMap((a) => JSON.parse(a.ids)));
    const lasa = approved("lasa"), high = approved("high_alert");
    out.lookAlike = 0;
    for (const [group, names] of PAIRS)
        for (const [name, tall] of names)
            for (const i of db.all("SELECT id, name FROM items WHERE lasa_group = ?", [group])) {
                if (!i.name.trim().startsWith(name) || lasa.has(i.id))
                    continue;
                out.lookAlike += db.run("UPDATE items SET lasa_group = NULL, tall_man_name = CASE WHEN tall_man_name = ? THEN NULL ELSE tall_man_name END WHERE id = ?", [tall, i.id]).changes;
            }
    // the concentrated electrolyte the demo decided on: back to a suggestion to decide
    const first = catalogue(db, "active = 1").find((i) => looksConcentrated(i, ingredientsOf(i)));
    out.concentrated = first && first.concentrated_electrolyte === 1 && !high.has(first.id)
        ? db.run("UPDATE items SET concentrated_electrolyte = NULL, high_alert = CASE WHEN TRIM(class) = 'عالية الخطورة' THEN 1 ELSE 0 END WHERE id = ?", [first.id]).changes : 0;
    out.itemTexts = 0;
    for (const [use, effects] of Object.values(TEXTS)) {
        out.itemTexts += db.run("UPDATE items SET indications = NULL WHERE indications = ?", [use]).changes;
        db.run("UPDATE items SET side_effects = NULL WHERE side_effects = ?", [effects]);
    }
    return out;
}
