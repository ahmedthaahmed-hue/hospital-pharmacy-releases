// WHO defined daily doses (DDD) of the antibiotics and antifungals commonly used in Egypt, by ingredient and route.
// Source: WHO Collaborating Centre for Drug Statistics Methodology, ATC/DDD Index, https://atcddd.fhi.no/atc_ddd_index/,
// each row read there on 22 December 2026 (co-trimoxazole: the Centre's list "DDDs for combined products",
// https://atcddd.fhi.no/ddd/list_of_ddds_combined_products/). Grams of the active ingredient, or million units (MU).
// A combination with a beta-lactamase inhibitor is counted by its main ingredient, as the index says.
// Combinations the index gives no DDD for (cefixime + clavulanic acid, cefepime + tazobactam, ciprofloxacin +
// metronidazole, …) are left out on purpose: the report lists them as not counted.
// The Centre changes a few values each year: check this file against the index when a new one is published.
export const DDD_SOURCE = { name: "WHO ATC/DDD Index", url: "https://atcddd.fhi.no/atc_ddd_index/", read: "2026-12-22" };
const INHIBITORS = ["clavulanic acid", "sulbactam", "tazobactam", "avibactam"];
const SRC = [
    ["J01AA02", "doxycycline", "doxycycline", 0.1, 0.1],
    ["J01AA07", "tetracycline", "tetracycline", 1, 1],
    ["J01AA08", "minocycline", "minocycline", 0.2, 0.2],
    ["J01AA12", "tigecycline", "tigecycline", null, 0.1],
    ["J01BA01", "chloramphenicol", "chloramphenicol", 3, 3],
    ["J01CA01", "ampicillin", "ampicillin", 2, 6],
    ["J01CA04", "amoxicillin", "amoxicillin", 1.5, 3],
    ["J01CA12", "piperacillin", "piperacillin", null, 14],
    ["J01CE01", "benzylpenicillin", "benzylpenicillin", null, 3.6],
    ["J01CE02", "phenoxymethylpenicillin", "phenoxymethylpenicillin", 2, null],
    ["J01CE08", "benzathine benzylpenicillin", "benzathine benzylpenicillin", null, 3.6],
    ["J01CE09", "procaine benzylpenicillin", "procaine benzylpenicillin", null, 0.6],
    ["J01CF01", "dicloxacillin", "dicloxacillin", 2, 2],
    ["J01CF02", "cloxacillin", "cloxacillin", 2, 2],
    ["J01CF04", "oxacillin", "oxacillin", 2, 2],
    ["J01CF05", "flucloxacillin", "flucloxacillin", 2, 2],
    ["J01CR01", "ampicillin and beta-lactamase inhibitor", "ampicillin", null, 6, { partners: INHIBITORS }],
    ["J01CR02", "amoxicillin and beta-lactamase inhibitor", "amoxicillin", 1.5, 3, { partners: INHIBITORS }],
    ["J01CR04", "sultamicillin", "sultamicillin", 1.5, null],
    ["J01CR05", "piperacillin and beta-lactamase inhibitor", "piperacillin", null, 14, { partners: INHIBITORS }],
    ["J01DB01", "cefalexin", "cefalexin", 2, null],
    ["J01DB04", "cefazolin", "cefazolin", null, 3],
    ["J01DB05", "cefadroxil", "cefadroxil", 2, null],
    ["J01DB09", "cefradine", "cefradine", 2, 2],
    ["J01DC01", "cefoxitin", "cefoxitin", null, 6],
    ["J01DC02", "cefuroxime", "cefuroxime", 0.5, 3],
    ["J01DC04", "cefaclor", "cefaclor", 1, null],
    ["J01DC10", "cefprozil", "cefprozil", 1, null],
    ["J01DD01", "cefotaxime", "cefotaxime", null, 4],
    ["J01DD02", "ceftazidime", "ceftazidime", null, 4],
    ["J01DD04", "ceftriaxone", "ceftriaxone", null, 2],
    ["J01DD08", "cefixime", "cefixime", 0.4, null],
    ["J01DD12", "cefoperazone", "cefoperazone", null, 4],
    ["J01DD13", "cefpodoxime", "cefpodoxime", 0.4, null],
    ["J01DD14", "ceftibuten", "ceftibuten", 0.4, null],
    ["J01DD15", "cefdinir", "cefdinir", 0.6, null],
    ["J01DD16", "cefditoren", "cefditoren", 0.4, null],
    ["J01DD52", "ceftazidime and beta-lactamase inhibitor", "ceftazidime", null, 6, { partners: INHIBITORS }],
    ["J01DD62", "cefoperazone and beta-lactamase inhibitor", "cefoperazone", null, 4, { partners: INHIBITORS }],
    ["J01DD63", "ceftriaxone and beta-lactamase inhibitor", "ceftriaxone", null, 2, { partners: INHIBITORS }],
    ["J01DE01", "cefepime", "cefepime", null, 4],
    ["J01DF01", "aztreonam", "aztreonam", null, 4],
    ["J01DH02", "meropenem", "meropenem", null, 3],
    ["J01DH03", "ertapenem", "ertapenem", null, 1],
    ["J01DH04", "doripenem", "doripenem", null, 1.5],
    ["J01DH51", "imipenem and cilastatin", "imipenem", null, 2, { partners: ["cilastatin"] }],
    ["J01DI02", "ceftaroline fosamil", "ceftaroline", null, 1.2],
    ["J01DI54", "ceftolozane and beta-lactamase inhibitor", "ceftolozane", null, 3, { partners: INHIBITORS }],
    ["J01EA01", "trimethoprim", "trimethoprim", 0.4, 0.4],
    // one unit dose is a tablet of 400 mg sulfamethoxazole + 80 mg trimethoprim; the DDD is four (1.92 g of both together)
    ["J01EE01", "sulfamethoxazole and trimethoprim", "sulfamethoxazole", 1.92, 1.92, { partners: ["trimethoprim"], whole: true }],
    ["J01FA01", "erythromycin", "erythromycin", 1, 1],
    ["J01FA02", "spiramycin", "spiramycin", 3, null],
    ["J01FA06", "roxithromycin", "roxithromycin", 0.3, null],
    ["J01FA09", "clarithromycin", "clarithromycin", 0.5, 1],
    ["J01FA10", "azithromycin", "azithromycin", 0.3, 0.5],
    ["J01FF01", "clindamycin", "clindamycin", 1.2, 1.8],
    ["J01FF02", "lincomycin", "lincomycin", 1.8, 1.8],
    ["J01GB01", "tobramycin", "tobramycin", null, 0.24],
    ["J01GB03", "gentamicin", "gentamicin", null, 0.24],
    ["J01GB04", "kanamycin", "kanamycin", null, 1],
    ["J01GB06", "amikacin", "amikacin", null, 1],
    ["J01GB07", "netilmicin", "netilmicin", null, 0.35],
    ["J01MA01", "ofloxacin", "ofloxacin", 0.4, 0.4],
    ["J01MA02", "ciprofloxacin", "ciprofloxacin", 1, 0.8],
    ["J01MA06", "norfloxacin", "norfloxacin", 0.8, null],
    ["J01MA12", "levofloxacin", "levofloxacin", 0.5, 0.5],
    ["J01MA14", "moxifloxacin", "moxifloxacin", 0.4, 0.4],
    ["J01MA15", "gemifloxacin", "gemifloxacin", 0.32, null],
    ["A07AA09", "vancomycin", "vancomycin", 2, 2, { atcP: "J01XA01" }],
    ["J01XA02", "teicoplanin", "teicoplanin", null, 0.4],
    ["A07AA10", "colistin", "colistin", 9, 9, { atcP: "J01XB01", unit: "MU" }],
    ["J01XB02", "polymyxin B", "polymyxin b", null, 0.15],
    ["J01XC01", "fusidic acid", "fusidic acid", 1.5, 1.5],
    ["P01AB01", "metronidazole", "metronidazole", 2, 1.5, { atcP: "J01XD01" }],
    ["P01AB02", "tinidazole", "tinidazole", 2, 1.5, { atcP: "J01XD02" }],
    ["P01AB03", "ornidazole", "ornidazole", 1.5, 1, { atcP: "J01XD03" }],
    ["P01AB07", "secnidazole", "secnidazole", 2, null],
    ["J01XE01", "nitrofurantoin", "nitrofurantoin", 0.2, null],
    ["J01XX01", "fosfomycin", "fosfomycin", 3, 8],
    ["J01XX08", "linezolid", "linezolid", 1.2, 1.2],
    ["J01XX09", "daptomycin", "daptomycin", null, 0.28],
    ["J01XX11", "tedizolid", "tedizolid", 0.2, 0.2],
    ["A07AA01", "neomycin", "neomycin", 5, null],
    ["A07AA02", "nystatin", "nystatin", 1.5, null, { unit: "MU" }],
    ["A07AA11", "rifaximin", "rifaximin", 0.6, null],
    ["J02AB02", "ketoconazole", "ketoconazole", 0.2, null],
    ["J02AC01", "fluconazole", "fluconazole", 0.2, 0.2],
    ["J02AC02", "itraconazole", "itraconazole", 0.2, 0.2],
    ["J02AC03", "voriconazole", "voriconazole", 0.4, 0.4],
    ["J02AC04", "posaconazole", "posaconazole", 0.3, 0.3],
    ["J02AC05", "isavuconazole", "isavuconazole", 0.2, 0.2],
    ["J02AX04", "caspofungin", "caspofungin", null, 0.05],
    ["J02AX05", "micafungin", "micafungin", null, 0.1],
    ["J02AX06", "anidulafungin", "anidulafungin", null, 0.1],
    ["D01BA01", "griseofulvin", "griseofulvin", 0.5, null],
    ["D01BA02", "terbinafine", "terbinafine", 0.25, null],
];
// Amphotericin B has one DDD for the plain form (35 mg) and another for the lipid ones (210 mg), and an item's
// ingredient does not say which it is: the pharmacist chooses the row for each item.
const CHOSEN = [
    { id: "J02AA01:P", atc: "J02AA01", route: "P", name: "amphotericin B (plain, deoxycholate)", inn: "", ddd: 0.035, unit: "g" },
    { id: "J02AA01-L:P", atc: "J02AA01", route: "P", name: "amphotericin B (lipid forms)", inn: "", ddd: 0.21, unit: "g" },
];
export const DDD_ROWS = [...SRC.flatMap(([atc, name, inn, o, p, m]) => {
        const row = (route, ddd) => {
            const a = route === "P" && m?.atcP ? m.atcP : atc;
            return { id: `${a}:${route}`, atc: a, route, name, inn, ddd, unit: m?.unit ?? "g", ...(m?.partners ? { partners: m.partners } : {}), ...(m?.whole ? { whole: true } : {}) };
        };
        return [...(o != null ? [row("O", o)] : []), ...(p != null ? [row("P", p)] : [])];
    }), ...CHOSEN];
