// /api/desk/policies and /api/desk/training (release 1.78, feature "policies"): the pharmacy's policies and procedures,
// who has read which version, and the staff's training. One set for the whole hospital.
//   a policy has versions: a draft is written (text, a PDF, or both), then published. A published version is never
//   changed: a change is a new version, and everyone reads it again. "Reviewed, no change" only moves the review date.
//   a PDF only: checked by its first bytes, never by its name; served as application/pdf with a policy of its own that
//   lets nothing in it load or run, inside this app only.
// Policies are written on the main server (mainServerOnly); reading them, confirming it and the training records work on
// every PC. Kept in the database, so the PDFs go with the backups and the PCs' copies: hence the limits below.
import { createHash } from "node:crypto";
import { z } from "zod";
import { db } from "../../db/index.js";
import { audit, bad, can, HttpError, notFound, parse, zDate, zId } from "../../lib/http.js";
import { addDays, nowIso, parseLocal, toLocalDate } from "../../lib/time.js";
import { parsePerms } from "../../core/permissions.js";
import { featureOn } from "../../core/feature-gate.js";
import { STANDARDS } from "../gahar/standards.js";
import { isReplay, oneOf, today, zDay, zText } from "../quality/shared.js";
import { DESK_PERMS, mainServerOnly, on, setup, userNames } from "./shared.js";
const F = "policies";
export const POLICY_CATEGORIES = ["storage", "dispensing", "prescribing", "controlled", "high_alert", "preparation", "safety", "staff", "quality", "other"];
export const RESULTS = ["attended", "passed", "repeat"];
/**
 * One PDF, and all of them together. A pharmacy PC compares its copy with the main server's at each refresh, PDFs
 * included: 60 MB took a second at each end each time (platform/delta.ts), so half of that; and one PDF stays well
 * under what the changes may carry before a whole copy is sent instead (delta.ts MAX_BYTES).
 */
