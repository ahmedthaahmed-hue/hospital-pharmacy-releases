// (1.69) Staged updates: which version THIS installation should run, from the owner's signed control file.
//
// Until 1.69 every main server took control.json's latestVersion as soon as nobody was working. A bad release then
// reached every hospital within the hour. Now the owner can publish a version to a few pilot installations first:
//
//   latestVersion     the version EVERY installation may have. Main servers before 1.69 read only this, so a pilot
//                     version is never in it until the owner promotes it: an old server never goes ahead.
//   pilotVersion      a newer version, for the pilot installations only…
//   pilot             …these machine codes (lower-case hex, as licences name them)
//   pilotSince        when it was published to the pilot
//   promoteAfterDays  every other installation takes it this many days after pilotSince, by itself (none: only when
//                     the owner promotes it, which makes it latestVersion)
//   hold              machine code → a version that installation stays on (or "current": whatever it runs now);
//                     obeyed by 1.69 and later only
//   critical          a version every installation takes at once, held ones too (a security fix). Publish sets it with
//                     latestVersion, so main servers before 1.69 take it too.
//
// The decision is here alone (pure, tested in rollout.test.ts); updater.ts asks it for the version to install.
import { compareVersions } from "./version.js";
const VERSION = /^\d+\.\d+\.\d+$/;
const code = (s) => String(s ?? "").toLowerCase().replace(/[^0-9a-f]/g, "");
const newer = (a, b) => compareVersions(a, b) > 0;
/**
 * The version this installation (machine code `machine`, running `current`) should run now. Never lower than what
 * the control file lets everyone have unless held; never a version the file does not name. Fields that are missing or
 * not what they should be are ignored (the file is the owner's, signed, but an older Publish writes none of them).
 */
export function targetVersion(c, machine, current, now = Date.now()) {
    let version = c.latestVersion, why = "everyone";
    const me = machine ? code(machine) : "";
    if (typeof c.pilotVersion === "string" && VERSION.test(c.pilotVersion) && newer(c.pilotVersion, version)) {
        const inPilot = !!me && Array.isArray(c.pilot) && c.pilot.some((m) => code(m) === me);
        const since = typeof c.pilotSince === "string" ? Date.parse(c.pilotSince) : NaN;
        const days = typeof c.promoteAfterDays === "number" && Number.isFinite(c.promoteAfterDays) && c.promoteAfterDays >= 0 ? c.promoteAfterDays : null;
        if (inPilot) {
            version = c.pilotVersion;
            why = "pilot";
        }
        else if (days !== null && Number.isFinite(since) && now >= since + days * 86_400_000) {
            version = c.pilotVersion;
            why = "promoted";
        }
    }
    const held = me && c.hold && typeof c.hold === "object" ? Object.entries(c.hold).find(([k]) => code(k) === me)?.[1] : undefined;
    if (typeof held === "string") {
        const stay = held === "current" ? current : VERSION.test(held) ? held : null;
        if (stay && newer(version, stay)) {
            const crit = typeof c.critical === "string" && VERSION.test(c.critical) && newer(c.critical, stay) && !newer(c.critical, version) ? c.critical : null;
            if (crit) {
                version = crit;
                why = "critical";
            }
            else {
                version = stay;
                why = "held";
            }
        }
    }
    return { version, why };
}
/** Every version the control file names (a pharmacy PC may carry any of them to its main server, updater.ts). */
export function namedVersions(c) {
    return [c.latestVersion, c.pilotVersion, c.critical].filter((v) => typeof v === "string" && !!v);
}
