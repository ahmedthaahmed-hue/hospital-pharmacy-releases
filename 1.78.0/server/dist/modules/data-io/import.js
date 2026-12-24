import { randomInt } from "node:crypto";
import { db } from "../../db/index.js";
import { audit, HttpError } from "../../lib/http.js";
import { cellNum } from "../../lib/num.js";
import { nowIso } from "../../lib/time.js";
import { round3 } from "../../core/schedule.js";
import { productCode } from "../../core/gs1.js";
import { settingNum } from "../../core/settings.js";
import { newPasswordHash } from "../../auth/password-upgrade.js";
import { allocateItemNo, IMPORT_RESERVED_NO } from "../items/routes.js";
import { assertHomePharmacy, assertMayManage, roleToGive } from "../admin/roles.js";
import { isValidDate, move, PLACEHOLDER, receive, today } from "../stock/service.js";
import { recalledLot } from "../stock/holds.js";
import { IMPORT_KINDS, mapHeadings } from "./columns.js";
/** At most this many rows in one import (the screen says so before sending more). */
export const MAX_ROWS = 5000;
class RowError extends Error {
}
const fail = (msg) => { throw new RowError(msg); };
/** Rolls the preview's transaction back. */
class Preview extends Error {
    result;
    constructor(result) {
        super("preview");
        this.result = result;
    }
}
/* ---------------- reading cells ---------------- */
const text = (v) => (v ?? "").replace(/\s+/g, " ").trim();
/** (1.75) A date as the screens and the template write it: the messages had it year first. */
const dmy = (iso) => iso.split("-").reverse().join("/");
const tooLong = (what, v, max) => { if (v.length > max)
    fail(`${what} is longer than ${max} characters`); return v; };
/** A number cell: null when empty, else a finite number as written (or the row is wrong, saying why). */
function num(what, v, o = {}) {
    const t = text(v);
    if (!t)
        return null;
    const n = cellNum(t);
    if (n === null || !Number.isFinite(n)) {
        if (/^\d{1,3}(,\d{3})+$/.test(t))
            fail(`${what} “${t}”: write it without the thousands sign (${t.replace(/,/g, "")}); for a decimal use a point or one comma (0.5 or 0,5)`);
        fail(`${what} “${t}” is not a number`);
    }
    const x = n;
    if (o.whole && !Number.isInteger(x))
        fail(`${what} must be a whole number`);
    if (o.above !== undefined && !(x > o.above))
        fail(`${what} must be more than ${o.above}`);
    if (o.min !== undefined && x < o.min)
        fail(`${what} cannot be below ${o.min}`);
    if (o.max !== undefined && x > o.max)
        fail(`${what} is too large (at most ${o.max.toLocaleString("en-US")})`);
    if (o.decimals !== undefined && Math.abs(Math.round(x * 10 ** o.decimals) / 10 ** o.decimals - x) > 1e-9)
        fail(`${what} has more than ${o.decimals} decimals (${t})`);
    return x;
}
/** Yes / no in either language; null when empty. */
function yesNo(what, v) {
    const t = text(v).toLowerCase();
    if (!t)
        return null;
    if (["yes", "y", "1", "true", "نعم", "x", "✓", "✔"].includes(t))
        return 1;
    if (["no", "n", "0", "false", "لا"].includes(t))
        return 0;
    return fail(`${what} must be Yes or No (not “${text(v)}”)`);
}
const VEN = { v: "V", vital: "V", حيوي: "V", e: "E", essential: "E", اساسي: "E", أساسي: "E",
    n: "N", "non-essential": "N", nonessential: "N", "non essential": "N", "غير أساسي": "N", "غير اساسي": "N" };
const pad = (n) => String(n).padStart(2, "0");
const lastDay = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();
/**
 * An expiry as written: day first (31/12/2027, 31-12-27), a month alone (12/2027: its last day, as packs and GS1 codes
 * mean it), or 2027-12-31 (what the workbook reader gives for a cell Excel keeps as a date). Arabic digits too.
 */