export const MAX_PDF = 4 * 1024 * 1024, MAX_PDFS = 30 * 1024 * 1024;
/** A review is announced this many days ahead. */
export const REVIEW_SOON_DAYS = 30;
const mb = (n) => String(Math.round((n / 1024 / 1024) * 10) / 10);
/** Whoever sees everyone's readings and training: those who set up the records, and those who see the reports. */
const overseer = (req) => can(req.ctx, "records.setup") || can(req.ctx, "reports");
/** The staff who must read the policies: active accounts that do any of a pharmacy's daily work (the hospital administrator's is not one of them). */
export function readers(d) {
    return d.all(`SELECT u.id, u.display_name AS name, r.name AS role, r.key, r.permissions AS perms, l.name AS pharmacy FROM users u JOIN roles r ON r.id = u.role_id LEFT JOIN locations l ON l.id = u.location_id
     WHERE u.active = 1 ORDER BY u.display_name`)
        .filter((u) => u.key !== "owner" && parsePerms(u.perms).some((p) => DESK_PERMS.includes(p))).map(({ id, name, role, pharmacy }) => ({ id, name, role, pharmacy }));
}
const VERSION = `SELECT v.*, f.name AS file_name, f.size AS file_size FROM policy_versions v LEFT JOIN policy_files f ON f.version_id = v.id`;
const current = (d, policyId) => d.get(`${VERSION} WHERE v.policy_id = ? AND v.status = 'published' ORDER BY v.version DESC LIMIT 1`, [policyId]);
const reviewState = (v, day = today()) => (!v.review_on ? "ok" : v.review_on <= day ? "due" : v.review_on <= toLocalDate(addDays(parseLocal(day), REVIEW_SOON_DAYS)) ? "soon" : "ok");
function versionView(d, v, names = userNames(d), body = false) {
    return { id: v.id, version: v.version, status: v.status, effectiveOn: v.effective_on, reviewOn: v.review_on, changeNote: v.change_note, publishedAt: v.published_at, publishedBy: names.get(v.published_by ?? 0) ?? null,
        reviewedOn: v.reviewed_on, reviewedBy: names.get(v.reviewed_by ?? 0) ?? null, createdBy: names.get(v.created_by ?? 0) ?? null, createdAt: v.created_at,
        file: v.file_name ? { name: v.file_name, size: v.file_size } : null, hasText: !!v.body, ...(body ? { body: v.body } : {}) };
}
/** The policies in force, with how many of the staff have read each: the screen, the reading list and the evidence. */
export function policiesInForce(d, day = today()) {
    const staff = readers(d), ids = new Set(staff.map((s) => s.id));
    return d.all("SELECT * FROM policies WHERE archived_at IS NULL ORDER BY category, title, id").flatMap((p) => {
        const v = current(d, p.id);
        if (!v)
            return [];
        const read = new Map(d.all("SELECT user_id, at FROM policy_reads WHERE version_id = ?", [v.id]).map((r) => [r.user_id, r.at]));
        return [{ policy: p, version: v, read, readBy: [...read.keys()].filter((id) => ids.has(id)).length, of: staff.length, review: reviewState(v, day) }];
    });
}
/** Today's worklist: how many policies this person has not read. Null: the feature is off, or nothing is asked of him. */
export function policiesToday(d, userId) {
    if (!featureOn(F) || !readers(d).some((r) => r.id === userId))
        return null;
    return { toRead: policiesInForce(d).filter((p) => !p.read.has(userId)).length };
}
/* ---------------- training ---------------- */
export function trainingRows(d, where = "1=1", params = []) {
    const names = userNames(d);
    return d.all(`SELECT t.id, t.user_id AS "userId", COALESCE(u.display_name, t.person) AS person, t.topic, t.standard, t.held_on AS "heldOn", t.trainer, t.result, t.note, t.created_by AS "createdById"
    FROM training_records t LEFT JOIN users u ON u.id = t.user_id WHERE ${where} ORDER BY t.held_on DESC, t.id DESC LIMIT 5000`, params).map(({ createdById, ...r }) => ({ ...r, createdBy: names.get(createdById) ?? null }));
}
/* ---------------- routes ---------------- */
const CODES = STANDARDS.map((s) => s.code);
const zStandard = z.preprocess((v) => (v === "" ? null : v), z.string().refine((v) => CODES.includes(v), "Choose the standard from the list").nullish()).transform((v) => (v ?? null));
const zHead = z.object({ title: z.string({ message: "Write the title" }).trim().min(1, "Write the title").max(200), category: oneOf(POLICY_CATEGORIES, "Choose the category"), standard: zStandard });
const zText2 = z.object({ body: zText(100_000), effectiveOn: zDay, reviewOn: zDay, changeNote: zText(1000) });
const zPeople = z.array(z.object({ userId: zId.nullish().transform((v) => v ?? null), person: zText(120) }).refine((p) => p.userId || p.person, "Choose who was trained")).min(1, "Choose who was trained").max(100);
const zTraining = z.object({ topic: z.string({ message: "Write the topic" }).trim().min(1, "Write the topic").max(300), standard: zStandard, heldOn: zDate, trainer: z.string({ message: "Write who gave it" }).trim().min(1, "Write who gave it").max(120),
    result: oneOf(RESULTS, "Choose the result"), note: zText(1000) });
