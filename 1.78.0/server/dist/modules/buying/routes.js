import invoices from "./invoices.js";
import needs from "./need.js";
import requests from "./requests.js";
import supplierPerformance from "./performance.js";
import "./evidence.js";
export default async function routes(app) {
    await invoices(app);
    await needs(app);
    await requests(app);
    await supplierPerformance(app);
}
