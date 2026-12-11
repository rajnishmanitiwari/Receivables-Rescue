// Session-only arithmetic over the payments the user logged by hand.
// It adds up what they entered. It never re-derives a bill balance, proves a
// payment cleared, or reconciles against a bank, and it never mixes currencies.
import { csvText } from "./chaseCsv";

const UNNAMED = "Customer not named";

// Two-decimal rounding keeps 0.1 + 0.2 from printing as 0.30000000000000004.
const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;

// Only a number or a numeric string can be money. A boolean or a single-item
// array would otherwise coerce to a figure. The value is checked against zero
// as entered, then rounded, so a total equals the sum of the lines shown.
const cleanAmount = (value) => {
  if (typeof value !== "number" && typeof value !== "string") return null;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? round2(n) : null;
};

const usable = (p) => p && typeof p === "object" && cleanAmount(p.amount) !== null;

export function summarisePayments(payments) {
  const list = Array.isArray(payments) ? payments.filter(usable) : [];
  const totals = new Map();
  const customers = new Map();
  const bills = new Set();
  for (const p of list) {
    const currency = String(p.currency || "INR");
    const amount = cleanAmount(p.amount);
    const total = totals.get(currency) || { currency, total: 0, count: 0 };
    total.total += amount;
    total.count += 1;
    totals.set(currency, total);
    const customer = String(p.customer == null ? "" : p.customer).trim() || UNNAMED;
    const key = currency + "|" + customer;
    const row = customers.get(key) || { currency, customer, total: 0, count: 0 };
    row.total += amount;
    row.count += 1;
    customers.set(key, row);
    // A bill is only counted when the user gave it a reference; an unnamed
    // payment is still money, it just cannot be tied to one bill.
    const invoice = String(p.invoice_no == null ? "" : p.invoice_no).trim();
    if (invoice) bills.add(currency + "|" + invoice);
  }
  const finish = (row) => ({ ...row, total: round2(row.total) });
  return {
    count: list.length,
    bills: bills.size,
    totals: [...totals.values()].map(finish).sort((a, b) => b.total - a.total),
    customers: [...customers.values()].map(finish)
      .sort((a, b) => b.total - a.total || a.customer.localeCompare(b.customer)),
  };
}

// Download-only formatting. Reuses the same literal [text] marker as the chase
// export so a customer name that looks like a formula stays inert in a sheet.
export function paymentLogCsv(payments) {
  const list = Array.isArray(payments) ? payments.filter((p) => p && typeof p === "object") : [];
  const head = "Customer,Invoice,Amount,Currency,Logged on\n";
  return head + list.map((p) => {
    const amount = cleanAmount(p.amount);
    return [
      csvText(p.customer),
      csvText(p.invoice_no),
      amount === null ? "" : String(round2(amount)),
      csvText(p.currency || "INR"),
      csvText(p.logged_on),
    ].join(",");
  }).join("\n");
}
