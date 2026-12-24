// /api/safety: the hospital's own clinical safety rules (core/safety.ts) and the safety alert log.
//   rules      interaction rules between ingredients or item classes — everyone reads them, "Maintain clinical safety
//              rules" changes them
//   items      the safety details of items: high-alert, look-alike (tall-man name, LASA group), dose limits
//   alerts     the log of alerts pharmacists went ahead despite (and cancelled) — with "See reports"
//   check      the alerts for medicines before they are ordered (the order form shows them as it is filled in)
//   renal      (1.67) the kidney rules of items, and a patient's creatinine clearance (feature "Kidney dose checks")
import { foldLike } from "../../lib/fold.js";
import { z } from "zod";
import { db } from "../../db/index.js";
import { audit, can, HttpError, notFound, parse, requirePerm, zDate, zId } from "../../lib/http.js";
import { nowIso } from "../../lib/time.js";
import { infusionDose, recordIntervention, safetyAlerts } from "../../core/safety.js";
import { packRenalView } from "../../core/pack-limits.js";
import { applicableRules, patientKidney, renalRules } from "../../core/renal.js";
import { patientInLocation } from "../patients/scope.js";
import { featureOn, requireFeature } from "../../core/feature-gate.js";
import { arabicIn, buildVocab, decide, describe, describeAr, heldArabic, knowledge, proposals, declinedProposals, reconsider, SECTION_OF, SECTIONS, shippedPack, splitInn, suggestItem } from "../../core/knowledge.js";
const zRenalRule = z.object({
    crclBelow: z.coerce.number({ message: "Creatinine clearance must be a number" }).finite().gt(0, "Give the creatinine clearance the rule starts below").max(200, "A creatinine clearance above 200 mL/min looks wrong"),
    action: z.enum(["avoid", "limit", "review"], { message: "Choose what the rule does" }),
    maxSingleDose: z.preprocess((v) => (v === "" || v == null ? null : Number(v)), z.number({ message: "Most per dose must be a number" }).finite().positive("Most per dose must be greater than zero").nullable()).optional(),
    maxDailyDose: z.preprocess((v) => (v === "" || v == null ? null : Number(v)), z.number({ message: "Most per day must be a number" }).finite().positive("Most per day must be greater than zero").nullable()).optional(),
    maxDailyPerKg: z.preprocess((v) => (v === "" || v == null ? null : Number(v)), z.number({ message: "Most per kg per day must be a number" }).finite().positive("Most per kg per day must be greater than zero").nullable()).optional(),
    note: z.string().trim().max(300).nullish().transform((v) => v || null),
}).refine((r) => r.action !== "limit" || [r.maxSingleDose, r.maxDailyDose, r.maxDailyPerKg].some((v) => v != null), "A dose limit rule needs at least one limit");
const renalView = (r) => ({ id: r.id, crclBelow: r.crcl_below, action: r.action, maxSingleDose: r.max_single_dose, maxDailyDose: r.max_daily_dose,
    maxDailyPerKg: r.max_daily_per_kg, note: r.note });
// (1.74) "group": a drug group of the starter pack's vocabulary (Safety → Drug groups)
const zSide = z.object({ kind: z.enum(["ingredient", "class", "group"], { message: "Choose ingredient, class or group" }), value: z.string().trim().min(2, "Enter the ingredient, class or group").max(120) });
const zRule = z.object({
    a: zSide, b: zSide,
    severity: z.enum(["minor", "moderate", "major", "contraindicated"], { message: "Choose the severity" }),
    message: z.string().trim().min(3, "Say what the interaction does").max(300),
    advice: z.string().trim().max(300).nullish().transform((v) => v || null),
    active: z.boolean().optional(),
});
const num = (what) => z.preprocess((v) => (v === "" || v == null ? null : Number(v)), z.number({ message: `${what} must be a number` }).finite().positive(`${what} must be greater than zero`).max(1e7).nullable()).optional();
const zItemSafety = z.object({
    highAlert: z.boolean().optional(),
    tallManName: z.string().trim().max(200).nullish().transform((v) => (v === undefined ? undefined : v || null)),
    lasaGroup: z.string().trim().max(60).nullish().transform((v) => (v === undefined ? undefined : v || null)),
    doseUnit: z.string().trim().max(20).nullish().transform((v) => (v === undefined ? undefined : v || null)),
    maxSingleDose: num("Maximum dose"), maxDailyDose: num("Maximum daily dose"),
    maxSinglePerKg: num("Maximum dose per kg"), maxDailyPerKg: num("Maximum daily dose per kg"),
    // (1.74) the item's own pregnancy caution (feature "Pregnancy and breastfeeding checks")
    pregnancyRisk: z.boolean().optional(),
});
const RULE_SELECT = `SELECT r.id, r.a_kind AS "aKind", r.a_value AS "aValue", r.b_kind AS "bKind", r.b_value AS "bValue", r.severity, r.message, r.advice, r.message_ar AS "messageAr", r.advice_ar AS "adviceAr",
  r.active, r.updated_at AS "updatedAt", u.display_name AS "createdBy", r.pack_key AS "packKey", r.pack_version AS "packVersion", r.edited
  FROM interaction_rules r LEFT JOIN users u ON u.id = r.created_by`;