export const dddRow = (id) => (id ? DDD_ROWS.find((r) => r.id === id) ?? null : null);
export const sectionOf = (atc) => (atc.startsWith("J01") ? "antibacterials" : /^(J02|D01B)/.test(atc) ? "antifungals" : "other");
/**
 * The main ingredient in packs named by the total of both ingredients (grams of the total → grams of the main one), as
 * the makers' labels give them: Augmentin 625 mg is 500 + 125, 1 g is 875 + 125; Tazocin 4.5 g is 4 + 0.5; Unasyn 1.5 g is
 * 1 + 0.5. Any other total is not guessed.
 */
export const TOTALS = {
    "J01CR02:O": { "0.375": 0.25, "0.625": 0.5, "1": 0.875 },
    "J01CR02:P": { "0.6": 0.5, "1.2": 1, "2.2": 2 },
    "J01CR05:P": { "2.25": 2, "3.375": 3, "4.5": 4 },
    "J01CR01:P": { "0.375": 0.25, "0.75": 0.5, "1.5": 1, "3": 2 },
    "J01DD62:P": { "1.5": 1 },
    "J01DD52:P": { "2.5": 2 },
    "J01DI54:P": { "1.5": 1 },
};
/** Ingredients the shipped vocabulary does not have, with their usual Arabic spellings, so that items holding them are recognised. */
export const EXTRA_INGREDIENTS = [
    { inn: "tetracycline", names: ["تتراسيكلين", "تتراسايكلين"] }, { inn: "minocycline", names: ["مينوسيكلين", "مينوسايكلين"] },
    { inn: "chloramphenicol", names: ["كلورامفينيكول"] }, { inn: "procaine benzylpenicillin", names: ["بروكايين بنسلين", "procaine penicillin"] },
    { inn: "dicloxacillin", names: ["ديكلوكساسيللين", "ديكلوكساسيلين"] }, { inn: "cloxacillin", names: ["كلوكساسيللين", "كلوكساسيلين"] },
    { inn: "oxacillin", names: ["أوكساسيللين", "أوكساسيلين"] }, { inn: "sultamicillin", names: ["سلتاميسيللين", "سلتاميسيلين"] },
    { inn: "avibactam", names: ["أفيباكتام"] }, { inn: "cefradine", names: ["cephradine", "سيفرادين"] }, { inn: "cefprozil", names: ["سيفبروزيل"] },
    { inn: "ceftibuten", names: ["سيفتيبوتين"] }, { inn: "cefdinir", names: ["سيفدينير"] }, { inn: "cefditoren", names: ["سيفديتورين"] },
    { inn: "aztreonam", names: ["أزتريونام"] }, { inn: "doripenem", names: ["دوريبينيم"] }, { inn: "ceftaroline", names: ["ceftaroline fosamil", "سيفتارولين"] },
    { inn: "ceftolozane", names: ["سيفتولوزان"] }, { inn: "spiramycin", names: ["سبيراميسين"] }, { inn: "roxithromycin", names: ["روكسيثرومايسين", "روكسيثروميسين"] },
    { inn: "lincomycin", names: ["لينكومايسين", "لينكوميسين"] }, { inn: "kanamycin", names: ["كاناميسين"] }, { inn: "netilmicin", names: ["نيتيلميسين"] },
    { inn: "norfloxacin", names: ["نورفلوكساسين"] }, { inn: "gemifloxacin", names: ["جيميفلوكساسين"] }, { inn: "fusidic acid", names: ["حمض الفيوسيديك", "فيوسيديك أسيد"] },
    { inn: "tinidazole", names: ["تينيدازول"] }, { inn: "ornidazole", names: ["أورنيدازول"] }, { inn: "secnidazole", names: ["سيكنيدازول"] },
    { inn: "nitrofurantoin", names: ["نيتروفورانتوين"] }, { inn: "fosfomycin", names: ["فوسفوميسين", "فوسفومايسين"] }, { inn: "tedizolid", names: ["تيديزوليد"] },
    { inn: "nystatin", names: ["نيستاتين"] }, { inn: "rifaximin", names: ["ريفاكسيمين"] }, { inn: "amphotericin b", names: ["أمفوتيريسين ب", "أمفوتريسين ب", "amphotericin"] },
    { inn: "isavuconazole", names: ["ايسافوكونازول", "isavuconazonium"] }, { inn: "caspofungin", names: ["كاسبوفانجين", "كاسبوفنجين"] },
    { inn: "micafungin", names: ["ميكافانجين", "ميكافنجين"] }, { inn: "anidulafungin", names: ["أنيدولافانجين", "أنيدولافنجين"] },
    { inn: "griseofulvin", names: ["جريسوفولفين", "جريزوفولفين"] }, { inn: "terbinafine", names: ["تيربينافين"] },
];
