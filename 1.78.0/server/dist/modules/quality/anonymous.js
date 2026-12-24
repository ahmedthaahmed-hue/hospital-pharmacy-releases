// (1.75) An anonymous report of a medication error must not lead back to who wrote it, wherever the app keeps things:
//   the report and the audit log    no user, and only the day, not the hour (errors.ts)
//   press_ids (platform/press.ts)   not remembered there (it keeps the account of each press): a form sent twice is
//                                   recognised by its own random number, med_errors.ref
//   a pharmacy PC's queue           no user and only the day (platform/pharmacy-agent.ts), so neither the work it sent
//                                   nor work the main server refused names anyone
//   replaying it (platform/hub.ts)  accepted from a known pharmacy PC without a user, for this one route only
//   the server's request log        this route is not logged
// Everything that must treat it apart asks this file.
export const ANONYMOUS_REPORT = "/api/quality/errors/anonymous";
/** Whether this address (as asked for, or as the route that matched) is the anonymous report. */
export const isAnonymousReport = (url) => !!url && url.split(/[?#]/)[0].replace(/\/+$/, "") === ANONYMOUS_REPORT;
/** The user id a pharmacy PC sends such work with: nobody's. */
export const NOBODY = 0;
/** The only permission that work has on the main server. */
export const ANONYMOUS_PERM = "quality.anonymous";
