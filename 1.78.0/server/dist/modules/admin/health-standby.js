// System health's lines about the standby server (release 1.76, platform/standby.ts): the copy's age, on the main server
// and on the standby PC, and what became of a take-over.
import { nodeConfig } from "../../platform/node-config.js";
import { replacedBy } from "../../platform/reign.js";
import { copyStatus } from "../../platform/standby-copy.js";
import { leftBehind, standbyStatus, tookOver } from "../../platform/standby.js";
import { draining, firewallProblem } from "../../platform/takeover.js";
const GROUP = "Standby server";
const when = (iso) => iso.replace("T", " ").slice(0, 16);
/** Half an hour without a fresh copy is worth a look (the PC is off for the night, say); a day is a standby in name only. */
const ageLevel = (asOf, stale) => (!stale ? "ok" : asOf && Date.now() - new Date(asOf).getTime() < 24 * 3600_000 ? "warn" : "danger");
const OLD = "Check that the standby PC is on and connected: a take-over now would lose the work done on the main server since this copy";
export function standbyHealth() {
    const out = [], role = nodeConfig().role;
    if (role === "pharmacy") {
        const c = copyStatus();
        if (c)
            out.push({ key: "standby", group: GROUP, label: "Copy of the main server on this PC", level: ageLevel(c.asOf, c.stale),
                value: [c.asOf ? `Copy of ${when(c.asOf)}` : "No copy yet", c.error].filter(Boolean).join(" · "), hint: c.stale ? "It is made again by itself while the main server can be reached" : undefined });
        return out;
    }
    if (role !== "server")
        return out;
    if (replacedBy()) {
        const n = leftBehind(0).count;
        out.push({ key: "standby_replaced", group: GROUP, label: "This PC is no longer the main server", level: "danger", value: n ? `Entries saved only here: ${n}` : "Nothing was saved only here", hint: "Admin → Network says what to do" });
        return out;
    }
    const s = standbyStatus();
    if (s.feature)
        out.push(!s.chosen
            ? { key: "standby", group: GROUP, label: "Standby server", level: "warn", value: "No PC chosen", hint: "Choose one of the pharmacy PCs in Admin → Network → Standby server" }
            : { key: "standby", group: GROUP, label: "Standby server", level: ageLevel(s.asOf, s.stale),
                value: [s.chosen.name, s.asOf ? `Copy of ${when(s.asOf)}` : "No copy yet", s.error].filter(Boolean).join(" · "), hint: s.stale ? OLD : undefined });
    const t = tookOver();
    if (t) {
        if (draining())
            out.push({ key: "standby_drain", group: GROUP, label: "This PC's own work from before it took over", level: "warn", value: "Still being entered" });
        if (firewallProblem())
            out.push({ key: "standby_firewall", group: GROUP, label: "Windows Firewall", level: "danger", value: "Not opened for the other PCs", hint: "Run the main server installer on this PC (it keeps the data), or allow the app's port in Windows Firewall" });
        if (t.oldLeft)
            out.push({ key: "standby_left", group: GROUP, label: "Work saved only on the old main server", level: "warn", value: `Entries to check: ${t.oldLeft}`, hint: "Open the app on the old server PC: Admin → Network there lists them. Enter here what is missing" });
    }
    return out;
}
