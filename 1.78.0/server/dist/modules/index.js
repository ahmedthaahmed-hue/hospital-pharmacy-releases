import lookups from "./lookups/routes.js";
import patients from "./patients/routes.js";
import orders from "./orders/routes.js";
import items from "./items/routes.js";
import stock from "./stock/routes.js";
import dispense from "./dispense/routes.js";
import runs from "./runs/routes.js";
import reports from "./reports/routes.js";
import walkin from "./walkin/routes.js";
import rxTemplates from "./rx-templates/routes.js";
import orderTemplates from "./order-templates/routes.js";
import operations from "./operations/routes.js";
import chat from "./chat/routes.js";
import admin from "./admin/routes.js";
import analytics from "./analytics/routes.js";
import layouts from "./layouts/routes.js";
import safety from "./safety/routes.js";
import barcodes from "./barcodes/routes.js";
import transfers from "./transfers/routes.js";
import purchasing from "./purchasing/routes.js";
import records from "./records/routes.js";
import clinical from "./clinical/routes.js";
import fleet from "./fleet/routes.js";
import his from "./his/routes.js";
import ai from "./ai/routes.js";
import print from "./print/routes.js";
import phone from "./phone/routes.js";
import today from "./today/routes.js";
import dataIo from "./data-io/routes.js";
import stewardship from "./stewardship/routes.js";
import medrec from "./medrec/routes.js";
import support from "./support/routes.js";
import quality from "./quality/routes.js";
import gahar from "./gahar/routes.js";
import tables from "./tables/routes.js";
import desk from "./desk/routes.js";
import care from "./care/routes.js";
import buying from "./buying/routes.js";
import labs from "./labs/routes.js";
import ivprep from "./ivprep/routes.js";
import mar from "./mar/routes.js";
export const modules = [
    ["lookups", lookups],
    ["patients", patients],
    ["orders", orders],
    ["items", items],
    ["stock", stock],
    ["dispense", dispense],
    ["runs", runs],
    ["reports", reports],
    ["walkin", walkin],
    ["rx-templates", rxTemplates],
    ["order-templates", orderTemplates],
    ["operations", operations],
    ["chat", chat],
    ["admin", admin],
    ["admin/data", dataIo], // (1.74) Import & export: under /api/admin, main server only (data-io/routes.ts)
    ["fleet", fleet],
    ["his", his],
    ["ai", ai],
    ["analytics", analytics],
    ["layouts", layouts],
    ["safety", safety],
    ["barcodes", barcodes],
    ["transfers", transfers],
    ["purchasing", purchasing],
    ["records", records],
    ["clinical", clinical],
    ["print", print],
    ["phone", phone],
    ["today", today],
    ["stewardship", stewardship],
    ["medrec", medrec],
    // (1.74) problem reports from the staff to the system's owner, and the owner's answers
    ["support", support],
    // (1.75) side effects, medication errors and storage inspections
    ["quality", quality],
    // (1.75) the lists and records for GAHAR and the inspectors
    ["gahar", gahar],
    // (1.77) Tables: every table, to look at and correct (main server only; from far away without patients)
    ["admin/tables", tables],
    // (1.78) shift handover, tasks, medicine questions, policies and training
    ["desk", desk],
    // (1.78) the care of the installation itself, for System health and the owner's Control: no patient in any answer
    ["admin/care", care],
    // (1.78) supplier invoices and payments, the yearly need, requests outside the formulary, supplier performance
    ["buying", buying],
    // (1.78) lab results and monitoring, IV preparation, the nurses' medication sheet
    ["labs", labs],
    ["ivprep", ivprep],
    ["mar", mar],
];