export function expiryOf(v) {
    const t = text(v).replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x660)).replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x6f0));
    if (!t)
        return null;
    let y, m, d;
    let r = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[ T].*)?$/.exec(t);
    if (r) {
        y = +r[1];
        m = +r[2];
        d = +r[3];
    }
    else if ((r = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})$/.exec(t))) {
        d = +r[1];
        m = +r[2];
        y = r[3].length === 2 ? 2000 + +r[3] : +r[3];
    }
    else if ((r = /^(\d{1,2})[-/.](\d{4}|\d{2})$/.exec(t))) {
        m = +r[1];
        y = r[2].length === 2 ? 2000 + +r[2] : +r[2];
        d = m >= 1 && m <= 12 ? lastDay(y, m) : 0;
    }
    else
        return null;
    const iso = `${y}-${pad(m)}-${pad(d)}`;
    return y >= 2000 && y <= 2199 && isValidDate(iso) ? iso : null;
}
const ITEM = "SELECT id, item_no, name, selection_name, active_ingredient, form, strength, strength_unit, unit, pack_size, class, ven, high_alert, unit_price, active, indications, side_effects FROM items";
/** "A00012", "a12" or "12": the item's id or number. */
function itemNoOf(v) {
    const t = text(v);
    const m = /^([Aa])?0*(\d{1,6})(?:\.0+)?$/.exec(t);
    if (!m)
        return null;
    const n = Number(m[2]);
    return { id: m[1] ? `A${String(n).padStart(5, "0")}` : null, no: n };
}
/** The items with exactly this name (or name in lists), active ones first. */
const byName = (name) => db().all(`${ITEM} WHERE TRIM(name) = ? COLLATE NOCASE OR TRIM(selection_name) = ? COLLATE NOCASE ORDER BY active DESC, item_no`, [name, name]);
/**
 * The item a row means, by item no., else barcode, else exact name. `itemNo`/`barcode` that find nothing are not an
 * error here (a new item may bring them); two references that find different items are.
 */
