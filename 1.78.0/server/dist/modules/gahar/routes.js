import formulary from "./formulary.js";
import lists from "./lists.js";
import book from "./book.js";
import destruction from "./destruction.js";
import ddd from "./ddd.js";
import evidence from "./evidence.js";
import "./sources.js";
import "../quality/evidence.js";
import "../desk/evidence.js";
export default async function routes(app) {
    for (const part of [formulary, lists, book, destruction, ddd, evidence])
        await app.register(part);
}
