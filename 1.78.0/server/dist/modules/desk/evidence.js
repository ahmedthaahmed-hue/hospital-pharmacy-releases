// What the pharmacy desk shows for GAHAR's medication standards (Records → GAHAR evidence, modules/gahar/evidence.ts).
// The policies, the training files and the references stay the hospital's to judge: what is here only shows them. No
// question, answer or patient goes into the binder; a policy's title and a person's training do.
import { addEvidence } from "../gahar/evidence.js";
import { STANDARDS } from "../gahar/standards.js";
import { policiesInForce, trainingRows } from "./policies.js";
import { questionFigures } from "./questions.js";
const todo = (...x) => x.filter(([c]) => c).map(([, m]) => m.text);
const LONG = 60;
/** The evidence that is a policy, and the evidence that is staff who know or were trained (modules/gahar/standards.ts). */
export const POLICY_EVIDENCE = { "MMS.01": [1], "MMS.03": [1], "MMS.04": [2], "MMS.05": [1], "MMS.06": [1], "MMS.07": [1], "MMS.08": [1], "MMS.09": [1], "MMS.10": [1], "MMS.11": [1], "MMS.17": [1] };
export const TRAINING_EVIDENCE = { "MMS.06": [4], "MMS.07": [3], "MMS.08": [2], "MMS.09": [2], "MMS.10": [2] };
addEvidence({ key: "policies", title: "Policies and who has read them", feature: "policies", shows: POLICY_EVIDENCE, link: "/desk?tab=policies",
    build: (c) => {
        const all = policiesInForce(c.d, c.today), named = new Set(all.map((x) => x.policy.standard)), missing = Object.keys(POLICY_EVIDENCE).filter((s) => !named.has(s));
        const due = all.filter((x) => x.review === "due").length, unread = all.filter((x) => x.readBy < x.of).length;
        return { figures: [{ label: "Policies in force", value: all.length }, { label: "Read by everyone", value: all.length - unread }, { label: "Due for review", value: due }],
            todo: todo([missing.length > 0, { text: `Standards that no policy here is marked for: ${missing.join(", ")}` }], [due > 0, { text: `Policies past the date of their review: ${due}` }], [unread > 0, { text: `Policies that not all the staff have read: ${unread}` }]),
            ...(all.length ? { table: { title: "Policies and procedures", columns: [{ title: "Policy", data: true }, { title: "Standard", data: true }, { title: "Version", num: true }, { title: "In force from", data: true }, { title: "Next review", data: true }, { title: "Read by", data: true }],
                    rows: all.slice(0, LONG).map((x) => [x.policy.title, x.policy.standard ?? "—", x.version.version, x.version.effective_on, x.version.review_on ?? "—", `${x.readBy} / ${x.of}`]), ...(all.length > LONG ? { more: all.length - LONG } : {}) } } : {}) };
    } });
addEvidence({ key: "training", title: "Staff training", feature: "policies", shows: TRAINING_EVIDENCE, link: "/desk?tab=training",
    build: (c) => {
        // the period's, and those still the newest on their topic from before it: a yearly training is evidence all year
        const from = `${Number(c.to.slice(0, 4)) - 1}${c.to.slice(4)}`;
        const rows = trainingRows(c.d, "t.held_on > ? AND t.held_on <= ?", [from < c.from ? from : c.from, c.to]);
        const again = rows.filter((r) => r.result === "repeat" && !rows.some((x) => x.topic === r.topic && x.person === r.person && x.heldOn > r.heldOn)).length;
        const topics = [...new Map(rows.map((r) => [`${r.topic}\n${r.heldOn}\n${r.trainer}`, r])).values()].map((r) => ({ ...r, people: rows.filter((x) => x.topic === r.topic && x.heldOn === r.heldOn && x.trainer === r.trainer).length }));
        const missing = Object.keys(TRAINING_EVIDENCE).filter((s) => !rows.some((r) => r.standard === s));
        return { figures: [{ label: "Trainings in the last year", value: topics.length }, { label: "People trained", value: new Set(rows.map((r) => r.person)).size }],
            todo: todo([missing.length > 0, { text: `Standards with no training here in the last year: ${missing.join(", ")}` }], [again > 0, { text: `People who have to repeat a training: ${again}` }]),
            ...(topics.length ? { table: { title: "Staff training", columns: [{ title: "Topic", data: true }, { title: "Standard", data: true }, { title: "Date", data: true }, { title: "Trainer", data: true }, { title: "People", num: true }],
                    rows: topics.slice(0, LONG).map((r) => [r.topic, r.standard ?? "—", r.heldOn, r.trainer, r.people]), ...(topics.length > LONG ? { more: topics.length - LONG } : {}) } } : {}) };
    } });
// The handbook's medication chapter asks for no drug information log by name; it asks for references at hand, and the
// log shows them in use (docs/DESK.md).
addEvidence({ key: "drug_info", title: "Medicine questions answered", feature: "drug_info", shows: { "MMS.01": [4] }, link: "/desk?tab=questions",
    build: (c) => {
        const f = questionFigures(c.d, c.loc, c.from, c.to);
        return { figures: [{ label: "Questions asked", value: f.total }, { label: "Answered, with their references", value: f.withRefs }, { label: "Answers checked by a second pharmacist", value: f.checked }, { label: "Median time to find an answer (minutes)", value: f.medianMinutes ?? "—" }],
            todo: todo([!f.total, { text: "No question about medicines was recorded in this period" }], [f.open > 0, { text: `Questions about medicines not answered yet: ${f.open}` }]),
            ...(f.categories.length ? { table: { title: "Questions by subject", columns: [{ title: "Subject" }, { title: "Questions", num: true }], rows: f.categories.map((x) => [SUBJECT[x.key] ?? x.key, x.n]) } } : {}) };
    } });
/** (the same words as the screen: web/src/pages/desk/lists.ts) */
export const SUBJECT = { dose: "Dose", administration: "How to give it", iv: "IV preparation and compatibility", interaction: "Interaction", side_effect: "Side effects", pregnancy: "Pregnancy and breastfeeding", kidney_liver: "Kidney or liver disease",
    children: "Children", alternative: "Substitute", availability: "Availability", identification: "Identifying a medicine", storage: "Storage and stability", poisoning: "Poisoning and overdose", other: "Other" };
if (Object.keys({ ...POLICY_EVIDENCE, ...TRAINING_EVIDENCE }).some((k) => !STANDARDS.some((s) => s.code === k)))
    throw new Error("desk/evidence.ts names a standard that is not in standards.ts");
