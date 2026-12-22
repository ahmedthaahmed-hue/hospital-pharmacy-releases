// Passwords, PINs and one-time recovery codes, kept only as salted scrypt hashes. Two kinds:
// - passwords (from 1.75): "scrypt2:logN:r:p:salt:hash" with $ between the parts, 2^15 / 8 / 3, which is OWASP's floor
//   today, about a quarter of a second a guess. The cost is in the hash, so it can be raised again without losing
//   anyone's password.
// - "scrypt:salt:hash" ($ between the parts), Node's defaults (2^14 / 8 / 1): passwords from before 1.75, hashed again at
//   their owner's next sign-in (auth/password-upgrade.ts), and PINs and recovery codes. A four-digit PIN is protected by
//   the tries it is allowed, not by the cost of a guess; a recovery code is random, and ten are checked at a time.
import { scryptSync, randomBytes, timingSafeEqual } from "node:crypto";
// (the tests sign in thousands of times: a low cost there, with the same code and format)
const LOG_N = process.env.VITEST ? 10 : 15;
const R = 8;
const P = 3;
const LEN = 64;
const PREFIX = ["scrypt2", LOG_N, R, P, ""].join("$");
const derive = (pw, salt, logN, r, p) => scryptSync(pw, salt, LEN, { N: 2 ** logN, r, p, maxmem: 256 * 2 ** logN * r });
/** A hash of a password at the current strength. */
export function hashPassword(pw) {
    const salt = randomBytes(16);
    return PREFIX + [salt.toString("hex"), derive(pw, salt, LOG_N, R, P).toString("hex")].join("$");
}
/** The hash every version reads: PINs, recovery codes, and passwords while a pharmacy PC still runs a version before 1.75. */
export function hashShort(pw) {
    const salt = randomBytes(16);
    return ["scrypt", salt.toString("hex"), scryptSync(pw, salt, LEN).toString("hex")].join("$");
}
export function verifyPassword(pw, stored) {
    const parts = String(stored ?? "").split("$");
    const same = (hashHex, got) => {
        const want = Buffer.from(hashHex, "hex");
        if (want.length !== LEN)
            return false; // a damaged hash: timingSafeEqual would throw (a 500) on the length
        return timingSafeEqual(got(), want);
    };
    if (parts[0] === "scrypt" && parts.length === 3 && parts[1] && parts[2])
        return same(parts[2], () => scryptSync(pw, Buffer.from(parts[1], "hex"), LEN));
    if (parts[0] === "scrypt2" && parts.length === 6 && parts[4] && parts[5]) {
        const [logN, r, p] = parts.slice(1, 4).map(Number);
        // (bounds: a damaged or planted hash must not make a sign-in take minutes or gigabytes)
        if (![logN, r, p].every(Number.isInteger) || logN < 10 || logN > 18 || r < 1 || r > 16 || p < 1 || p > 8)
            return false;
        return same(parts[5], () => derive(pw, Buffer.from(parts[4], "hex"), logN, r, p));
    }
    return false;
}
/** Hashed at an older strength: to be hashed again when the password is known. */
export const needsRehash = (stored) => !String(stored ?? "").startsWith(PREFIX);
/**
 * Hashes no password matches. Checked when the username does not exist (or has no usable hash), so that answer takes as
 * long as a wrong password and the time taken does not tell which usernames exist.
 */
let decoys = null;
const decoy = () => (decoys ??= { current: hashPassword(randomBytes(16).toString("hex")), short: hashShort(randomBytes(16).toString("hex")) });
/**
 * verifyPassword that spends the same time whether or not there is a user to check against, and whichever strength the
 * user's hash is: one check of each kind, always (else a quicker answer would tell accounts apart).
 */
export function checkUserPassword(pw, stored) {
    const s = typeof stored === "string" ? stored : "";
    const short = s.startsWith("scrypt$"), current = s.startsWith("scrypt2$");
    const a = verifyPassword(pw, short ? s : decoy().short);
    const b = verifyPassword(pw, current ? s : decoy().current);
    return short ? a : current && b;
}
/** The same for a PIN, which is always kept as a short hash. */
export function checkPinHash(pin, stored) {
    const usable = typeof stored === "string" && stored.startsWith("scrypt$");
    const ok = verifyPassword(pin, usable ? stored : decoy().short);
    return usable && ok;
}