function findItem(c) {
    const rawNo = text(c.itemNo), rawCode = text(c.barcode), name = text(c.name);
    const no = rawNo ? itemNoOf(rawNo) : null;
    if (rawNo && !no)
        fail(`Item no. “${rawNo}” is not an item number (A00012 or 12)`);
    const code = rawCode ? productCode(rawCode) : null;
    if (code !== null && code.length < 4)
        fail(`Barcode “${rawCode}” is too short to be a product barcode`);
    const byNo = no ? db().get(`${ITEM} WHERE ${no.id ? "id = ?" : "item_no = ? OR id = ?"}`, no.id ? [no.id] : [no.no, `A${String(no.no).padStart(5, "0")}`]) ?? null : null;
    const byCode = code ? db().get(`${ITEM} WHERE id = (SELECT item_id FROM item_barcodes WHERE code = ?)`, [code]) ?? null : null;
    if (byNo && byCode && byNo.id !== byCode.id)
        fail(`Item no. ${rawNo} is “${byNo.name}” but barcode ${rawCode} is linked to “${byCode.name}”`);
    if (byNo)
        return { item: byNo, by: "no", no, code };
    if (byCode)
        return { item: byCode, by: "barcode", no, code };
    if (name) {
        const found = byName(name);
        if (found.length > 1 && found[1].active === found[0].active)
            fail(`${found.length} items are called “${name}” (${found.map((f) => f.id).join(", ")}): give the item no.`);
        if (found.length)
            return { item: found[0], by: "name", no, code };
    }
    return { item: null, by: null, no, code };
}
/** A pharmacy by its name (or number); null when the cell is empty. */
function findPharmacy(v) {
    const t = text(v);
    if (!t)
        return null;
    return db().get("SELECT id, name, active FROM locations WHERE TRIM(name) = ? COLLATE NOCASE", [t])
        ?? (/^\d+$/.test(t) ? db().get("SELECT id, name, active FROM locations WHERE id = ?", [Number(t)]) : undefined);
}
/** The pharmacy a row works in: the one named, else the one the importer works as. */
function pharmacyOf(run, v, opts) {
    const named = findPharmacy(v);
    if (named === undefined)
        fail(`No pharmacy is called “${text(v)}” (Admin → Pharmacies & departments)`);
    const loc = named ?? db().get("SELECT id, name, active FROM locations WHERE id = ?", [run.req.ctx.locationId]);
    if (!loc.active)
        fail(`The pharmacy “${loc.name}” is inactive`);
    if (!opts.mayOthers && loc.id !== run.req.ctx.locationId)
        fail(`“${loc.name}” is another pharmacy: your role changes only your own pharmacy's stock`);
    return loc;
}
/** Remembers a key of this file: a second row with it is wrong (which one would win?). */
function once(run, key, row, what) {
    const before = run.seen.get(key);
    if (before !== undefined)
        fail(`${what} is already on row ${before} of the file`);
    run.seen.set(key, row);
}
const show = (v) => (v == null || v === "" ? "empty" : String(v));
/** The changes of one record: [column, before, after] for each value the file gives that is not already so. */
function diff(pairs) {
    return pairs.filter(([, a, b]) => b !== undefined && b !== null && b !== "" && (typeof b === "number" && typeof a === "number" ? Math.abs(a - b) > 1e-9 : String(a ?? "") !== String(b)))
        .map(([label, a, b]) => `${label}: ${show(a)} → ${show(b)}`);
}
/* ---------------- the kinds ---------------- */
function itemRow(run, c, row) {
    const name = tooLong("Name", text(c.name), 200);
    const f = findItem(c);
    const vals = {
        selection_name: tooLong("Arabic name", text(c.arabicName), 200) || null,
        active_ingredient: tooLong("Active ingredient", text(c.ingredient), 200) || null,
        form: tooLong("Form", text(c.form), 80) || null,
        strength: tooLong("Strength", text(c.strength), 60) || null,
        strength_unit: tooLong("Strength unit", text(c.strengthUnit), 40) || null,
        unit: tooLong("Unit", text(c.unit), 60) || null,
        pack_size: num("Pack size", c.packSize, { above: 0, max: 100_000, decimals: 3 }),
        class: tooLong("Class", text(c.class), 80) || null,
        ven: text(c.ven) ? VEN[text(c.ven).toLowerCase()] ?? fail(`VEN must be V, E or N (not “${text(c.ven)}”)`) : null,
        high_alert: yesNo("High alert", c.highAlert),
        indications: tooLong("Indications", text(c.indications), 1000) || null,
        side_effects: tooLong("Side effects", text(c.sideEffects), 1000) || null,
        unit_price: num("Unit price", c.price, { min: 0, max: 10_000_000, decimals: 4 }),
    };
    const min = num("Minimum", c.min, { min: 0, max: 1_000_000, decimals: 3 });
    const max = num("Maximum", c.max, { min: 0, max: 1_000_000, decimals: 3 });
    const levels = min !== null || max !== null || text(c.pharmacy) ? pharmacyOf(run, c.pharmacy, { mayOthers: true }) : null;
    if (text(c.pharmacy) && min === null && max === null)
        fail("A pharmacy is given but no minimum or maximum");
    let it = f.item;
    const changes = [];
    const warnings = [];
    let status;
    if (!it) {
        if (!name)
            fail(f.no || f.code ? `No item has ${f.no ? `number ${text(c.itemNo)}` : `barcode ${text(c.barcode)}`}: give its name to add it` : "Give the item's name (or its item no. or barcode)");
        if (f.no) {
            const n = f.no.no;
            if (n >= IMPORT_RESERVED_NO)
                fail(`Item no. ${n} is too large (below ${IMPORT_RESERVED_NO} is kept for the hospital's own numbers)`);
            if (f.no.id && f.no.id !== `A${String(n).padStart(5, "0")}`)
                fail(`Item no. “${text(c.itemNo)}” is not an item code`);
        }
        once(run, `item:${name.toLowerCase()}|${vals.strength ?? ""}|${vals.form ?? ""}`, row, `“${name}”`);
        let id, itemNo;
        if (f.no) {
            itemNo = f.no.no;
            id = `A${String(itemNo).padStart(5, "0")}`;
            if (db().get("SELECT 1 FROM items WHERE id = ? OR item_no = ?", [id, itemNo]))
                fail(`Item no. ${text(c.itemNo)} is taken`);
        }
        else
            ({ itemNo, id } = allocateItemNo());
        db().run(`INSERT INTO items(id, item_no, name, selection_name, active_ingredient, form, strength, strength_unit, unit, pack_size, class, ven, high_alert, unit_price, indications, side_effects, active)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1)`, [id, itemNo, name, vals.selection_name, vals.active_ingredient, vals.form, vals.strength, vals.strength_unit, vals.unit,
            vals.pack_size, vals.class, vals.ven, vals.high_alert ?? 0, vals.unit_price, vals.indications, vals.side_effects]);
        it = db().get(`${ITEM} WHERE id = ?`, [id]);
        changes.push(`New item ${id}`);
        status = "new";
    }
    else {
        if (f.no && f.by === "name")
            fail(`No item has number ${text(c.itemNo)}, but “${it.name}” is item ${it.id}: correct the number, or leave it empty to change ${it.id}`);
        once(run, `item:${it.id}`, row, `Item ${it.id}`);
        if (!it.active)
            warnings.push("This item is inactive (Items → activate it to use it)");
        const newName = name && f.by !== "name" ? name : undefined;
        if (newName && newName !== it.name) {
            const dup = db().get("SELECT id FROM items WHERE active = 1 AND TRIM(name) = ? COLLATE NOCASE AND IFNULL(strength,'') = IFNULL(?,'') AND IFNULL(form,'') = IFNULL(?,'') AND id <> ?", [newName, vals.strength ?? it.strength, vals.form ?? it.form, it.id]);
            if (dup)
                fail(`An active item with the same name, strength and form exists (${dup.id})`);
        }
        const ch = diff([["Name", it.name, newName], ["Arabic name", it.selection_name, vals.selection_name], ["Active ingredient", it.active_ingredient, vals.active_ingredient],
            ["Form", it.form, vals.form], ["Strength", it.strength, vals.strength], ["Strength unit", it.strength_unit, vals.strength_unit], ["Unit", it.unit, vals.unit],
            ["Pack size", it.pack_size, vals.pack_size], ["Class", it.class, vals.class], ["VEN", it.ven, vals.ven],
            ["High alert", it.high_alert ? "Yes" : "No", vals.high_alert === null ? null : vals.high_alert ? "Yes" : "No"], ["Unit price", it.unit_price, vals.unit_price],
            ["Indications", it.indications, vals.indications], ["Side effects", it.side_effects, vals.side_effects]]);
        if (ch.length) {
            const keep = (v, cur) => (v === null ? cur : v);
            db().run(`UPDATE items SET name = ?, selection_name = ?, active_ingredient = ?, form = ?, strength = ?, strength_unit = ?, unit = ?, pack_size = ?, class = ?, ven = ?,
        high_alert = ?, unit_price = ?, indications = ?, side_effects = ? WHERE id = ?`, [newName ?? it.name, keep(vals.selection_name, it.selection_name), keep(vals.active_ingredient, it.active_ingredient),
                keep(vals.form, it.form), keep(vals.strength, it.strength), keep(vals.strength_unit, it.strength_unit), keep(vals.unit, it.unit), keep(vals.pack_size, it.pack_size),
                keep(vals.class, it.class), keep(vals.ven, it.ven), keep(vals.high_alert, it.high_alert), keep(vals.unit_price, it.unit_price),
                keep(vals.indications, it.indications), keep(vals.side_effects, it.side_effects), it.id]);
        }
        changes.push(...ch);
        status = ch.length ? "update" : "same";
    }
    // the barcode: linked to this item (refused when it is another's)
    if (f.code) {
        const cur = db().get("SELECT c.item_id, i.name FROM item_barcodes c JOIN items i ON i.id = c.item_id WHERE c.code = ?", [f.code]);
        if (cur && cur.item_id !== it.id)
            fail(`Barcode ${text(c.barcode)} is linked to “${cur.name}” (${cur.item_id})`);
        if (!cur) {
            db().run("INSERT INTO item_barcodes(code, item_id, created_at, created_by) VALUES (?,?,?,?)", [f.code, it.id, nowIso(), run.req.ctx.userId]);
            changes.push(`Barcode ${f.code} linked`);
            if (status === "same")
                status = "update";
        }
    }
    if (levels) {
        const cur = db().get("SELECT min_qty, max_qty FROM stock_levels WHERE item_id = ? AND location_id = ?", [it.id, levels.id]);
        const lo = min ?? cur?.min_qty ?? null, hi = max ?? cur?.max_qty ?? null;
        if (lo !== null && hi !== null && lo > hi)
            fail(`The minimum (${lo}) is above the maximum (${hi})`);
        const ch = diff([[`Minimum at ${levels.name}`, cur?.min_qty ?? null, min], [`Maximum at ${levels.name}`, cur?.max_qty ?? null, max]]);
        if (ch.length) {
            db().run(`INSERT INTO stock_levels(item_id, location_id, min_qty, max_qty, updated_at) VALUES (?,?,?,?,?)
        ON CONFLICT(item_id, location_id) DO UPDATE SET min_qty = excluded.min_qty, max_qty = excluded.max_qty, updated_at = excluded.updated_at`, [it.id, levels.id, lo, hi, nowIso()]);
            changes.push(...ch);
            if (status === "same")
                status = "update";
        }
    }
    const label = [it.id, it.name].join(" · ");
    return { row, status, label, changes, ...(warnings.length && { warnings }) };
}
function departmentRow(run, c, row) {
    const name = tooLong("Department", text(c.name), 120);
    if (!name)
        fail("Give the department's name");
    once(run, `dept:${name.toLowerCase()}`, row, `“${name}”`);
    const pharmacyName = tooLong("Pharmacy", text(c.pharmacy), 80);
    const changes = [];
    let loc = findPharmacy(pharmacyName);
    if (loc === undefined) {
        const id = db().run("INSERT INTO locations(name, active) VALUES (?, 1)", [pharmacyName]).lastId;
        loc = { id, name: pharmacyName, active: 1 };
        changes.push(`New pharmacy “${pharmacyName}”`);
    }
    if (loc && !loc.active)
        fail(`The pharmacy “${loc.name}” is inactive`);
    const cur = db().get("SELECT id, location_id, active FROM departments WHERE TRIM(name) = ? COLLATE NOCASE", [name]);
    if (!cur) {
        if (!loc)
            fail("Give the pharmacy that serves it");
        db().run("INSERT INTO departments(name, location_id, active) VALUES (?,?,1)", [name, loc.id]);
        return { row, status: "new", label: name, changes: [`New department, served by ${loc.name}`, ...changes] };
    }
    const warnings = cur.active ? undefined : ["This department is inactive"];
    if (!loc || loc.id === cur.location_id)
        return { row, status: changes.length ? "update" : "same", label: name, changes, ...(warnings && { warnings }) };
    const before = cur.location_id == null ? "no pharmacy" : db().get("SELECT name FROM locations WHERE id = ?", [cur.location_id])?.name;
    // its patients move with it (a department's pharmacy is where its patients are served)
    db().run("UPDATE departments SET location_id = ? WHERE id = ?", [loc.id, cur.id]);
    const patients = Number(db().get("SELECT COUNT(*) n FROM patients WHERE department_id = ? AND active = 1", [cur.id])?.n ?? 0);
    changes.push(`Pharmacy: ${before} → ${loc.name}`);
    if (patients)
        changes.push(patients === 1 ? `Its current patient is served by ${loc.name} from now on` : `Its current patients (${patients}) are served by ${loc.name} from now on`);
    return { row, status: "update", label: name, changes, ...(warnings && { warnings }) };
}
/** Roles by name or key, in English or as the Arabic screens call the built-in ones. */
const ROLE_AR = { "صيدلي": "pharmacist", "صيدلاني": "pharmacist", "صيدلي أول": "senior", "صيدلي اول": "senior", "مدير الصيدلية": "manager",
    "مدير صيدلية": "manager", "مراجع": "viewer", "مشاهد": "viewer", "مالك": "owner", "المالك": "owner" };