const ruleView = (r) => ({ ...r, active: !!r.active, edited: !!r.edited });
const ITEM_SAFETY = `i.id, i.name, i.selection_name AS "selectionName", i.active_ingredient AS "activeIngredient", i.class, i.strength, i.strength_unit AS "strengthUnit",
  i.high_alert AS "highAlert", i.tall_man_name AS "tallManName", i.lasa_group AS "lasaGroup", i.dose_unit AS "doseUnit",
  i.max_single_dose AS "maxSingleDose", i.max_daily_dose AS "maxDailyDose", i.max_single_per_kg AS "maxSinglePerKg", i.max_daily_per_kg AS "maxDailyPerKg",
  (SELECT COUNT(*) FROM item_renal_rules r WHERE r.item_id = i.id) AS "renalRules",
  i.inn, i.drug_group AS "drugGroup", i.pregnancy_risk AS "pregnancyRisk"`;
const itemView = (i) => ({ ...i, highAlert: !!i.highAlert, pregnancyRisk: !!i.pregnancyRisk });
export default async function routes(app) {
    // ---- interaction rules
    app.get("/rules", async () => db().all(`${RULE_SELECT} ORDER BY r.active DESC, r.a_value COLLATE NOCASE, r.b_value COLLATE NOCASE`).map(ruleView));
    app.post("/rules", async (req) => {
        requirePerm(req, "safety.rules");
        const b = parse(zRule, req.body);
        const r = db().run(`INSERT INTO interaction_rules(a_kind, a_value, b_kind, b_value, severity, message, advice, active, created_by, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`, [b.a.kind, b.a.value, b.b.kind, b.b.value, b.severity, b.message, b.advice, b.active === false ? 0 : 1, req.ctx.userId, nowIso(), nowIso()]);
        audit(req, "safety.rule.create", "interaction_rule", r.lastId, b);
        return ruleView(db().get(`${RULE_SELECT} WHERE r.id = ?`, [r.lastId]));
    });
    app.put("/rules/:id", async (req) => {
        requirePerm(req, "safety.rules");
        const id = parse(zId, req.params.id);
        const b = parse(zRule, req.body);
        if (!db().get("SELECT 1 FROM interaction_rules WHERE id = ?", [id]))
            throw notFound("Rule");
        // (1.74) a starter-pack rule the hospital changes (not only switches off) becomes its own: a later pack does not replace it unasked
        const cur = db().get("SELECT a_kind, a_value, b_kind, b_value, severity, message, advice FROM interaction_rules WHERE id = ?", [id]);
        const changed = [cur.a_kind !== b.a.kind, cur.a_value !== b.a.value, cur.b_kind !== b.b.kind, cur.b_value !== b.b.value, cur.severity !== b.severity,
            cur.message !== b.message, (cur.advice ?? null) !== b.advice].some(Boolean);
        db().run(`UPDATE interaction_rules SET a_kind=?, a_value=?, b_kind=?, b_value=?, severity=?, message=?, advice=?,
        message_ar = CASE WHEN message = ? THEN message_ar END, advice_ar = CASE WHEN advice = ? THEN advice_ar END,
        active=?, updated_at=?, edited = MAX(edited, ?) WHERE id=?`, 
        // (1.75) the approved Arabic is of the approved words: words the hospital changes lose it (the alert is then in English)
        [b.a.kind, b.a.value, b.b.kind, b.b.value, b.severity, b.message, b.advice, b.message, b.advice, b.active === false ? 0 : 1, nowIso(), changed ? 1 : 0, id]);
        audit(req, "safety.rule.update", "interaction_rule", id, b);
        return ruleView(db().get(`${RULE_SELECT} WHERE r.id = ?`, [id]));
    });
    app.delete("/rules/:id", async (req) => {
        requirePerm(req, "safety.rules");
        const id = parse(zId, req.params.id);
        const r = db().get("SELECT * FROM interaction_rules WHERE id = ?", [id]);
        if (!r)
            throw notFound("Rule");
        db().run("DELETE FROM interaction_rules WHERE id = ?", [id]);
        audit(req, "safety.rule.delete", "interaction_rule", id, { a: r.a_value, b: r.b_value, severity: r.severity });
        return { ok: true };
    });
    /** Values to choose from when writing a rule: the catalogue's ingredients and classes. */
    app.get("/vocabulary", async () => {
        const ings = new Set();
        for (const r of db().all("SELECT DISTINCT active_ingredient ai FROM items WHERE active = 1 AND IFNULL(TRIM(active_ingredient),'') <> ''"))
            for (const p of r.ai.split(/\s*(?:\+|,|\/|&)\s*/))
                if (p.trim().length > 1)
                    ings.add(p.trim());
        const classes = db().all("SELECT DISTINCT TRIM(class) c FROM items WHERE active = 1 AND IFNULL(TRIM(class),'') NOT IN ('','-') ORDER BY c").map((r) => r.c);
        // (1.74) the drug groups (with the starter pack on), by key, and the INNs items were given
        const k = featureOn("knowledge_pack") ? knowledge(db()) : null;
        const groups = k ? [...k.vocab.groups.values()].map((g) => ({ key: g.key, name: g.name, ar: g.ar, atc: g.atc ?? null })).sort((a, b) => a.name.localeCompare(b.name)) : [];
        if (k)
            for (const r of db().all("SELECT DISTINCT inn FROM items WHERE active = 1 AND inn IS NOT NULL"))
                for (const x of splitInn(r.inn))
                    ings.add(x);
        return { ingredients: [...ings].sort((a, b) => a.localeCompare(b)), classes, groups };
    });
    // ---- item safety details
    /** Items with any safety detail (?all=1: every active item, ?q= search). */
    app.get("/items", async (req) => {
        const q = parse(z.object({ q: z.string().trim().max(100).optional(), all: z.coerce.number().optional() }), req.query);
        const where = ["i.active = 1"];
        const params = [];
        if (!q.all && !q.q)
            where.push(`(i.high_alert = 1 OR i.tall_man_name IS NOT NULL OR i.lasa_group IS NOT NULL OR i.max_single_dose IS NOT NULL OR i.max_daily_dose IS NOT NULL
      OR i.max_single_per_kg IS NOT NULL OR i.max_daily_per_kg IS NOT NULL OR EXISTS (SELECT 1 FROM item_renal_rules r WHERE r.item_id = i.id))`);
        if (q.q) {
            const l = foldLike(q.q); // spelling variants fold together (lib/fold.ts)
            where.push("(hps_fold(i.name) LIKE ? ESCAPE '\\' OR hps_fold(i.selection_name) LIKE ? ESCAPE '\\' OR hps_fold(i.active_ingredient) LIKE ? ESCAPE '\\' OR hps_fold(i.id) LIKE ? ESCAPE '\\')");
            params.push(l, l, l, l);
        }
        return db().all(`SELECT ${ITEM_SAFETY} FROM items i WHERE ${where.join(" AND ")} ORDER BY i.lasa_group IS NULL, i.lasa_group, i.name COLLATE NOCASE LIMIT 500`, params).map(itemView);
    });
    app.get("/items/:id", async (req) => {
        const it = db().get(`SELECT ${ITEM_SAFETY} FROM items i WHERE i.id = ?`, [req.params.id]);
        if (!it)
            throw notFound("Item");
        return itemView(it);
    });
    app.patch("/items/:id", async (req) => {
        requirePerm(req, "safety.rules");
        const id = String(req.params.id);
        const b = parse(zItemSafety, req.body);
        const before = db().get(`SELECT ${ITEM_SAFETY} FROM items i WHERE i.id = ?`, [id]);
        if (!before)
            throw notFound("Item");
        const cols = [["highAlert", "high_alert"], ["tallManName", "tall_man_name"], ["lasaGroup", "lasa_group"], ["doseUnit", "dose_unit"],
            ["maxSingleDose", "max_single_dose"], ["maxDailyDose", "max_daily_dose"], ["maxSinglePerKg", "max_single_per_kg"], ["maxDailyPerKg", "max_daily_per_kg"],
            ["pregnancyRisk", "pregnancy_risk"]];
        const set = cols.filter(([k]) => b[k] !== undefined);
        if (!set.length)
            return itemView(before);
        const after = { ...before, ...Object.fromEntries(set.map(([k]) => [k, b[k]])) };
        const hasLimit = [after.maxSingleDose, after.maxDailyDose, after.maxSinglePerKg, after.maxDailyPerKg].some((v) => v != null);
        if (hasLimit && !after.doseUnit)
            throw new HttpError(400, "Give the unit the dose limits are in (for example mg)");
        const flag = (k) => k === "highAlert" || k === "pregnancyRisk";
        db().run(`UPDATE items SET ${set.map(([, c]) => `${c} = ?`).join(", ")} WHERE id = ?`, [...set.map(([k]) => (flag(k) ? (b[k] ? 1 : 0) : b[k])), id]);
        audit(req, "safety.item.update", "item", id, Object.fromEntries(set.map(([k]) => [k, [before[k], flag(k) ? !!b[k] : b[k]]])));
        return itemView(db().get(`SELECT ${ITEM_SAFETY} FROM items i WHERE i.id = ?`, [id]));
    });
    // ---- kidney rules (1.67)
    /** An item's kidney rules, narrowest band first. */
    app.get("/renal/items/:id", async (req) => {
        requireFeature("renal_doses");
        const id = String(req.params.id);
        const it = db().get("SELECT id, dose_unit FROM items WHERE id = ?", [id]);
        if (!it)
            throw notFound("Item");
        return { itemId: it.id, doseUnit: it.dose_unit, rules: (renalRules(db(), [id]).get(id) ?? []).map(renalView) };
    });
    /** Replaces an item's kidney rules (an empty list removes them). */
    app.put("/renal/items/:id", async (req) => {
        requireFeature("renal_doses");
        requirePerm(req, "safety.rules");
        const id = String(req.params.id);
        const b = parse(z.object({ rules: z.array(zRenalRule).max(10, "At most 10 kidney rules per item") }), req.body);
        const d = db();
        const it = d.get("SELECT id, dose_unit FROM items WHERE id = ?", [id]);
        if (!it)
            throw notFound("Item");
        if (b.rules.some((r) => r.action === "limit") && !it.dose_unit)
            throw new HttpError(400, "Give the item the unit its dose limits are in (Dose limits → Unit of the limits) before a kidney dose limit");
        const seen = new Set();
        for (const r of b.rules) {
            const k = `${r.crclBelow}:${r.action}`;
            if (seen.has(k))
                throw new HttpError(400, `Two rules do the same below ${r.crclBelow} mL/min — keep one`);
            seen.add(k);
        }
        const before = (renalRules(d, [id]).get(id) ?? []).map(renalView);
        const at = nowIso();
        d.tx(() => {
            d.run("DELETE FROM item_renal_rules WHERE item_id = ?", [id]);
            for (const r of b.rules)
                d.run(`INSERT INTO item_renal_rules(item_id, crcl_below, action, max_single_dose, max_daily_dose, max_daily_per_kg, note, created_by, created_at, updated_at)
               VALUES (?,?,?,?,?,?,?,?,?,?)`, [id, r.crclBelow, r.action, r.action === "limit" ? r.maxSingleDose ?? null : null, r.action === "limit" ? r.maxDailyDose ?? null : null,
                    r.action === "limit" ? r.maxDailyPerKg ?? null : null, r.note, req.ctx.userId, at, at]);
        });
        const rules = (renalRules(d, [id]).get(id) ?? []).map(renalView);
        audit(req, "safety.renal.update", "item", id, { before: before.map(({ id: _, ...r }) => r), after: rules.map(({ id: _, ...r }) => r) });
        return { itemId: id, doseUnit: it.dose_unit, rules };
    });
    /**
     * A patient's creatinine clearance (Cockcroft–Gault from their latest creatinine), and — with ?itemId — that item's
     * kidney rules and the ones that apply now: the order form shows them beside the item.
     */
    app.get("/renal/patients/:id", async (req) => {
        requireFeature("renal_doses");
        const q = parse(z.object({ itemId: z.string().trim().max(40).optional() }), req.query);
        const p = patientInLocation(db(), String(req.params.id), req.ctx.locationId);
        const kidney = patientKidney(p);
        const rules = q.itemId ? renalRules(db(), [q.itemId]).get(q.itemId) ?? [] : [];
        // (1.75) with none of its own, the approved starter pack's rules for each of its ingredients
        if (q.itemId && !rules.length) {
            const packRules = packRenalView(db(), q.itemId, kidney.crcl);
            if (packRules.length)
                return { ...kidney, rules: packRules, applies: packRules.filter((r) => r.now).map((r) => r.id) };
        }
        return { ...kidney, rules: rules.map(renalView), applies: kidney.crcl == null ? [] : applicableRules(rules, kidney.crcl).map((r) => r.id) };
    });
    // ---- checking ahead
    /** The alerts an order would raise (the order form shows them before it is saved). */
    app.post("/check", async (req) => {
        requirePerm(req, "orders");
        const b = parse(z.object({
            patientId: z.string().trim().min(1).max(100),
            items: z.array(z.object({ itemId: z.string().trim().min(1), dose: z.string().max(200).nullish(), qtyPerDose: z.number().min(0).max(100000).nullish(),
                frequencyHours: z.number().min(0).max(24 * 366).nullish(), orderType: z.string().max(40).nullish(), orderId: z.number().int().nullish(),
                // an infusion: its drug amount is the dose, its volume and rate how many bags a day
                drugAmount: z.string().max(100).nullish(), bagVolumeMl: z.number().min(0).max(100000).nullish(), dripRate: z.number().min(0).max(100000).nullish(),
                route: z.string().max(100).nullish() })).max(100), // (1.74) the route against the form
        }), req.body);
        const p = patientInLocation(db(), b.patientId, req.ctx.locationId);
        const candidates = b.items.map(({ drugAmount, bagVolumeMl, dripRate, ...c }) => (c.orderType === "cont_drip"
            ? { ...c, dose: infusionDose(drugAmount, c.dose), infusion: { volumeMl: bagVolumeMl ?? null, rateMlH: dripRate ?? null } } : c));
        return { alerts: safetyAlerts(db(), { patientId: p.id, candidates }) };
    });
    // ---- (1.74) the starter knowledge pack (core/knowledge.ts)
    /** The pack shipped with this release, what it proposes that is not decided yet, and what is in use, by section. */
    app.get("/knowledge", async () => {
        requireFeature("knowledge_pack");
        const { pack, ok } = shippedPack();
        const d = db();
        const props = ok ? proposals(d, pack) : [];
        const inUse = d.all("SELECT section, active, COUNT(*) n FROM knowledge_rules WHERE pack_key IS NOT NULL GROUP BY section, active");
        const xUse = d.all("SELECT active, COUNT(*) n FROM interaction_rules WHERE pack_key IS NOT NULL GROUP BY active");
        const sections = SECTIONS.map((g) => ({
            key: g, proposed: props.filter((x) => x.group === g).length,
            on: (g === "interaction" ? xUse.filter((r) => r.active) : inUse.filter((r) => r.active && SECTION_OF[r.section] === g)).reduce((t, r) => t + r.n, 0),
            off: (g === "interaction" ? xUse.filter((r) => !r.active) : inUse.filter((r) => !r.active && SECTION_OF[r.section] === g)).reduce((t, r) => t + r.n, 0),
        }));
        const declined = ok ? declinedProposals(d, pack) : [];
        const last = d.get("SELECT pack_version v, MAX(decided_at) at FROM knowledge_decisions");
        return { pack: { id: pack.id, version: pack.version, title: pack.title, notice: pack.notice, checksum: pack.checksum, ok },
            decided: last?.at ? { version: last.v, at: last.at } : null, sections: sections.map((s) => ({ ...s, declined: declined.filter((x) => x.group === s.key).length })), proposals: props };
    });
    /** Approves or declines what the pack proposes: every proposal, some sections, or some entries ("section|key"); or takes the declines of a section back (reconsider). */
    app.post("/knowledge/decide", async (req) => {
        requireFeature("knowledge_pack");
        requirePerm(req, "safety.rules");
        const b = parse(z.object({ decision: z.enum(["approve", "decline", "reconsider"]), groups: z.array(z.string().max(20)).max(10).optional(),
            keys: z.array(z.string().max(200)).max(2000).optional() }), req.body);
        const { pack, ok } = shippedPack();
        if (!ok)
            throw new HttpError(409, "The starter pack's file is damaged (its checksum does not match): nothing can be approved from it");
        const r = b.decision === "reconsider" ? { approved: 0, declined: 0, kept: 0, ...reconsider(db(), pack, b.groups) }
            : decide(db(), pack, req.ctx.userId, nowIso(), { ...b, decision: b.decision });
        audit(req, `safety.knowledge.${b.decision}`, "knowledge_pack", pack.version, { ...b, ...r });
        return r;
    });
    /** The pack's rules the hospital approved (not the interactions: those are in /rules), with what each says. */
    app.get("/knowledge/rules", async (req) => {
        requireFeature("knowledge_pack");
        const q = parse(z.object({ group: z.string().max(20).optional() }), req.query);
        const d = db();
        const { pack } = shippedPack();
        const v = knowledge(d)?.vocab ?? buildVocab(pack.content.groups, pack.content.ingredients);
        return d.all(`SELECT r.id, r.section, r.pack_key AS "packKey", r.pack_version AS "packVersion", r.data, r.active, r.edited, r.updated_at AS "updatedAt",
        u.display_name AS "updatedBy" FROM knowledge_rules r LEFT JOIN users u ON u.id = r.updated_by ORDER BY r.section, r.id`)
            .filter((r) => !q.group || SECTION_OF[r.section] === q.group)
            .map((r) => { const data = JSON.parse(r.data); return { ...r, data, active: !!r.active, edited: !!r.edited, title: describe(v, { section: r.section, key: r.packKey, data, hash: "" }), titleAr: describeAr(v, { section: r.section, key: r.packKey, data, hash: "" }) }; });
    });
    const zLevel = z.enum(["critical", "warning", "info"]);
    /** Switches an approved rule on or off, or edits what it says (then it is the hospital's: a later pack does not replace it unasked). */
    app.patch("/knowledge/rules/:id", async (req) => {
        requireFeature("knowledge_pack");
        requirePerm(req, "safety.rules");
        const id = parse(zId, req.params.id);
        const d = db();
        const cur = d.get("SELECT id, section, data, active FROM knowledge_rules WHERE id = ?", [id]);
        if (!cur)
            throw notFound("Rule");
        const limit = (what) => z.preprocess((v) => (v === "" || v == null ? null : Number(v)), z.number({ message: `${what} must be a number` }).finite().positive(`${what} must be greater than zero`).max(1e7).nullable()).optional();
        const b = parse(z.object({
            active: z.boolean().optional(),
            reason: z.string().trim().min(3, "Say why").max(400).optional(), action: z.string().trim().max(400).optional(),
            level: zLevel.optional(), pregnancy: zLevel.nullish(), breastfeeding: zLevel.nullish(), parenteralOnly: z.boolean().optional(),
            maxSingle: limit("Most per dose"), maxDaily: limit("Most per day"), maxDailyPerKg: limit("Most per kg per day"), maxSinglePerKg: limit("Most per kg per dose"),
            // (1.75) a kidney rule's bands: the same clearances, each band's daily limits and note
            bands: z.array(z.object({ below: z.number().positive().max(200), maxDaily: limit("Most per day"), maxDailyPerKg: limit("Most per kg per day"), note: z.string().trim().max(400) })).max(8).optional(),
        }), req.body);
        const data = JSON.parse(cur.data);
        const before = structuredClone(data); // (its bands too: a kidney rule's note or limit changed was not seen as an edit)
        const set = (k, v) => { if (v !== undefined) {
            if (v === null)
                delete data[k];
            else
                data[k] = v;
        } };
        set("reason", b.reason);
        set("action", b.action);
        // (1.75) the approved Arabic is of the approved words: words the hospital changes lose it (the alert is then in English)
        for (const f of ["reason", "action"])
            if (data[f] !== before[f])
                delete data[f + "Ar"];
        if (cur.section === "duplicate")
            set("level", b.level);
        if (cur.section === "pregnancy") {
            set("pregnancy", b.pregnancy);
            set("breastfeeding", b.breastfeeding);
        }
        if (cur.section === "high_alert")
            set("parenteralOnly", b.parenteralOnly === false ? null : b.parenteralOnly);
        const limits = ["maxSingle", "maxDaily", "maxSinglePerKg", "maxDailyPerKg"];
        const limited = limits.some((l) => data[l] != null);
        if (cur.section === "age")
            set("level", b.level);
        if (cur.section === "dose")
            set("severity", b.level);
        // (an age rule with no amounts is about giving the medicine at all: it is not given amounts here)
        if ((cur.section === "dose" && (limited || !data.oralEveryHours)) || (cur.section === "age" && limited)) {
            for (const l of limits)
                set(l, b[l]);
            if (limits.every((l) => data[l] == null))
                throw new HttpError(400, "Keep at least one limit, or switch the rule off");
        }
        if (cur.section === "renal" && b.bands)
            for (const band of data.bands) {
                const x = b.bands.find((y) => y.below === band.below);
                if (!x)
                    continue;
                if (band.note !== x.note)
                    delete band.noteAr;
                band.note = x.note;
                if (band.do !== "limit")
                    continue;
                for (const l of ["maxDaily", "maxDailyPerKg"])
                    if (x[l] !== undefined) {
                        if (x[l] === null)
                            delete band[l];
                        else
                            band[l] = x[l];
                    }
                if (limits.every((l) => band[l] == null))
                    throw new HttpError(400, "Keep at least one limit, or switch the rule off");
            }
        const changed = JSON.stringify(data) !== JSON.stringify(before);
        d.run("UPDATE knowledge_rules SET data = ?, active = ?, edited = MAX(edited, ?), updated_by = ?, updated_at = ? WHERE id = ?", [JSON.stringify(data), b.active === undefined ? cur.active : b.active ? 1 : 0, changed ? 1 : 0, req.ctx.userId, nowIso(), id]);
        audit(req, "safety.knowledge.rule", "knowledge_rule", id, { ...(b.active !== undefined ? { active: b.active } : {}), ...(changed ? { before, after: data } : {}) });
        return { ok: true };
    });
    // ---- (1.74) drug groups: each item's ingredient (INN) and group, confirmed by a pharmacist
    /** The groups and ingredients to choose from (the approved vocabulary, or the pack's while nothing is approved). */
    app.get("/groups", async () => {
        requireFeature("knowledge_pack");
        const { pack } = shippedPack();
        const v = knowledge(db())?.vocab ?? buildVocab(pack.content.groups, pack.content.ingredients);
        return { groups: [...v.groups.values()].map((g) => ({ key: g.key, name: g.name, ar: g.ar, atc: g.atc ?? null })),
            ingredients: [...v.ingredients.values()].map((i) => ({ inn: i.inn, group: i.groups[0] ?? null })).sort((a, b) => a.inn.localeCompare(b.inn)) };
    });
    /** Active items with their confirmed ingredient and group and the suggestion (?show=todo|confirmed|all, ?q=). */
    app.get("/groups/items", async (req) => {
        requireFeature("knowledge_pack");
        const q = parse(z.object({ show: z.enum(["todo", "confirmed", "all"]).default("todo"), q: z.string().trim().max(100).optional() }), req.query);
        const { pack } = shippedPack();
        const v = buildVocab(pack.content.groups, pack.content.ingredients);
        const where = ["i.active = 1"];
        const params = [];
        if (q.show === "todo")
            where.push("i.inn_confirmed_at IS NULL");
        if (q.show === "confirmed")
            where.push("i.inn_confirmed_at IS NOT NULL");
        if (q.q) {
            const l = foldLike(q.q);
            where.push("(hps_fold(i.name) LIKE ? ESCAPE '\\' OR hps_fold(i.active_ingredient) LIKE ? ESCAPE '\\' OR hps_fold(i.inn) LIKE ? ESCAPE '\\' OR hps_fold(i.id) LIKE ? ESCAPE '\\')");
            params.push(l, l, l, l);
        }
        const rows = db().all(`SELECT i.id, i.name, i.selection_name, i.active_ingredient, i.class, i.form, i.inn, i.drug_group, i.inn_confirmed_at, u.display_name AS confirmed_by
      FROM items i LEFT JOIN users u ON u.id = i.inn_confirmed_by WHERE ${where.join(" AND ")} ORDER BY i.name COLLATE NOCASE LIMIT 2000`, params);
        const counts = db().get("SELECT COUNT(*) AS \"all\", SUM(CASE WHEN inn_confirmed_at IS NOT NULL THEN 1 ELSE 0 END) AS done FROM items WHERE active = 1");
        // the items with a suggestion first (the ones to confirm), each kept in name order
        return { total: counts.all, confirmed: counts.done ?? 0, rows: rows.map((r) => {
                const sg = suggestItem(v, r);
                return { id: r.id, name: r.name, selectionName: r.selection_name, activeIngredient: r.active_ingredient, class: r.class, form: r.form,
                    inn: r.inn, drugGroup: r.drug_group, confirmedAt: r.inn_confirmed_at, confirmedBy: r.confirmed_by,
                    suggestion: sg.inns.length ? { inn: sg.inns.join(" + "), group: sg.group, close: sg.close, fromName: sg.fromName, unknown: sg.unknown } : null };
            }).sort((a, b) => Number(!a.suggestion) - Number(!b.suggestion)) };
    });
    /** Confirms items' ingredients and groups: the ones given, or (suggested: true) every unconfirmed item's complete suggestion. */
    app.post("/groups/confirm", async (req) => {
        requireFeature("knowledge_pack");
        requirePerm(req, "safety.rules");
        const zInn = z.string().trim().max(200).nullable().transform((v) => (v ? splitInn(v).join(" + ") || null : null));
        const b = parse(z.object({
            items: z.array(z.object({ id: z.string().trim().min(1).max(40), inn: zInn, group: z.string().trim().max(60).nullable() })).max(2000).optional(),
            suggested: z.boolean().optional(), close: z.boolean().optional(),
        }), req.body);
        const d = db();
        const { pack } = shippedPack();
        const v = buildVocab(pack.content.groups, pack.content.ingredients);
        const at = nowIso();
        let list = b.items ?? [];
        if (b.suggested) {
            // only exact matches of every ingredient written (close spellings and items named only by their brand are confirmed one by one, unless asked)
            list = d.all("SELECT id, name, selection_name, active_ingredient FROM items WHERE active = 1 AND inn_confirmed_at IS NULL").flatMap((r) => {
                const sg = suggestItem(v, r);
                return sg.inns.length && !sg.unknown.length && !sg.fromName && (!sg.close || b.close) ? [{ id: r.id, inn: sg.inns.join(" + "), group: sg.group }] : [];
            });
        }
        for (const x of list)
            if (x.group && !v.groups.has(x.group) && !knowledge(d)?.vocab.groups.has(x.group))
                throw new HttpError(400, `Unknown drug group: ${x.group}`);
        let n = 0;
        d.tx(() => {
            for (const x of list)
                n += d.run("UPDATE items SET inn = ?, drug_group = ?, inn_confirmed_by = ?, inn_confirmed_at = ? WHERE id = ?", [x.inn, x.group, x.inn || x.group ? req.ctx.userId : null, x.inn || x.group ? at : null, x.id]).changes;
        });
        audit(req, "safety.groups.confirm", "item", list.length === 1 ? list[0].id : null, { n, ...(b.suggested ? { suggested: true } : { items: list.slice(0, 50) }) });
        return { confirmed: n };
    });
    // ---- the alert log
    /** Alerts a pharmacist cancelled the work for (the screen tells; nothing was saved or dispensed). */
    app.post("/alerts/cancelled", async (req) => {
        if (!["orders", "walkin", "dispense"].some((p) => can(req.ctx, p)))
            throw new HttpError(403, "Your role does not allow this");
        const b = parse(z.object({
            context: z.enum(["order.create", "order.update", "order.status", "template.apply", "kit.apply", "walkin.dispense", "dispense.manual"]),
            patientId: z.string().trim().max(100).nullish(),
            alerts: z.array(z.object({ kind: z.enum(["allergy", "interaction", "duplicate", "dose", "high_alert", "lasa", "renal", "missing", "pregnancy", "route", "age"]), level: z.enum(["info", "warning", "critical"]),
                itemId: z.string().max(40).nullish(), message: z.string().max(500), advice: z.string().max(500).nullish() })).max(50),
            // (1.74) "Record as intervention" (feature "Senior overrides"): the pharmacist cancelled after raising it with the prescriber
            intervention: z.object({ outcome: z.enum(["pending", "accepted", "modified", "rejected"]).default("accepted"), prescriber: z.string().trim().max(120).nullish() }).nullish(),
        }), req.body);
        // only this pharmacy's patients (the log shows their names); a walk-in without a patient record has none
        if (b.patientId) {
            try {
                patientInLocation(db(), b.patientId, req.ctx.locationId);
            }
            catch {
                b.patientId = null;
            }
        }
        for (const a of b.alerts.filter((x) => x.level !== "info"))
            db().run(`INSERT INTO safety_alerts(at, user_id, location_id, patient_id, item_id, kind, level, message, context, action) VALUES (?,?,?,?,?,?,?,?,?,'cancelled')`, [nowIso(), req.ctx.userId, req.ctx.locationId, b.patientId ?? null, a.itemId ?? null, a.kind, a.level, a.message, b.context]);
        const intervention = b.intervention ? recordIntervention(req, db(), { patientId: b.patientId }, b.alerts.filter((x) => x.level !== "info")
            .map((x) => ({ key: "", kind: x.kind, level: x.level, itemId: x.itemId ?? null, itemName: null, message: x.message, advice: x.advice ?? null })), { outcome: b.intervention.outcome, prescriber: b.intervention.prescriber ?? null }) : null;
        return { ok: true, ...(intervention ? { intervention } : {}) };
    });
    /** The log, newest first: ?from&to (dates) &kind &action &all=1 (every pharmacy, with "Work in any pharmacy"). */
    app.get("/alerts", async (req) => {
        requirePerm(req, "reports");
        const q = parse(z.object({ from: zDate.optional(), to: zDate.optional(), kind: z.string().max(20).optional(), action: z.string().max(20).optional(),
            all: z.coerce.number().optional(), limit: z.coerce.number().int().min(1).max(2000).optional() }), req.query);
        const where = [];
        const params = [];
        if (!(q.all && can(req.ctx, "pharmacies.all"))) {
            where.push("a.location_id = ?");
            params.push(req.ctx.locationId);
        }
        if (q.from) {
            where.push("a.at >= ?");
            params.push(q.from);
        }
        if (q.to) {
            where.push("a.at < date(?, '+1 day')");
            params.push(q.to);
        }
        if (q.kind) {
            where.push("a.kind = ?");
            params.push(q.kind);
        }
        if (q.action) {
            where.push("a.action = ?");
            params.push(q.action);
        }
        const w = where.length ? `WHERE ${where.join(" AND ")}` : "";
        const rows = db().all(`SELECT a.id, a.at, a.kind, a.level, a.message, a.context, a.action, a.reason, a.ref, a.patient_id AS "patientId", p.name AS "patientName",
              a.item_id AS "itemId", COALESCE(i.selection_name, i.name) AS "itemName", u.display_name AS "user", c.display_name AS "checkedBy", l.name AS "location",
              a.prescriber, s.display_name AS "approvedBy"
       FROM safety_alerts a LEFT JOIN users u ON u.id = a.user_id LEFT JOIN users c ON c.id = a.checked_by LEFT JOIN users s ON s.id = a.approved_by LEFT JOIN patients p ON p.id = a.patient_id
       LEFT JOIN items i ON i.id = a.item_id LEFT JOIN locations l ON l.id = a.location_id ${w} ORDER BY a.at DESC, a.id DESC LIMIT ?`, [...params, q.limit ?? 500]);
        const summary = db().all(`SELECT a.kind, a.action, COUNT(*) n FROM safety_alerts a ${w} GROUP BY a.kind, a.action`, params);
        // (1.76) the log keeps the English; the approved Arabic of the rules' words goes with it, as with the alert itself
        const words = heldArabic(db());
        return { rows: words.size ? rows.map((r) => ({ ...r, ar: arabicIn(words, r.message) })) : rows, summary };
    });
}
