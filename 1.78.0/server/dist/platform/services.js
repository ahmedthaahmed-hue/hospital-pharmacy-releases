// Background work each role runs: the main server backs up and checks the signed control file; a pharmacy PC syncs.
// Started at boot, and right after the first-run setup gives this PC its role (no restart needed).
import { startBackupSchedule } from "../modules/admin/backup.js";
import { nodeConfig } from "./node-config.js";
import { agent } from "./pharmacy-agent.js";
import { autoUpdate, checkControl } from "./updater.js";
import { startDemoResetSchedule } from "./demo-reset.js";
import { pruneAppliedOps } from "./hub.js";
import { checkOldServersLicence, followTerm, refreshLicence, rememberTerm } from "./licence.js";
import { sendFleetReport } from "./fleet.js";
import { pollInbox, pollSeconds } from "../modules/his/apply.js";
import { exportDispensing } from "../modules/his/export.js";
import { rememberServerIdentity, serverMoving } from "./server-move.js";
import { startGenerationMark } from "./generation.js";
import { startStandbyWatch } from "./standby-watch.js";
import { noteRealUse } from "./real-use.js";
import { startRetentionSchedule } from "../modules/admin/retention.js";
import { startCareDays } from "../modules/care/days.js";
let started = false;
export function startRoleServices() {
    const role = nodeConfig().role;
    if (started || role === "unset")
        return;
    started = true;
    if (role === "server") {
        // (1.71) its certificate and id ride in its backups, for a restore onto a new PC (platform/server-move.ts)
        rememberServerIdentity();
        // (1.75) it was started for real use: remembered outside the database too, so its demo days cannot come back
        noteRealUse();
        // (1.74) a database put back by hand since the last start: a new generation, so the PCs send their kept work again
        startGenerationMark();
        // (1.76) an old main server and the standby that took over from it look for each other (standby-watch.ts)
        startStandbyWatch();
        startBackupSchedule();
        // (1.74) once a night, with nobody working: old daily-run labels and audit entries go, the file is compacted if worth it
        startRetentionSchedule();
        startCareDays(); // (1.78) the day's line of the health history
        // Check the signed control file (updates + the owner's off switch) now and every 10 minutes (and whenever the app
        // is opened, updater.ts checkOnOpen).
        // ... and, every 30 minutes, look for a licence published for it (licences/<machine code>.licence: none yet, a
        // renewal, more PCs; licence.ts refreshLicence), and, when the hospital allows it, report version, licence and
        // health to the owner (fleet.ts).
        // (1.78) the end of its licence is kept in its database, for its backups; one restored from another server follows
        // that server's (licence.ts)
        followTerm();
        const licence = () => {
            refreshLicence().catch(() => { }).then(checkOldServersLicence).catch(() => { }).finally(rememberTerm);
        };
        const report = () => { void sendFleetReport().catch(() => { }); licence(); };
        void checkControl().then(report, report);
        setInterval(() => void checkControl().catch(() => { }), 10 * 60 * 1000).unref();
        setInterval(report, 30 * 60 * 1000).unref();
        // The demo hospital goes back to the default demo each midnight (demo-reset.ts; nothing happens on real data).
        startDemoResetSchedule();
        // A newer version installs itself once nobody has saved anything for a few minutes (updater.ts autoUpdate).
        setInterval(() => void autoUpdate(), 60 * 1000).unref();
        // The hospital system link (modules/his/): read the inbox folder, and write the dispensing file when due.
        const his = async () => {
            // (1.71) not while this main server is being moved: what it read now would not reach the new PC
            try {
                if (!serverMoving()) {
                    await pollInbox();
                    exportDispensing();
                }
            }
            catch { /* shown on the Hospital system page */ }
            let every = 60;
            try {
                every = pollSeconds();
            }
            catch { /* the default */ }
            setTimeout(() => void his(), every * 1000).unref();
        };
        setTimeout(() => void his(), 5000).unref();
        // Keep the repeat-protection table small.
        const prune = () => { try {
            pruneAppliedOps();
        }
        catch { /* next day */ } };
        prune();
        setInterval(prune, 24 * 3600 * 1000).unref();
    }
    if (role === "pharmacy")
        agent().start();
}