function roleOf(v) {
    const t = text(v);
    const key = ROLE_AR[t];
    const r = db().get("SELECT id, key, name FROM roles WHERE TRIM(name) = ? COLLATE NOCASE OR key = ? COLLATE NOCASE", [t, key ?? t]);
    return r ?? fail(`No role is called “${t}” (Admin → Roles)`);
}
/** A first password: letters and digits that cannot be mistaken for one another, at least the hospital's minimum. */
export function firstPassword() {
    const abc = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    const len = Math.max(10, settingNum("auth.password_min") || 0);
    return Array.from({ length: len }, () => abc[randomInt(abc.length)]).join("");
}
function userRow(run, c, row) {
    const username = text(c.username);
    if (!username)
        fail("Give the username");
    if (username.length < 2 || username.length > 40 || !/^[A-Za-z0-9._-]+$/.test(username))
        fail(`Username “${username}”: 2 to 40 English letters, digits and . _ -`);
    once(run, `user:${username.toLowerCase()}`, row, `“${username}”`);
    const displayName = tooLong("Full name", text(c.name), 80);
    const role = text(c.role) ? roleOf(c.role) : null;
    const named = findPharmacy(c.pharmacy);
    if (named === undefined)
        fail(`No pharmacy is called “${text(c.pharmacy)}”`);
    if (named && !named.active)
        fail(`The pharmacy “${named.name}” is inactive`);
    const req = run.req;
    // the rules of Admin → Users (admin/roles.ts): who may give which role, and which home pharmacy
    const check = (f) => { try {
        f();
    }
    catch (e) {
        if (e instanceof HttpError)
            fail(e.message);
        throw e;
    } };
    const u = db().get("SELECT * FROM users WHERE username = ?", [username]);
    if (!u) {
        if (!displayName)
            fail("Give the full name of a new account");
        if (!role)
            fail("Give the role of a new account");
        let given;
        check(() => { given = roleToGive(req, { roleId: role.id }); assertHomePharmacy(req, named?.id ?? null); });
        const password = run.write ? firstPassword() : "";
        db().run("INSERT INTO users(username, display_name, password_hash, role, role_id, location_id, active, must_change_password, created_at) VALUES (?,?,?,?,?,?,1,1,?)", [username, displayName, run.write ? newPasswordHash(password) : "!", given.level, given.id, named?.id ?? null, nowIso()]);
        if (run.write)
            run.firstPasswords.push({ username, displayName, password });
        return { row, status: "new", label: `${username} · ${displayName}`, changes: [`New account: ${role.name}${named ? `, ${named.name}` : ""}`, "A first password is given when you import"] };
    }
    check(() => assertMayManage(req, u));
    const curRole = db().get("SELECT name, key FROM roles WHERE id = ?", [u.role_id]);
    const curLoc = u.location_id == null ? null : db().get("SELECT name FROM locations WHERE id = ?", [u.location_id])?.name ?? null;
    const changes = diff([["Full name", u.display_name, displayName || null], ["Role", curRole?.name ?? null, role && role.id !== u.role_id ? role.name : null],
        ["Pharmacy", curLoc ?? "none", named && named.id !== u.location_id ? named.name : null]]);
    if (!changes.length)
        return { row, status: "same", label: `${username} · ${u.display_name}`, changes: [] };
    let roleId = u.role_id, level = u.role;
    if (role && role.id !== u.role_id) {
        if (u.id === req.ctx.userId)
            fail("You cannot change your own role");
        if (curRole?.key === "owner") {
            const owners = Number(db().get("SELECT COUNT(*) n FROM users u JOIN roles r ON r.id = u.role_id WHERE r.key = 'owner' AND u.active = 1")?.n ?? 0);
            if (owners <= 1)
                fail("This is the only owner — give another account the owner role first");
        }
        check(() => { const g = roleToGive(req, { roleId: role.id }); roleId = g.id; level = g.level; });
    }
    if (named && named.id !== u.location_id)
        check(() => assertHomePharmacy(req, named.id));
    db().run("UPDATE users SET display_name = ?, role = ?, role_id = ?, location_id = ? WHERE id = ?", [displayName || u.display_name, level, roleId, named && named.id !== u.location_id ? named.id : u.location_id, u.id]);
    // a new role or home pharmacy takes effect at once, as in Admin → Users
    if (roleId !== u.role_id || (named && named.id !== u.location_id))
        db().run("DELETE FROM sessions WHERE user_id = ? AND token <> ?", [u.id, req.ctx.token]);
    return { row, status: "update", label: `${username} · ${displayName || u.display_name}`, changes };
}
function stockRow(run, c, row) {
    const req = run.req;
    const loc = pharmacyOf(run, c.pharmacy, { mayOthers: req.ctx.perms.has("pharmacies.all") });
    if (!text(c.itemNo) && !text(c.barcode) && !text(c.name))
        fail("Give the item's number, barcode or exact name");
    const { item, by, no } = findItem(c);
    if (no && item && by !== "no")
        fail(`No item has number ${text(c.itemNo)} (the ${by} is “${item.name}”, ${item.id}): correct the number, or leave it empty`);
    if (!item)
        fail(`No item has ${text(c.itemNo) ? `number ${text(c.itemNo)}` : text(c.barcode) ? `barcode ${text(c.barcode)}` : `the name “${text(c.name)}”`} — import the catalogue first`);
    const it = item;
    if (!it.active)
        fail(`“${it.name}” is inactive — activate it first`);
    const batchNo = tooLong("Batch", text(c.batch), 60);
    if (!batchNo)
        fail("Give the batch number");
    if (batchNo.toUpperCase() === PLACEHOLDER.batchNo)
        fail(`Batch ${PLACEHOLDER.batchNo} is kept for temporary stock`);
    const rawExp = text(c.expiry);
    if (!rawExp)
        fail("Give the expiry date");
    const expiry = expiryOf(rawExp) ?? fail(`Expiry “${rawExp}” is not a date: write it day first, 31/12/2027 (or 12/2027)`);
    if (expiry < run.today)
        fail(`Expired on ${dmy(expiry)}: expired stock is not taken in (write it off where it is)`);
    if (!text(c.qty))
        fail("Give the quantity (0 for none)");
    const qty = num("Quantity", c.qty, { min: 0, max: 1_000_000, decimals: 3 });
    const cost = num("Unit cost", c.cost, { min: 0, max: 10_000_000, decimals: 4 });
    once(run, `stock:${loc.id}|${it.id}|${batchNo.toLowerCase()}|${expiry}`, row, `Batch ${batchNo} of ${it.id} at ${loc.name}`);
    const recall = recalledLot(db(), it.id, batchNo);
    if (recall)
        fail(`Batch ${batchNo} of “${it.name}” is recalled${recall.reference ? ` (${recall.reference})` : ""}`);
    const label = `${it.id} · ${it.name} · ${batchNo}`;
    const cur = db().get("SELECT id, qty, is_placeholder, unit_cost FROM batches WHERE item_id = ? AND location_id = ? AND batch_no = ? COLLATE NOCASE AND IFNULL(expiry_date,'') = ? ORDER BY id LIMIT 1", [it.id, loc.id, batchNo, expiry]);
    if (cur?.is_placeholder)
        fail("This is a temporary batch (TEMP)");
    const note = "Opening stock (Excel import)";
    if (!cur) {
        if (qty === 0)
            return { row, status: "same", label, changes: ["Quantity 0 and no such batch: nothing to add"] };
        // (1.74) the cost goes on the batch only: a starting count is not a purchase, and receive() would also make it the
        // item's price, so the catalogue file and the stock file imported in turn would keep undoing each other
        const [got] = receive(db(), loc.id, [{ itemId: it.id, batchNo, expiry, qty, unitPrice: null }], req.ctx.userId, note);
        if (cost !== null)
            db().run("UPDATE batches SET unit_cost = ? WHERE id = ?", [cost, got.batchId]);
        return { row, status: "new", label, changes: [`New batch at ${loc.name}: ${qty}${it.unit ? ` ${it.unit}` : ""}, expires ${dmy(expiry)}${cost !== null ? `, ${cost} EGP each` : ""}`] };
    }
    const changes = [];
    const delta = round3(qty - cur.qty);
    if (delta !== 0) {
        // counted to the file's quantity, as a stock count does (an adjust movement in the ledger)
        move(db(), cur.id, "adjust", delta, req.ctx.userId, `Stock count: ${note}`);
        changes.push(`On hand at ${loc.name}: ${round3(cur.qty)} → ${qty}`);
    }
    if (cost !== null && (cur.unit_cost == null || Math.abs(cur.unit_cost - cost) > 1e-9)) {
        db().run("UPDATE batches SET unit_cost = ? WHERE id = ?", [cost, cur.id]);
        changes.push(`Unit cost: ${show(cur.unit_cost)} → ${cost}`);
    }
    return { row, status: changes.length ? "update" : "same", label, changes };
}
const ROWS = { items: itemRow, departments: departmentRow, users: userRow, stock: stockRow };
/* ---------------- the import ---------------- */
/** The template's own example row, left in the file: never imported. */
function isExample(kind, c) {
    const cols = IMPORT_KINDS[kind].columns.filter((x) => x.example !== null);
    return cols.every((x) => text(c[x.key]) === String(x.example)) && IMPORT_KINDS[kind].columns.every((x) => x.example !== null || !text(c[x.key]));
}
/**
 * Reads the sheet's rows (the first row: the headings) and makes each one's change. `write`: keep the changes (the
 * import), else roll them all back (the preview). `expect`: the preview's counts; the import is refused when the data
 * changed since (a different result would surprise whoever confirmed it).
 */