/** A PDF by its first bytes (its name and what the browser says it is prove nothing). */
export function pdfOf(base64) {
    const buf = Buffer.from(base64, "base64");
    if (!buf.length)
        throw bad("This file is empty");
    if (buf.length > MAX_PDF)
        throw bad(`This PDF is ${mb(buf.length)} MB: the most is ${mb(MAX_PDF)} MB. Scan it at a lower quality, or type the text here`);
    if (buf.subarray(0, 5).toString("latin1") !== "%PDF-")
        throw bad("This is not a PDF file. Save the document as a PDF first");
    return buf;
}
const fileName = (s) => { const n = s.replace(/[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069"\\/:*?<>|\s]+/g, " ").trim().slice(0, 150).trim(); return !n ? "policy.pdf" : /\.pdf$/i.test(n) ? n : `${n}.pdf`; };
export default async function routes(app) {
    const signedIn = (req) => on(req, F);
    const writes = (req) => { setup(req, F); mainServerOnly(); };
    const policy = (d, id) => { const p = d.get("SELECT * FROM policies WHERE id = ?", [parse(zId, id)]); if (!p)
        throw notFound("Policy"); return p; };
    const version = (d, id) => { const v = d.get(`${VERSION} WHERE v.id = ?`, [parse(zId, id)]); if (!v)
        throw notFound("Policy"); return v; };
    const draft = (d, id) => { const v = version(d, id); if (v.status !== "draft")
        throw new HttpError(409, "This version is published and stays as it is: write a new version"); return v; };
    const titleOf = (d, policyId) => d.get("SELECT title FROM policies WHERE id = ?", [policyId]).title;
    app.get("/policies", async (req) => {
        signedIn(req);
        const d = db(), names = userNames(d), me = req.ctx.userId, sees = overseer(req), writer = can(req.ctx, "records.setup");
        const staff = readers(d), force = new Map(policiesInForce(d).map((x) => [x.policy.id, x]));
        const rows = d.all("SELECT * FROM policies ORDER BY archived_at IS NOT NULL, category, title, id").flatMap((p) => {
            const x = force.get(p.id), old = p.archived_at ? current(d, p.id) : undefined, v = x?.version ?? old;
            const dr = writer ? d.get(`${VERSION} WHERE v.policy_id = ? AND v.status = 'draft'`, [p.id]) : undefined;
            if ((!v && !dr) || (p.archived_at && !sees))
                return [];
            return [{ id: p.id, title: p.title, category: p.category, standard: p.standard, archivedAt: p.archived_at, current: v ? versionView(d, v, names) : null, draft: dr ? versionView(d, dr, names) : null,
                    review: x?.review ?? "ok", readAt: x?.read.get(me) ?? null, ...(sees && x ? { readBy: x.readBy, of: x.of } : {}) }];
        });
        return { today: today(), mustRead: staff.some((s) => s.id === me), policies: rows, limits: { file: MAX_PDF, all: MAX_PDFS } };
    });
    app.get("/policies/reading", async (req) => {
        signedIn(req);
        if (!overseer(req))
            throw new HttpError(403, "Your role does not include reports");
        const d = db(), staff = readers(d);
        return { today: today(), policies: policiesInForce(d).map((x) => ({ id: x.policy.id, title: x.policy.title, category: x.policy.category, standard: x.policy.standard, version: x.version.version, effectiveOn: x.version.effective_on, reviewOn: x.version.review_on, review: x.review,
                readBy: x.readBy, of: x.of })),
            people: staff.map((s) => ({ ...s, reads: policiesInForce(d).map((x) => ({ policyId: x.policy.id, at: x.read.get(s.id) ?? null })) })) };
    });
    app.get("/policies/:id", async (req) => {
        signedIn(req);
        const d = db(), p = policy(d, req.params.id), names = userNames(d), sees = overseer(req), writer = can(req.ctx, "records.setup");
        const all = d.all(`${VERSION} WHERE v.policy_id = ? ORDER BY v.version DESC`, [p.id]).filter((v) => v.status === "published" || writer);
        if (!all.length)
            throw notFound("Policy");
        const now = all.find((v) => v.status === "published");
        const reads = now && sees ? new Map(d.all("SELECT user_id, at FROM policy_reads WHERE version_id = ?", [now.id]).map((r) => [r.user_id, r.at])) : null;
        const staff = reads ? readers(d) : [];
        return { id: p.id, title: p.title, category: p.category, standard: p.standard, archivedAt: p.archived_at, review: now ? reviewState(now) : "ok", currentId: now?.id ?? null,
            versions: all.map((v) => versionView(d, v, names, true)), readAt: now ? d.get("SELECT at FROM policy_reads WHERE version_id = ? AND user_id = ?", [now.id, req.ctx.userId])?.at ?? null : null,
            ...(reads ? { read: staff.filter((s) => reads.has(s.id)).map((s) => ({ ...s, at: reads.get(s.id) })), notRead: staff.filter((s) => !reads.has(s.id)) } : {}) };
    });
    app.post("/policies", async (req) => {
        writes(req);
        const d = db(), b = parse(zHead.extend(zText2.shape), req.body), at = nowIso();
        return d.tx(() => {
            const id = d.run("INSERT INTO policies(title, category, standard, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?)", [b.title, b.category, b.standard, req.ctx.userId, at, at]).lastId;
            const versionId = d.run("INSERT INTO policy_versions(policy_id, version, effective_on, review_on, body, change_note, created_by, created_at, updated_at) VALUES (?,1,?,?,?,?,?,?,?)", [id, b.effectiveOn, b.reviewOn, b.body, b.changeNote, req.ctx.userId, at, at]).lastId;
            audit(req, "policy.create", "policy", id, { title: b.title });
            return { id, versionId };
        });
    });
    app.put("/policies/:id", async (req) => {
        writes(req);
        const d = db(), p = policy(d, req.params.id), b = parse(zHead, req.body);
        d.run("UPDATE policies SET title = ?, category = ?, standard = ?, updated_at = ? WHERE id = ?", [b.title, b.category, b.standard, nowIso(), p.id]);
        audit(req, "policy.update", "policy", p.id, { title: b.title });
        return { ok: true };
    });
    /** The next version starts from the words in force. Its PDF does not come along: the new version has its own. */
    app.post("/policies/:id/draft", async (req) => {
        writes(req);
        const d = db(), p = policy(d, req.params.id), at = nowIso();
        if (p.archived_at)
            throw new HttpError(409, "This policy is no longer in use: put it back first");
        const had = d.get("SELECT id FROM policy_versions WHERE policy_id = ? AND status = 'draft'", [p.id]);
        if (had)
            return { versionId: had.id };
        const v = current(d, p.id);
        return { versionId: d.tx(() => {
                const id = d.run("INSERT INTO policy_versions(policy_id, version, body, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?)", [p.id, (v?.version ?? 0) + 1, v?.body ?? null, req.ctx.userId, at, at]).lastId;
                audit(req, "policy.draft", "policy", p.id, { title: p.title, version: (v?.version ?? 0) + 1 });
                return id;
            }) };
    });
    app.put("/policies/versions/:id", async (req) => {
        writes(req);
        const d = db(), v = draft(d, req.params.id), b = parse(zText2, req.body);
        d.run("UPDATE policy_versions SET body = ?, effective_on = ?, review_on = ?, change_note = ?, updated_at = ? WHERE id = ?", [b.body, b.effectiveOn, b.reviewOn, b.changeNote, nowIso(), v.id]);
        audit(req, "policy.draft_change", "policy", v.policy_id, { title: titleOf(d, v.policy_id), version: v.version });
        return { ok: true };
    });
    app.delete("/policies/versions/:id", async (req) => {
        writes(req);
        const d = db(), v = draft(d, req.params.id), title = titleOf(d, v.policy_id);
        d.tx(() => {
            d.run("DELETE FROM policy_files WHERE version_id = ?", [v.id]);
            d.run("DELETE FROM policy_versions WHERE id = ?", [v.id]);
            if (!d.get("SELECT 1 FROM policy_versions WHERE policy_id = ?", [v.policy_id]))
                d.run("DELETE FROM policies WHERE id = ?", [v.policy_id]);
            audit(req, "policy.draft_delete", "policy", v.policy_id, { title, version: v.version });
        });
        return { ok: true };
    });
    app.post("/policies/versions/:id/publish", async (req) => {
        writes(req);
        const d = db(), v = draft(d, req.params.id), day = today();
        if (!v.body && !v.file_name)
            throw bad("Write the text, or attach a PDF, first");
        const from = v.effective_on ?? day;
        if (!v.review_on)
            throw bad("Choose the date of the next review");
        if (v.review_on <= from)
            throw bad("The next review must be after the policy comes into force");
        if (v.version > 1 && !v.change_note)
            throw bad("Write what changed, for those who read the version before");
        d.run("UPDATE policy_versions SET status = 'published', effective_on = ?, published_by = ?, published_at = ?, updated_at = ? WHERE id = ?", [from, req.ctx.userId, nowIso(), nowIso(), v.id]);
        audit(req, "policy.publish", "policy", v.policy_id, { title: titleOf(d, v.policy_id), version: v.version });
        return { ok: true };
    });
    app.post("/policies/:id/reviewed", async (req) => {
        writes(req);
        const d = db(), p = policy(d, req.params.id), b = parse(z.object({ reviewOn: zDate }), req.body), v = current(d, p.id);
        if (!v)
            throw new HttpError(409, "This policy has no published version yet");
        if (b.reviewOn <= today())
            throw bad("Choose a date after today for the next review");
        d.run("UPDATE policy_versions SET review_on = ?, reviewed_on = ?, reviewed_by = ?, updated_at = ? WHERE id = ?", [b.reviewOn, today(), req.ctx.userId, nowIso(), v.id]);
        audit(req, "policy.reviewed", "policy", p.id, { title: p.title, version: v.version, reviewOn: b.reviewOn });
        return { ok: true };
    });
    for (const [path, archived] of [["archive", true], ["restore", false]])
        app.post(`/policies/:id/${path}`, async (req) => {
            writes(req);
            const d = db(), p = policy(d, req.params.id);
            if (!!p.archived_at === archived)
                return { ok: true };
            d.run("UPDATE policies SET archived_at = ?, archived_by = ?, updated_at = ? WHERE id = ?", [archived ? nowIso() : null, archived ? req.ctx.userId : null, nowIso(), p.id]);
            audit(req, archived ? "policy.archive" : "policy.restore", "policy", p.id, { title: p.title });
            return { ok: true };
        });
    /* ---- the PDF of a version */
    app.put("/policies/versions/:id/file", async (req) => {
        writes(req);
        const d = db(), v = draft(d, req.params.id);
        const b = parse(z.object({ name: z.string().max(400).default(""), data: z.string({ message: "Choose a PDF file" }).min(1, "Choose a PDF file") }), req.body);
        const data = pdfOf(b.data), name = fileName(b.name);
        const others = Number(d.get("SELECT COALESCE(SUM(size), 0) n FROM policy_files WHERE version_id <> ?", [v.id]).n);
        if (others + data.length > MAX_PDFS)
            throw bad(`The policies' PDFs would pass ${mb(MAX_PDFS)} MB together, which every PC's copy and every backup carries. Remove the PDFs of old versions, or type the text here`);
        d.tx(() => {
            d.run("INSERT OR REPLACE INTO policy_files(version_id, name, size, sha256, data, created_by, created_at) VALUES (?,?,?,?,?,?,?)", [v.id, name, data.length, createHash("sha256").update(data).digest("hex"), data, req.ctx.userId, nowIso()]);
            audit(req, "policy.file", "policy", v.policy_id, { title: titleOf(d, v.policy_id), version: v.version, file: name, size: data.length });
        });
        return { ok: true, name, size: data.length };
    });
    /** A draft's, or that of a version since replaced (to make room); the one in force keeps its document. */
    app.delete("/policies/versions/:id/file", async (req) => {
        writes(req);
        const d = db(), v = version(d, req.params.id);
        if (!v.file_name)
            return { ok: true };
        if (v.status === "published" && current(d, v.policy_id)?.id === v.id)
            throw new HttpError(409, "This version is in force and keeps its PDF: write a new version");
        d.run("DELETE FROM policy_files WHERE version_id = ?", [v.id]);
        audit(req, "policy.file_delete", "policy", v.policy_id, { title: titleOf(d, v.policy_id), version: v.version, file: v.file_name });
        return { ok: true };
    });
    app.get("/policies/versions/:id/file", async (req, reply) => {
        signedIn(req);
        const d = db(), v = version(d, req.params.id), q = parse(z.object({ download: z.string().optional() }), req.query);
        if (v.status === "draft" && !can(req.ctx, "records.setup"))
            throw notFound("Policy");
        const f = d.get("SELECT name, data FROM policy_files WHERE version_id = ?", [v.id]);
        if (!f)
            throw notFound("PDF");
        return reply.header("content-type", "application/pdf").header("x-content-type-options", "nosniff")
            .header("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'; object-src 'self'; plugin-types application/pdf; frame-ancestors 'self'; base-uri 'none'; form-action 'none'")
            .header("content-disposition", `${q.download ? "attachment" : "inline"}; filename="policy-${v.policy_id}-v${v.version}.pdf"; filename*=UTF-8''${encodeURIComponent(f.name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`)
            .send(f.data);
    });
    /* ---- "I have read and understood" */
    app.post("/policies/versions/:id/read", async (req) => {
        signedIn(req);
        const d = db(), v = version(d, req.params.id);
        if (v.status !== "published")
            throw new HttpError(409, "This version is not published yet");
        // (read on a pharmacy PC before the new version reached it: it was read all the same)
        if (!isReplay(req) && current(d, v.policy_id)?.id !== v.id)
            throw new HttpError(409, "There is a newer version of this policy: read that one");
        if (d.run("INSERT OR IGNORE INTO policy_reads(version_id, user_id, at) VALUES (?,?,?)", [v.id, req.ctx.userId, nowIso()]).changes)
            audit(req, "policy.read", "policy", v.policy_id, { title: titleOf(d, v.policy_id), version: v.version });
        return { ok: true };
    });
    /* ---- training */
    app.get("/training", async (req) => {
        signedIn(req);
        const d = db(), sees = overseer(req);
        return { today: today(), all: sees, rows: sees ? trainingRows(d) : trainingRows(d, "t.user_id = ?", [req.ctx.userId]),
            people: can(req.ctx, "records.setup") ? d.all("SELECT id, display_name AS name FROM users WHERE active = 1 ORDER BY display_name") : [],
            topics: can(req.ctx, "records.setup") ? d.all("SELECT topic AS t FROM training_records GROUP BY topic ORDER BY MAX(held_on) DESC LIMIT 100").map((r) => r.t) : [] };
    });
    const heldOn = (req, day) => { if (day > today() && !isReplay(req))
        throw bad("The day of the training is in the future"); };
    app.post("/training", async (req) => {
        setup(req, F);
        const d = db(), b = parse(zTraining.extend({ people: zPeople }), req.body), at = nowIso();
        heldOn(req, b.heldOn);
        return d.tx(() => {
            const ids = [];
            for (const p of b.people) {
                if (p.userId && !d.get("SELECT 1 FROM users WHERE id = ?", [p.userId]))
                    throw notFound("User");
                ids.push(d.run("INSERT INTO training_records(user_id, person, topic, standard, held_on, trainer, result, note, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)", [p.userId, p.userId ? null : p.person, b.topic, b.standard, b.heldOn, b.trainer, b.result, b.note, req.ctx.userId, at, at]).lastId);
            }
            audit(req, "training.create", "training", ids[0], { topic: b.topic, people: ids.length });
            return { ids };
        });
    });
    const line = (req, d) => { const r = d.get("SELECT id, topic FROM training_records WHERE id = ?", [parse(zId, req.params.id)]); if (!r)
        throw notFound("Training record"); return r; };
    app.put("/training/:id", async (req) => {
        setup(req, F);
        const d = db(), r = line(req, d), b = parse(zTraining, req.body);
        heldOn(req, b.heldOn);
        d.run("UPDATE training_records SET topic = ?, standard = ?, held_on = ?, trainer = ?, result = ?, note = ?, updated_at = ? WHERE id = ?", [b.topic, b.standard, b.heldOn, b.trainer, b.result, b.note, nowIso(), r.id]);
        audit(req, "training.update", "training", r.id, { topic: b.topic });
        return { ok: true };
    });
    app.delete("/training/:id", async (req) => {
        setup(req, F);
        const d = db(), r = line(req, d);
        d.run("DELETE FROM training_records WHERE id = ?", [r.id]);
        audit(req, "training.delete", "training", r.id, { topic: r.topic });
        return { ok: true };
    });
}
