import adrRoutes from "./adr.js";
import errorRoutes from "./errors.js";
import inspectionRoutes from "./inspections.js";
import "./pack.js";
export default async function routes(app) {
    await adrRoutes(app);
    await errorRoutes(app);
    await inspectionRoutes(app);
}
