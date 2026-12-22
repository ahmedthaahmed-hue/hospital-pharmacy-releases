// Feature switches (release 1.11): every feature added since release 1.4 can be turned off, hospital-wide, in
// Admin → Features. A feature that is off is hidden in the screens (its screen, tab or button), its API routes answer
// 403 feature_off, and it stops acting (a check that no longer runs, a scan that is no longer asked for).
//
// This file is the list (pure data: settings.ts makes a setting of each, feature-gate.ts reads them). Most features
// have their own setting, feature.<key>; a few use the switch they already had (auth.badge_login, sync.trim_copies).
// The plan's numbers (docs/STATUS.md history) are kept so a feature can be found in the plan.
export const FEATURES = [
    // ---- 1.4 patient safety
    { key: "measurements", n: 1, release: "1.4", name: "Patient sex, weight and height", default: true,
        description: "Fields on the patient and in the patient header; the dose limits and the calculators use them. Off: the fields are hidden (what was entered is kept)." },
    { key: "allergies", n: 2, release: "1.4", name: "Structured allergies", default: true,
        description: "A patient's allergies, checked against new orders. Off: the allergy list is hidden and not checked.",
        routes: [{ prefix: "/api/patients/:id/allergies" }] },
    { key: "high_alert", n: 3, release: "1.4", name: "High-alert and look-alike medicines", default: true,
        description: "Marked medicines, their warnings, and the optional second pharmacist. Off: no marks or second pharmacist.",
        routes: [{ prefix: "/api/safety/items", also: ["dose_limits", "renal_doses"] }] },
    { key: "duplicates", n: 4, release: "1.4", name: "Duplicate therapy check", default: true,
        description: "Warns before a second running order for the same medicine or class. Off: not checked." },
    { key: "dose_limits", n: 5, release: "1.4", name: "Dose limits", default: true,
        description: "Warns when a dose is above the item's limits (by weight for children). Off: not checked." },
    { key: "interactions", n: 6, release: "1.4", name: "Drug interactions", default: true,
        description: "The pharmacists' interaction rules, checked between running orders. Off: the rules are hidden and not checked.",
        routes: [{ prefix: "/api/safety/rules" }, { prefix: "/api/safety/vocabulary", also: ["allergies"] }] },
    { key: "alert_log", n: 7, release: "1.4", name: "Safety alert log", default: true,
        description: "Every warning shown, and who went ahead and why. Off: the log is hidden.",
        routes: [{ prefix: "/api/safety/alerts", methods: ["GET"] }] },
    // ---- 1.5 barcodes and traceability
    { key: "scan_receive", n: 8, release: "1.5", name: "Scan to receive stock", default: true,
        description: "Scanning packs on Stock → Receive and linking barcodes to items. Off: no scanning there, barcodes not linked.",
        routes: [{ prefix: "/api/barcodes", methods: ["POST", "DELETE"] }] },
    { key: "scan_check", n: 9, release: "1.5", name: "Scan to check before dispensing", default: true,
        description: "Scanning the pack against the order before ward dispensing (Settings → Patient safety). Off: never asked for." },
    { key: "label_barcodes", n: 10, release: "1.5", name: "Barcodes on labels", default: true,
        description: "The patient-ID barcode box on labels (Admin → Labels). Off: labels print without it." },
    { key: "recalls", n: 11, release: "1.5", name: "Batch recall and quarantine", default: true,
        description: "Holding batches back and tracing where a recalled batch went. Off: the screen is hidden and no new hold can be made; holds already made still keep their batches from being dispensed.",
        routes: [{ prefix: "/api/stock/holds" }] },
    { key: "picking_list", n: 12, release: "1.5", name: "Picking list for the daily run", default: true,
        description: "The list of packs to pick, by shelf, before a daily run. Off: hidden." },
    // ---- 1.6 stock between pharmacies
    { key: "transfers", n: 14, release: "1.6", name: "Requests and transfers", default: true,
        description: "Asking another pharmacy or the main store for stock, issuing and receiving it. Off: hidden.",
        // a new request is also how the levels' "Request" asks; transfers already on their way can always be received
        routes: [{ prefix: "/api/transfers", methods: ["POST"], exact: true, also: ["stock_levels"] }, { prefix: "/api/transfers", methods: ["GET", "POST"] },
            { prefix: "/api/transfers/send", also: ["redistribution"] },
            { prefix: "/api/transfers/:id/receive", open: true }] },
    { key: "stock_levels", n: 15, release: "1.6", name: "Minimum and maximum levels", default: true,
        description: "Levels per item and pharmacy, and the requests they suggest. Off: hidden.",
        routes: [{ prefix: "/api/transfers/levels" }, { prefix: "/api/transfers/suggestions" }] },
    { key: "purchasing", n: 16, release: "1.6", name: "Suppliers and purchase orders", default: true,
        description: "Suppliers, purchase orders received on Stock → Receive, and returns to suppliers. Off: hidden.",
        routes: [{ prefix: "/api/purchasing/suppliers" }, { prefix: "/api/purchasing/orders" }, { prefix: "/api/purchasing/returns" }] },
    { key: "prices", n: 17, release: "1.6", name: "Prices and stock value", default: true,
        description: "Purchase prices on receipts, stock value and waste in EGP. Off: no price fields or values.",
        routes: [{ prefix: "/api/purchasing/value" }] },
    { key: "redistribution", n: 18, release: "1.6", name: "Move near-expiry stock", default: true,
        description: "Suggestions to send stock about to expire where it will be used. Off: hidden.",
        routes: [{ prefix: "/api/transfers/redistribution" }] },
    { key: "excel", n: 19, release: "1.6", name: "Excel import and export", default: true,
        description: "Excel buttons for the catalogue, stock, counts and receipts. Off: hidden." },
    // ---- 1.7 records
    { key: "controlled", n: 20, release: "1.7", name: "Controlled medicines register", default: true,
        description: "The register of narcotic and psychotropic medicines and their witnessed counts. Off: hidden (they are still never given from TEMP stock).",
        routes: [{ prefix: "/api/records/controlled" }] },
    { key: "fridges", n: 21, release: "1.7", name: "Fridge temperature log", default: true,
        description: "Readings with minimum and maximum, actions when out of range. Off: hidden.",
        routes: [{ prefix: "/api/records/fridges" }] },
    { key: "carts", n: 22, release: "1.7", name: "Emergency carts and ward stock", default: true,
        description: "Carts' contents, checks and restocking. Off: hidden.",
        routes: [{ prefix: "/api/records/carts" }] },
    { key: "interventions", n: 23, release: "1.7", name: "Pharmacist interventions", default: true,
        description: "Recording problems found and the prescriber's answer. Off: hidden.",
        routes: [{ prefix: "/api/records/interventions" }] },
    { key: "accreditation", n: 24, release: "1.7", name: "Accreditation report pack", default: true,
        description: "A period's records in one printout. Off: hidden.",
        routes: [{ prefix: "/api/records/accreditation" }] },
    // ---- 1.8 platform
    { key: "screen_lock", n: 26, release: "1.8", name: "Screen lock", default: true,
        description: "Locking the screen when idle (Settings → Security) or by hand, unlocking with the password or a PIN. Off: screens never lock.",
        routes: [{ prefix: "/api/auth/lock" }] },
    { key: "badge_login", n: 26, release: "1.8", name: "Badge and PIN sign-in", default: true, setting: "auth.badge_login",
        description: "Signing in, and unlocking, by scanning a badge and typing a PIN. Off: not offered.",
        routes: [{ prefix: "/api/auth/badge" }, { prefix: "/api/admin/users/:id/badge" }] },
    { key: "two_step", n: 27, release: "1.8", name: "Two-step sign-in", default: true,
        description: "A code from an authenticator app as well as the password. Off: not offered and not required for administrators; users who already have it keep it (and can turn it off).",
        routes: [{ prefix: "/api/auth/totp/setup" }, { prefix: "/api/auth/totp/enable" }] },
    { key: "trim_copies", n: 28, release: "1.8", name: "Pharmacy PC copies hold their own patients only", default: true, setting: "sync.trim_copies",
        description: "A pharmacy PC's copy of the database leaves out other pharmacies' patients. Off: every PC holds every patient." },
    { key: "backup_checks", n: 29, release: "1.8", name: "Checked backups", default: true,
        description: "Every backup opened again and checked, copied to a second place, and restore tests. Off: backups are made but not checked or copied.",
        routes: [{ prefix: "/api/admin/backups/:name/test" }] },
    { key: "whats_new", n: 31, release: "1.8", name: "What's new", default: true,
        description: "A short note to each user after an update. Off: not shown." },
    { key: "health", n: 32, release: "1.8", name: "System health page", default: true,
        description: "One page on backups, PCs, sync, the licence, the clock and HTTPS. Off: hidden.",
        routes: [{ prefix: "/api/admin/health" }] },
    // ---- 1.9 clinical
    { key: "order_verification", n: 34, release: "1.9", name: "Second pharmacist's check of orders", default: true,
        description: "New and changed orders wait for another pharmacist (Settings → Patient safety). Off: no check and no queue.",
        routes: [{ prefix: "/api/clinical/verify" }] },
    { key: "leaflet", n: 35, release: "1.9", name: "Discharge leaflet in Arabic", default: true,
        description: "The A4 leaflet for a patient going home. Off: hidden." },
    { key: "calculators", n: 36, release: "1.9", name: "Dose calculators", default: true,
        description: "Dose by weight or body surface area, ideal weight, creatinine clearance. Off: hidden." },
    { key: "diversion", n: 37, release: "1.9", name: "Diversion watch", default: true,
        description: "Unusual use of controlled medicines by user. Off: hidden.",
        routes: [{ prefix: "/api/clinical/diversion" }] },
    { key: "forecasting", n: 38, release: "1.9", name: "Levels from use", default: true,
        description: "Minimum and maximum levels suggested from the last weeks' use. Off: hidden.",
        routes: [{ prefix: "/api/clinical/levels" }] },
    { key: "ven", n: 39, release: "1.9", name: "VEN classes and ABC × VEN", default: true,
        description: "Vital / essential / non-essential classes of items and the ABC × VEN matrix. Off: hidden.",
        routes: [{ prefix: "/api/clinical/ven" }, { prefix: "/api/clinical/abc-ven" }] },
    { key: "stays", n: 40, release: "1.9", name: "History across stays", default: true,
        description: "A patient's earlier stays and what they were given. Off: hidden.",
        routes: [{ prefix: "/api/clinical/patients/:id/stays" }] },
    // ---- 1.10
    { key: "arabic", n: 42, release: "1.10", name: "Arabic interface", default: true,
        description: "The screens in Arabic, right to left, for users who choose it. Off: everyone sees English.",
        routes: [{ prefix: "/api/auth/ui-lang", methods: ["POST"] }] },
    // ---- 1.13 (later items: off until a hospital turns them on)
    { key: "camera_scan", n: 13, release: "1.13", name: "Camera as a scanner", default: false,
        description: "A phone's or webcam's camera reads barcodes where there is no scanner (the top bar and every scan box). Needs the main server's https:// address, or the PC itself. Off: no camera button." },
    { key: "fleet", n: 45, release: "1.13", name: "Report to the system's owner", default: false,
        description: "Every 30 minutes the main server sends the owner its version, licence and system health (never patient data), to the address the owner publishes. Off: nothing is sent." },
    // ---- 1.14
    { key: "his_link", n: 41, release: "1.14", name: "Hospital system link", default: false,
        description: "Admissions, discharges and doctors' orders from the hospital's own system (files in a shared folder: CSV, HL7 v2 or FHIR); orders wait for a pharmacist to accept them; dispensing goes back for billing. Off: nothing is read or written." },
    // ---- 1.15 (online: the main server sends questions or photos to the Claude API)
    { key: "ai_assistant", n: 43, release: "1.15", name: "Online assistant", default: false,
        description: "Ask about the pharmacy's work in Arabic or English; answered from totals only (no patient's name or ID leaves the hospital). Needs an API key and the internet. Off: hidden." },
    { key: "rx_photo", n: 44, release: "1.15", name: "Reading prescription photos", default: false,
        description: "Photograph a walk-in prescription and its lines are filled in for the pharmacist to confirm. The photo is sent to the assistant online (asked each time). Off: hidden." },
    // ---- 1.20 (on: nothing changes on a PC until someone chooses its printers; keyboard shortcuts only add keys)
    { key: "direct_print", n: 47, release: "1.20", name: "Printing without the print window", default: true,
        description: "Each PC prints labels and documents straight to the printers chosen for them on its Printers screen, with no print window; a PC with none chosen prints as before. Off: every print opens the print window.",
        routes: [{ prefix: "/api/print" }] },
    { key: "shortcuts", n: 48, release: "1.20", name: "Keyboard shortcuts", default: true,
        description: "Keys for printing and the daily work (Ctrl+P prints the screen's main thing, Alt+1…9 opens the screens, F-keys on the work screens; F1 lists them). Off: only the browser's own keys." },
    // ---- 1.24 (on: only decoration, in its season; each user can turn it off for themselves)
    { key: "seasons", n: 49, release: "1.24", name: "Seasonal themes", default: true,
        description: "Ramadan (with Iftar in its evenings and the time left to it), Eid al-Fitr, Eid al-Adha and the New Year decorate every screen in their season, with a greeting. Off: no seasonal decoration." },
    // ---- 1.25
    { key: "explanations", n: 50, release: "1.25", name: "Explanations beside figures", default: true,
        description: "On Analytics and Reports each figure and table has a note beside it: what it shows, how it is worked out, what to look for, and what this period's numbers say. Each user can hide them (the lightbulb button). Off: no notes." },
    // ---- 1.12
    { key: "designs", n: 46, release: "1.12", name: "Artistic designs", default: true,
        description: "Aurora, Apothecary, Neon lab, Mosaic and Blueprint, with their animated scenes and shapes, beside Command center (Appearance). Off: everyone sees Command center." },
    // ---- 1.47
    { key: "phone_app", n: 51, release: "1.47", name: "Phone app", default: false,
        description: "Analytics and messages on staff's own phones, over mobile data through the owner's relay, sealed end to end. A phone is linked from a PC and works only while its user is signed in on a PC; only roles with \"Use the phone app\". Off: phones cannot link or connect (a phone already linked can still be removed)." },
    // ---- the pharmacist's day (on, like the 1.20 and 1.24 switches: Today only gathers on one page what the other screens
    // already show, and the unknown patient adds a button that does nothing until it is pressed)
    { key: "today", n: 52, release: "1.67", name: "Today: the pharmacist's worklist", default: true,
        description: "One page for the current medical day: late and missed doses, orders waiting for their check, stock that ran out and batches expiring, each row opening the place to act. Off: the page is hidden.",
        routes: [{ prefix: "/api/today" }] },
    { key: "unknown_patients", n: 53, release: "1.67", name: "Unknown emergency patients", default: true,
        description: "Register an unconscious or unidentified patient with only the department (a temporary ID and the name \"مجهول ١\"), order for them at once, and identify them later: everything moves to the real patient, or is merged into their record. Off: no Unknown patient button (patients already registered can still be identified).",
        routes: [{ prefix: "/api/patients/unknown", methods: ["POST"], exact: true }] },
    // ---- 1.67 (its routes, /api/safety/renal, check it themselves once signed in: off by default, the gate that runs
    // before sign-in would answer anonymous callers 403 rather than 401)
    { key: "renal_doses", n: 54, release: "1.67", name: "Kidney dose checks", default: false,
        description: "Kidney rules per item (avoid, a dose limit, or check the dose below a creatinine clearance), the patient's serum creatinine, and their creatinine clearance (Cockcroft–Gault) checked on every order and dispense. Off: the rules and the creatinine are hidden and not checked (what was entered is kept)." },
    // ---- 1.70
    { key: "offsite_backup", n: 55, release: "1.70", name: "Online backup", default: false,
        description: "Once a day the main server uploads a backup (encrypted with the database's key) to online storage such as Backblaze B2, deleting the oldest copies first so the storage never fills, and once a week downloads the newest and opens it. Off: nothing is uploaded (what is online stays there)." },
    // ---- 1.71 (its routes, /api/network/move, check it themselves once signed in, as renal_doses: anonymous callers get 401)
    { key: "server_move", n: 56, release: "1.71", name: "Move the main server", default: false,
        description: "Admin → Network on the main server packs the database, its key, the server's certificate and identity into one move file, locked with a one-time move code, and pauses the main server; a new PC's first-run setup takes the file and the code and starts as the same main server, so the pharmacy PCs find it by themselves and send it the work they did meanwhile. Off: no move can be prepared (one already prepared can still be cancelled; a new PC can still take a move file)." },
    // ---- 1.74 (its routes, /api/admin/data, check them themselves once signed in, as renal_doses)
    { key: "data_import", n: 57, release: "1.74", name: "Import from Excel", default: false,
        description: "Admin → Import & export reads the drug catalogue, departments, user accounts and opening stock from Excel, with a template for each; every row is shown as new, changed or wrong before anything is saved, and the same file read again changes nothing. Off: no import (what was imported stays)." },
    { key: "data_export", n: 58, release: "1.74", name: "Export all the data", default: false,
        description: "Admin → Import & export gives one ZIP file of every table as a CSV file, with a data dictionary, for a hospital that takes its data elsewhere; with the password again, and never the passwords, PINs, keys or other secrets. Off: no export." },
    // ---- 1.74 (what Egyptian hospitals are inspected for, GAHAR and the national stewardship programme; their routes,
    // /api/stewardship and /api/medrec, check the switch themselves once signed in, as renal_doses)
    { key: "stewardship", n: 59, release: "1.74", name: "Antimicrobial stewardship", default: false,
        description: "Antimicrobials and restricted antimicrobials marked in the catalogue; an order for a restricted one waits for approval by someone allowed to approve (the first dose may be given meanwhile, Settings → Patient safety), and the daily run leaves it out until then; reviews on day 3 and day 7; days of therapy per 1000 patient-days. Off: nothing waits for approval and no reviews are asked (the marks and decisions are kept)." },
    { key: "med_rec", n: 60, release: "1.74", name: "Medication reconciliation", default: false,
        description: "The medicines a patient takes at home, recorded at admission with a decision on each (continue as an order, stop, change, hold), compared at discharge with what they go home on (shown on the discharge leaflet), a printable record, and the share of admissions reconciled within 24 hours. Off: hidden (what was recorded is kept)." },
    // ---- 1.74 (their routes check them themselves once signed in, as renal_doses)
    { key: "knowledge_pack", n: 61, release: "1.74", name: "Starter knowledge pack and drug groups", default: false,
        description: "Safety → Starter pack: conservative starter content shipped with the system (allergy groups with cross-sensitivity, interaction pairs by ingredient and by group, therapeutic-duplication groups, adult maximum doses, the ISMP high-alert classes, pregnancy cautions) that acts only once a pharmacist with \"Maintain clinical safety rules\" approves it, all at once, by section or one by one; Safety → Drug groups: each item's ingredient (INN) and group, suggested from its active ingredient and confirmed by a pharmacist. Off: the pack's approved rules and the items' groups stop being checked (what was approved and confirmed is kept)." },
    { key: "pregnancy_checks", n: 62, release: "1.74", name: "Pregnancy and breastfeeding checks", default: false,
        description: "The patient's pregnancy or breastfeeding in their details, a pregnancy caution per item (Safety → Items), and the approved pack's pregnancy cautions: ordering such a medicine for a pregnant or breastfeeding patient stops for a reason (critical) or a confirmation. Off: the status is hidden and not checked (what was entered is kept)." },
    { key: "route_check", n: 63, release: "1.74", name: "Route against form", default: false,
        description: "An oral form (tablets, syrup) ordered by injection, an injection ordered by mouth or by a feeding tube, or any medicine ordered into the spine (intrathecal, epidural) gives a warning to confirm. Off: the route is not checked." },
    { key: "tiered_override", n: 64, release: "1.74", name: "Senior overrides", default: false,
        description: "Going ahead despite a contraindicated interaction or a severe allergy needs the permission \"Override contraindicated interactions and severe allergies\" (or a senior pharmacist who has it signs with their password) and the prescriber's name, kept in the alert log. The safety check also offers \"Record as intervention\", which fills the pharmacist interventions record. Off: anyone who writes orders goes ahead with a reason, as before." },
    // ---- 1.74 (POST /api/support/reports checks it itself once signed in, as renal_doses: anonymous callers get 401)
    // (1.74.1) on unless a hospital turns it off: the owner wants every hospital's staff able to reach him
    { key: "problem_report", n: 65, release: "1.74", name: "Report a problem to the system's owner", default: true,
        description: "About and the user menu offer \"Report a problem\": staff write what happened, and it reaches the system's owner's Control through the owner's relay with the screen, the version and System health in counts (never a patient's record); the owner's answer shows to the one who wrote it. Off: the email link only." },
    // ---- 1.74 (the reports a pharmacy manager takes to the director; the write-off reasons themselves are always asked)
    { key: "management_reports", n: 66, release: "1.74", name: "Waste, stock-outs and the month-end pack", default: false,
        description: "Reports → Waste and write-offs (value and quantity by month and reason), Stock-outs (when each item ran out and came back) and the Month-end pack, one A4 document for the director; the stock-out rate on Analytics. Values in EGP only for roles that see prices. Off: hidden.",
        routes: [{ prefix: "/api/reports/waste" }, { prefix: "/api/reports/stock-outs" }, { prefix: "/api/reports/month-end" }] },
    // ---- 1.74 the ward's everyday work (their routes check the switch themselves once signed in, as renal_doses)
    { key: "prn_orders", n: 67, release: "1.74", name: "As-needed (PRN) orders", default: false,
        description: "An order type of its own for medicines given as needed (for pain, for fever), with the most doses a day, the shortest time between doses and what it is for. The daily run never dispenses it: Ward dispensing gives the ward a small supply on request, checked against the daily maximum and the interval, and its labels print \"عند اللزوم\" with what it is for. Off: no new PRN orders (those already written are still supplied on request)." },
    { key: "beds", n: 68, release: "1.74", name: "Bed and room", default: false,
        description: "The bed or room of the patient's stay: on Ward dispensing, the patient header and the reports, searched in the patient list (\"bed 12\"), filled from the hospital system's admissions, and a field that can be added to labels in Admin → Labels. Off: the field is hidden (what was entered is kept)." },
    { key: "discharge", n: 69, release: "1.74", name: "Discharge", default: false,
        description: "Discharge a patient with the date and time and where they went (home, another hospital, death, against advice): their running orders are stopped, and when they come back their stopped orders are shown for review instead of starting again. Offers the discharge leaflet. Deactivate stays for a patient entered by mistake. Off: only Deactivate, as before." },
    { key: "cd_waste", n: 70, release: "1.74", name: "Controlled medicines: waste and witness", default: false,
        description: "Records the part of a controlled medicine thrown away (half an ampoule) with a second person as witness, so the register balances with the cupboard; the printed register shows each waste. A setting can ask for a witness on every controlled dispense too. Off: no waste is recorded and no witness asked for." },
    // ---- 1.75 quality records (their routes, under /api/quality, check the switch themselves, after the permission)
    { key: "adr_reports", n: 71, release: "1.75", name: "Side-effect reports (yellow card)", default: false,
        description: "Reports of suspected side effects with the fields of the Egyptian Drug Authority's yellow card, started from the patient with their medicines and batch numbers filled in, the Naranjo score, and a printed form to send. The app sends nothing itself. Off: hidden, the reports kept." },
    { key: "med_errors", n: 72, release: "1.75", name: "Medication errors and near misses", default: false,
        description: "A short form for errors, near misses and therapy problems, with or without a name; a senior finds the cause, gives the NCC MERP category and writes what will prevent it; counts by stage, kind and month. Off: hidden, the reports kept." },
    { key: "area_inspections", n: 73, release: "1.75", name: "Monthly storage inspections", default: false,
        description: "The pharmacy, stores and ward stock inspected every month against the hospital's own checklist, with what has to be corrected and by when; due and late ones on Today. Off: hidden, the inspections kept." },
    // ---- 1.75 the lists and records GAHAR and the inspectors ask for (modules/gahar; their routes, /api/gahar, check the
    // switch themselves once signed in, as renal_doses)
    { key: "formulary", n: 74, release: "1.75", name: "Hospital formulary", default: false,
        description: "Records → Formulary: the approved list of medicines by therapeutic group, with strengths, forms, indications and side effects (written by the hospital); additions and deletions with the reason, approved as numbered versions by the committee; the printed booklet, and a shortage notice for the prescribers. Items not on the approved list say so. Off: hidden (what was entered is kept)." },
    { key: "safety_lists", n: 75, release: "1.75", name: "High-alert and look-alike lists", default: false,
        description: "Safety → Lists: the high-alert medicines, with the concentrated electrolytes apart, and the look-alike, sound-alike medicines in groups with their tall-man names, printed as lists, a wall poster and shelf labels; the yearly approval with its date and who gave it, and a reminder when it is over a year old. Off: hidden (the approvals are kept)." },
    { key: "destruction_records", n: 76, release: "1.75", name: "Destruction of expired and damaged medicines", default: false,
        description: "Records → Destruction: collects expired, damaged and recalled medicines (on the shelf, or written off before) into numbered minutes with the committee, the method, the place and the value, controlled medicines apart, printed in Arabic for signing. Completing the minutes takes what is still on the shelf out of stock, once. Off: hidden (the records are kept)." },
    { key: "ddd_report", n: 77, release: "1.75", name: "Antimicrobial consumption (DDD)", default: false,
        description: "Clinical → Consumption (DDD): antibiotics and antifungals given, net of returns, in WHO defined daily doses per 100 bed-days, by medicine, month and department, with days of therapy beside them when Antimicrobial stewardship is on. What could not be read is listed, not guessed. Off: hidden." },
    { key: "gahar_binder", n: 78, release: "1.75", name: "GAHAR evidence", default: false,
        description: "Records → GAHAR evidence: each medication standard of the hospital handbook (MMS.01 to MMS.17) with what the system can show for it now, what needs attention, and what the hospital writes itself, and one button that prints it all as a binder for a period. Off: hidden." },
];
/** Parts of the plan that are always on: the system depends on them (listed on the Features page, not switchable). */
export const ALWAYS_ON = [
    { n: 25, release: "1.8", name: "HTTPS on the hospital network", why: "Pharmacy PCs trust only the main server's certificate; switching it off would cut them off." },
    { n: 30, release: "1.8", name: "Updates that include libraries", why: "Part of how updates are made, not something the screens do." },
];
export const featureSettingKey = (f) => f.setting ?? `feature.${f.key}`;
export const featureByKey = (key) => FEATURES.find((f) => f.key === key);
