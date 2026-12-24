// The sums of supplier invoices and accounts: pure, and the only place they are worked out (the screens ask the server
// for the totals while an invoice is typed). Every amount is rounded to the piastre by core/finance.ts r2.
import { r2 } from "../../core/finance.js";
/**
 * An invoice's sums, as they are written on the paper:
 *   each line   quantity x price less the line's discount %, rounded (the paper prints each line rounded, and its
 *               subtotal is the sum of what it prints)
 *   discount    an amount off the whole invoice, shared over the lines in proportion for their tax and unit cost
 *   tax         each line's own % of what is left of it, added up exactly and rounded once
 *   total       the total written on the paper when it was typed (what will be asked for), else the sum worked out here;
 *               `difference`: the paper less the sum
 *   unitCost    what one unit cost: the line after both discounts, with its tax, over the units charged and the free ones
 */
export function invoiceTotals(lines, discount, stated) {
    const totals = lines.map((l) => r2(l.qty * l.unitPrice * (1 - l.discountPct / 100)));
    const subtotal = r2(totals.reduce((s, x) => s + x, 0));
    const keep = subtotal > 0 ? 1 - discount / subtotal : 1;
    const exact = totals.map((t, i) => ({ net: t * keep, tax: (t * keep * lines[i].taxPct) / 100 }));
    const tax = r2(exact.reduce((s, x) => s + x.tax, 0));
    const computed = r2(subtotal - discount + tax);
    return {
        lines: totals.map((total, i) => {
            const units = lines[i].qty + lines[i].bonusQty;
            return { total, unitCost: units > 0 ? Math.round(((exact[i].net + exact[i].tax) / units) * 10000) / 10000 : null };
        }),
        subtotal, discount: r2(discount), tax, computed, total: stated ?? computed, difference: stated == null ? 0 : r2(stated - computed),
    };
}
const oldest = (a, b) => (a.dated < b.dated ? -1 : a.dated > b.dated ? 1 : a.id - b.id);
/**
 * Shares what was paid (and the credit notes) over the invoices: an amount for one invoice goes to it first; what is left
 * of it, and the amounts for none, go to the oldest invoice still owed. In whole piastres, so nothing is lost in sums.
 */
export function settle(invoices, paid) {
    const p = (n) => Math.round(r2(n) * 100);
    const list = [...invoices].sort(oldest);
    const left = new Map(list.map((i) => [i.id, p(i.total)]));
    let free = 0;
    for (const x of paid) {
        let a = p(x.amount);
        const l = x.invoiceId != null ? left.get(x.invoiceId) : undefined;
        if (l !== undefined) {
            const take = Math.min(l, a);
            left.set(x.invoiceId, l - take);
            a -= take;
        }
        free += a;
    }
    for (const i of list) {
        const l = left.get(i.id), take = Math.min(l, free);
        left.set(i.id, l - take);
        free -= take;
    }
    return {
        left: new Map([...left].map(([id, v]) => [id, v / 100])),
        paid: new Map(list.map((i) => [i.id, (p(i.total) - left.get(i.id)) / 100])),
        ahead: free / 100,
    };
}
const DAY = 86_400_000;
const days = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY);
export const AGES = [30, 60, 90];
/** What is owed on a supplier's invoices today: how much, since when, what is past its date, and by age. */
export function owedNow(invoices, s, today) {
    const open = invoices.filter((i) => s.left.get(i.id) > 0).sort(oldest);
    const sum = (f) => r2(open.filter(f).reduce((n, i) => n + s.left.get(i.id), 0));
    const age = (i) => Math.max(0, days(i.dated, today));
    const owed = sum(() => true);
    return {
        owed, ahead: s.ahead, balance: r2(owed - s.ahead), openInvoices: open.length,
        since: open[0]?.dated ?? null, days: open.length ? age(open[0]) : null,
        overdue: sum((i) => i.dueOn != null && i.dueOn < today),
        ages: [sum((i) => age(i) <= AGES[0]), sum((i) => age(i) > AGES[0] && age(i) <= AGES[1]), sum((i) => age(i) > AGES[1] && age(i) <= AGES[2]), sum((i) => age(i) > AGES[2])],
    };
}
