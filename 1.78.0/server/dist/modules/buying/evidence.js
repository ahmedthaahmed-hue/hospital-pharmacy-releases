// What the requests to change the formulary show for GAHAR (Records → GAHAR evidence): MMS.03 asks that medicines are added
// and taken off by a set process, with the reason. Requests to buy outside the formulary are not claimed for a standard.
import { addEvidence } from "../gahar/evidence.js";
import { requestFigures } from "./requests.js";
addEvidence({ key: "formulary_requests", title: "Requests to change the formulary", feature: "item_requests", shows: { "MMS.03": [5] }, link: "/records?tab=requests",
    build: (c) => {
        const rows = requestFigures({ all: c.loc == null, loc: c.loc }, c.from, c.to).rows.filter((r) => r.kind !== "buy");
        const waiting = rows.filter((r) => r.status === "waiting").length, kind = { add: "Add", remove: "Take off" }, st = { waiting: "Waiting", approved: "Approved", refused: "Refused" };
        return { figures: [{ label: "Requests to add a medicine", value: rows.filter((r) => r.kind === "add").length }, { label: "Requests to take one off", value: rows.filter((r) => r.kind === "remove").length },
                { label: "Approved", value: rows.filter((r) => r.status === "approved").length }, { label: "Refused", value: rows.filter((r) => r.status === "refused").length }],
            todo: waiting ? [`Requests to change the formulary with no decision yet: ${waiting}`] : [],
            ...(rows.length ? { table: { title: "Requests to change the formulary", columns: [{ title: "Medicine", data: true }, { title: "Asked" }, { title: "Reason", data: true }, { title: "Decision" }],
                    rows: rows.slice(0, 60).map((r) => [r.medicine, kind[r.kind], r.reason, st[r.status]]), ...(rows.length > 60 ? { more: rows.length - 60 } : {}) } } : {}) };
    } });
