// Checks of folder paths an admin types in (Settings → Backups, Hospital system link): no database, so the settings
// registry can use them too.
import { isAbsolute, join, relative, resolve } from "node:path";
import { appRoot, dataDir } from "../platform/paths.js";
/** Folders a backup copy must never go to (the system's own); a drive or share root, or any other folder, is fine. */
const SYSTEM_DIR = /^(?:[A-Za-z]:[\\/]+(?:windows|program files(?: \(x86\))?|programdata|users[\\/]+[^\\/]+[\\/]+appdata)(?:[\\/]|$)|\/(?:$|(?:bin|boot|dev|etc|lib|lib64|proc|sbin|sys|usr|var\/lib)(?:\/|$)))/i;
/** Why this "also copy to" folder cannot be used, or null when it can (also checked when the setting is saved). */
export function copyDirProblem(v) {
    const p = v.trim();
    if (!p)
        return null;
    if (!/^(?:[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+|\/)/.test(p))
        return "Give the full path, e.g. E:\\PharmacyBackups or \\\\PC-NAME\\Backups";
    if (SYSTEM_DIR.test(p))
        return "Not a system folder: choose a backup disk or a shared folder";
    return null;
}
/** `p` is `root` or inside it (Windows paths compare without case). */
function within(p, root) {
    const r = relative(resolve(root), resolve(p));
    return r === "" || (!r.startsWith("..") && !isAbsolute(r));
}
/**
 * (1.73) Whether this is one of the system's own folders: its data folder (the database, its key, node.json), or its
 * install folder and the program folders in it. The hospital system link reads every .json, .csv and .txt file in its
 * inbox and moves it to processed\, and writes patients' dispensing into its export folder: pointed at the data folder it
 * moved node.json away (the server no longer knew what it was) and listed the files it read; pointed at web\dist, the
 * file of patients' names was served to anyone on the network. A folder made for it inside the install folder is fine.
 */
export function ownFolderProblem(v) {
    const p = v.trim();
    if (!p)
        return null;
    const root = appRoot();
    if (within(p, dataDir()) || relative(resolve(root), resolve(p)) === "" || ["server", "web", "desktop", "deploy", "installer"].some((d) => within(p, join(root, d))))
        return "Not one of this system's own folders: make a folder for the hospital system's files";
    return null;
}
/** Why this hospital system folder (inbox or export) cannot be used, or null (checked when the setting is saved). */
export function hisFolderProblem(v) {
    return copyDirProblem(v) ?? ownFolderProblem(v);
}
/** (1.73) Why this "also copy to" folder cannot be used: a system folder, or one of this system's own (a copy in web\dist
 *  was served to anyone on the network; one in the data folder is no second place). */
export function backupCopyDirProblem(v) {
    return copyDirProblem(v) ?? (ownFolderProblem(v) ? "Not one of this system's own folders: choose a backup disk or a shared folder" : null);
}
