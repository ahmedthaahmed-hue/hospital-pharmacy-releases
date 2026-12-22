// (1.74) Compressed backups. A backup was a VACUUM INTO copy of the database: encrypted page by page, so it does not
// compress at all (a 100 MB sample of the 1.45 GB test database gzipped to 100.0 MB), and with indexes, ~78 kept copies
// of a big hospital's database were about 280 GB. A backup is now a packed file (.hpsbak): every table's rows, read in
// one transaction (a consistent copy, like VACUUM INTO), gzip-compressed and encrypted (AES-256-GCM) with a key made
// from the database key. Indexes are not stored: a restore rebuilds them. The plain database is never on the disk,
// not even for a moment: rows go from SQLite straight into the compressor and the cipher.
//
// The file: "HPSBAK1\n", a 12-byte IV, the encrypted body, the 16-byte GCM tag (which proves every byte is as written).
// The body is a run of gzip members, each with its length (u32) in front; inside, records each with their length in
// front, in V8's serialisation (numbers, text, BLOBs and NULL as SQLite gave them):
//   { hps: 1, made, userVersion }            first
//   { table, sql, cols }                     then that table's rows, in arrays of rows
//   { end, rows }                            after them
//   { schema: [index, trigger and view SQL], seq: [[table, seq]] }   then { done: true, counts }
// A database without a key (development) writes "HPSBAK0\n" and the body unencrypted.
// Older backups (.sqlite) are still listed, checked and restored as before (backup-file.ts, platform/hub.ts restore).
import Database from "better-sqlite3-multiple-ciphers";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { closeSync, fstatSync, openSync, readSync, renameSync, rmSync, writeSync } from "node:fs";
import { deserialize, serialize } from "node:v8";
import { gunzipSync, gzipSync } from "node:zlib";
import { keyPragma } from "../../platform/keys.js";
const MAGIC_ENC = Buffer.from("HPSBAK1\n"), MAGIC_PLAIN = Buffer.from("HPSBAK0\n");
const IV = 12, TAG = 16;
/** Rows gathered before a gzip member is written (bounded memory, whatever the database's size). */
const MEMBER_BYTES = 4 * 1024 ** 2;
const ROWS_PER_RECORD = 500;
const packKey = (dbKey) => createHash("sha256").update(`hps-backup\0${dbKey}`).digest();
/** True when the first bytes are those of a packed backup. */
export const isPacked = (head) => head.subarray(0, 8).equals(MAGIC_ENC) || head.subarray(0, 8).equals(MAGIC_PLAIN);
export function fileIsPacked(file) {
    const fd = openSync(file, "r");
    try {
        const b = Buffer.alloc(8);
        return readSync(fd, b, 0, 8, 0) === 8 && isPacked(b);
    }
    finally {
        closeSync(fd);
    }
}
/** Writes a packed backup of `source` (an open connection, read-only is enough) to `target`; returns its size. */
export function packBackup(source, dbKey, target) {
    const tmp = `${target}.partial`;
    const fd = openSync(tmp, "w");
    let ok = false;
    try {
        const iv = randomBytes(IV);
        const cipher = dbKey ? createCipheriv("aes-256-gcm", packKey(dbKey), iv) : null;
        writeSync(fd, dbKey ? MAGIC_ENC : MAGIC_PLAIN);
        if (cipher)
            writeSync(fd, iv);
        const out = (b) => { if (b.length)
            writeSync(fd, cipher ? cipher.update(b) : b); };
        let parts = [], held = 0;
        const flush = () => {
            if (!held)
                return;
            const gz = gzipSync(Buffer.concat(parts), { level: 6 });
            const len = Buffer.alloc(4);
            len.writeUInt32LE(gz.length);
            out(len);
            out(gz);
            parts = [];
            held = 0;
        };
        const put = (r) => {
            const v = serialize(r), len = Buffer.alloc(4);
            len.writeUInt32LE(v.length);
            parts.push(len, v);
            held += v.length + 4;
            if (held >= MEMBER_BYTES)
                flush();
        };
        // one read transaction: every table as of the same moment, while the server goes on writing (WAL)
        source.exec("BEGIN");
        try {
            put({ hps: 1, made: new Date().toISOString(), userVersion: Number(source.pragma("user_version", { simple: true })) || 0 });
            const objects = source.prepare("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY rowid").all();
            const counts = {};
            for (const t of objects.filter((o) => o.type === "table" && !o.name.startsWith("sqlite_"))) {
                const cols = source.prepare(`PRAGMA table_info("${t.name.replace(/"/g, '""')}")`).all().map((c) => c.name);
                put({ table: t.name, sql: t.sql, cols });
                const st = source.prepare(`SELECT ${cols.map((c) => `"${c.replace(/"/g, '""')}"`).join(", ")} FROM "${t.name.replace(/"/g, '""')}"`).raw(true);
                let batch = [], n = 0;
                for (const row of st.iterate()) {
                    batch.push(row);
                    n++;
                    if (batch.length >= ROWS_PER_RECORD) {
                        put(batch);
                        batch = [];
                    }
                }
                if (batch.length)
                    put(batch);
                put({ end: t.name, rows: n });
                counts[t.name] = n;
            }
            const hasSeq = objects.some((o) => o.name === "sqlite_sequence");
            const seq = hasSeq ? source.prepare("SELECT name, seq FROM sqlite_sequence").raw(true).all() : [];
            put({ schema: objects.filter((o) => o.type !== "table").map((o) => o.sql), seq });
            put({ done: true, counts });
        }
        finally {
            source.exec("COMMIT");
        }
        flush();
        if (cipher) {
            writeSync(fd, cipher.final());
            writeSync(fd, cipher.getAuthTag());
        }
        ok = true;
    }
    finally {
        closeSync(fd);
        if (!ok)
            rmSync(tmp, { force: true });
    }
    renameSync(tmp, target);
    const f = openSync(target, "r");
    try {
        return fstatSync(f).size;
    }
    finally {
        closeSync(f);
    }
}
/**
 * Reads a packed backup record by record. Throws if it is not one, if the key does not open it, or if any byte was
 * changed (the GCM tag, checked at the end: a caller keeps nothing it built until this returns).
 */
export function readPacked(file, dbKey, onRecord) {
    const fd = openSync(file, "r");
    try {
        const size = fstatSync(fd).size;
        const head = Buffer.alloc(8 + IV);
        readSync(fd, head, 0, head.length, 0);
        const enc = head.subarray(0, 8).equals(MAGIC_ENC);
        if (!enc && !head.subarray(0, 8).equals(MAGIC_PLAIN))
            throw new Error("Not a backup of this system");
        if (enc && !dbKey)
            throw new Error("This backup is encrypted: it needs the database key");
        if (enc && size < 8 + IV + TAG)
            throw new Error("The backup is cut short");
        let decipher = null;
        let pos = 8, end = size;
        if (enc) {
            decipher = createDecipheriv("aes-256-gcm", packKey(dbKey), head.subarray(8, 8 + IV));
            const tag = Buffer.alloc(TAG);
            readSync(fd, tag, 0, TAG, size - TAG);
            decipher.setAuthTag(tag);
            pos = 8 + IV;
            end = size - TAG;
        }
        let pending = Buffer.alloc(0);
        const members = (b) => {
            pending = pending.length ? Buffer.concat([pending, b]) : b;
            while (pending.length >= 4) {
                const len = pending.readUInt32LE(0);
                if (pending.length < 4 + len)
                    break;
                let body;
                try {
                    body = gunzipSync(pending.subarray(4, 4 + len));
                }
                catch {
                    throw new Error(enc ? "The backup does not open with this database's key, or is damaged" : "The backup is damaged");
                }
                pending = pending.subarray(4 + len);
                for (let i = 0; i < body.length;) {
                    const n = body.readUInt32LE(i);
                    onRecord(deserialize(body.subarray(i + 4, i + 4 + n)));
                    i += 4 + n;
                }
            }
        };
        const chunk = Buffer.alloc(4 * 1024 ** 2);
        while (pos < end) {
            const got = readSync(fd, chunk, 0, Math.min(chunk.length, end - pos), pos);
            if (got <= 0)
                throw new Error("The backup is cut short");
            pos += got;
            const part = Buffer.from(chunk.subarray(0, got));
            members(decipher ? decipher.update(part) : part);
        }
        if (decipher) {
            try {
                members(decipher.final());
            }
            catch {
                throw new Error("The backup does not open with this database's key, or was changed or damaged");
            }
        }
        if (pending.length)
            throw new Error("The backup is cut short");
    }
    finally {
        closeSync(fd);
    }
}
/** What a packed backup holds, read whole (every byte checked): its table counts, or why it cannot be used. */
export function inspectPacked(file, dbKey) {
    let made = null, counts = null;
    const seen = {};
    let table = null;
    readPacked(file, dbKey, (r) => {
        if (Array.isArray(r)) {
            if (!table)
                throw new Error("The backup is damaged");
            seen[table] += r.length;
            return;
        }
        if ("hps" in r)
            made = r.made;
        else if ("table" in r) {
            table = r.table;
            seen[table] = 0;
        }
        else if ("end" in r) {
            if (seen[r.end] !== r.rows)
                throw new Error(`The backup is damaged: ${r.end} is incomplete`);
            table = null;
        }
        else if ("done" in r)
            counts = r.counts;
    });
    if (!counts)
        throw new Error("The backup is cut short");
    return { counts, made };
}
/**
 * Builds a database at `target` from a packed backup, encrypted with `targetKey` (the live database's key). Written
 * under a temporary name and renamed into place only once the whole backup was read and its tag checked.
 */
export function unpackBackup(file, dbKey, target, targetKey) {
    const tmp = `${target}.unpacking`;
    rmSync(tmp, { force: true });
    const c = new Database(tmp);
    let ok = false;
    let counts = {};
    try {
        if (targetKey)
            c.pragma(`key = ${keyPragma(targetKey)}`);
        // the file is thrown away if anything fails: no journal needed while it is built
        c.pragma("journal_mode = OFF");
        c.pragma("synchronous = OFF");
        c.pragma("foreign_keys = OFF");
        let insert = null;
        let userVersion = 0;
        c.exec("BEGIN");
        readPacked(file, dbKey, (r) => {
            if (Array.isArray(r)) {
                for (const row of r)
                    insert.run(row);
                return;
            }
            if ("hps" in r)
                userVersion = r.userVersion;
            else if ("table" in r) {
                c.exec(r.sql);
                insert = c.prepare(`INSERT INTO "${r.table.replace(/"/g, '""')}" (${r.cols.map((x) => `"${x.replace(/"/g, '""')}"`).join(", ")}) VALUES (${r.cols.map(() => "?").join(", ")})`);
            }
            else if ("end" in r)
                insert = null;
            else if ("schema" in r) {
                // indexes, triggers and views once the rows are in (faster, and no trigger fires on the restored rows)
                for (const sql of r.schema)
                    c.exec(sql);
                if (r.seq.length) {
                    c.exec("DELETE FROM sqlite_sequence");
                    const s = c.prepare("INSERT INTO sqlite_sequence(name, seq) VALUES (?, ?)");
                    for (const [name, seq] of r.seq)
                        s.run(name, seq);
                }
            }
            else if ("done" in r)
                counts = r.counts;
        });
        c.exec("COMMIT");
        c.pragma(`user_version = ${Math.trunc(userVersion)}`);
        c.pragma("journal_mode = WAL");
        ok = true;
    }
    finally {
        if (!ok && c.inTransaction) {
            try {
                c.exec("ROLLBACK");
            }
            catch { /* closing anyway */ }
        }
        c.close();
        if (!ok)
            rmSync(tmp, { force: true });
    }
    rmSync(`${tmp}-wal`, { force: true });
    rmSync(`${tmp}-shm`, { force: true });
    renameSync(tmp, target);
    return counts;
}
