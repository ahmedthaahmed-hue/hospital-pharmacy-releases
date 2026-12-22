// (1.75) Passwords move to the stronger hash (passwords.ts) without anyone doing anything: a password from before is
// hashed again when its owner next signs in on the main server.
//
// Pharmacy PCs sign their users in against their own copy of the accounts, and a PC still on a version before 1.75 cannot
// read the new hash: its staff would be locked out until it updates. So nothing is written in the new form, for new
// passwords either, while a connected PC runs an older version.
import { db } from "../db/index.js";
import { nodeConfig } from "../platform/node-config.js";
import { compareVersions } from "../platform/version.js";
import { hashPassword, hashShort, needsRehash } from "./passwords.js";
const SINCE = "1.75.0";
/** Every connected pharmacy PC reads the new hash. */
export function allReadNewHash() {
    return db().all("SELECT version FROM nodes WHERE status = 'active'")
        .every((n) => n.version != null && compareVersions(n.version, SINCE) >= 0);
}
/** The hash to keep for a new password. */
export const newPasswordHash = (pw) => (allReadNewHash() ? hashPassword(pw) : hashShort(pw));
/** The password was just proven right: keep it at the current strength. Main server only: a PC's accounts are a copy. */
export function upgradeHash(userId, pw, stored) {
    if (nodeConfig().role === "pharmacy" || !needsRehash(stored) || !allReadNewHash())
        return;
    // (only over the hash that was checked: a password changed at the same moment wins)
    db().run("UPDATE users SET password_hash = ? WHERE id = ? AND password_hash = ?", [hashPassword(pw), userId, stored]);
}