export function runImport(req, kind, sheet, write, opts = {}) {
    const def = IMPORT_KINDS[kind];
    const first = sheet.findIndex((r) => r.some((v) => text(v)));
    if (first < 0)
        throw new HttpError(400, "The sheet is empty");
    const { at, ignored, passwords } = mapHeadings(def, sheet[first]);
    if (!Object.keys(at).length)
        throw new HttpError(400, "The first row must hold the column headings, as in the template (download it from here)");
    const missing = def.columns.filter((c) => c.required === true && at[c.key] === undefined);
    if (missing.length)
        throw new HttpError(400, `The sheet has no ${missing.map((c) => `“${c.en}”`).join(" or ")} column`);
    if (kind === "stock" && at.itemNo === undefined && at.barcode === undefined && at.name === undefined)
        throw new HttpError(400, "The sheet needs an “Item no.”, “Barcode” or “Item name” column");
    const body = sheet.slice(first + 1);
    const data = body.map((r, i) => ({ row: first + i + 2, r })).filter(({ r }) => r.some((v) => text(v)));
    if (!data.length)
        throw new HttpError(400, "The sheet has headings but no rows under them");
    if (data.length > MAX_ROWS)
        throw new HttpError(400, `The sheet has ${data.length.toLocaleString("en-US")} rows: at most ${MAX_ROWS.toLocaleString("en-US")} in one import — split it into files`);
    const notes = [];
    if (passwords)
        notes.push("The file's password column is left out: passwords are never taken from a file. Each new account gets a first password when you import, to be changed at the first sign-in.");
    const run = { req, write, today: today(), seen: new Map(), firstPasswords: [] };
    const exec = () => {
        const rows = data.map(({ row, r }) => {
            const c = Object.fromEntries(Object.entries(at).map(([k, i]) => [k, String(r[i] ?? "")]));
            if (isExample(kind, c))
                return { row, status: "error", label: "", changes: [], error: "This is the template's example row — delete it, or write your own over it" };
            try {
                return db().tx(() => ROWS[kind](run, c, row));
            }
            catch (e) {
                if (e instanceof RowError)
                    return { row, status: "error", label: text(c.name) || text(c.username) || text(c.itemNo) || text(c.barcode), changes: [], error: e.message };
                throw e;
            }
        });
        const counts = { new: 0, update: 0, same: 0, error: 0 };
        for (const r of rows)
            counts[r.status]++;
        const result = { kind, rows, counts, ignored, notes };
        if (!write)
            throw new Preview(result);
        if (opts.expect && ["new", "update", "error"].some((k) => opts.expect[k] !== undefined && opts.expect[k] !== counts[k]))
            throw new HttpError(409, "The data changed since the preview: look at the preview again before importing", { counts });
        if (counts.new || counts.update) {
            audit(req, "data.import", "system", kind, { kind, file: opts.file ?? null, ...counts,
                rows: rows.filter((r) => r.status === "new" || r.status === "update").slice(0, 500).map((r) => ({ row: r.row, status: r.status, label: r.label, changes: r.changes.slice(0, 20) })) });
        }
        return { ...result, ...(kind === "users" && { firstPasswords: run.firstPasswords }) };
    };
    try {
        return db().tx(exec);
    }
    catch (e) {
        if (e instanceof Preview)
            return e.result;
        throw e;
    }
}
