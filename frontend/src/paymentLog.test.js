import { summarisePayments, paymentLogCsv } from "./paymentLog";

const p = (amount, extra = {}) => ({ customer: "Acme", invoice_no: "INV-1", amount, currency: "INR", ...extra });

test("adds up the payments that were logged", () => {
  const s = summarisePayments([p(1000), p(2000)]);
  expect(s.count).toBe(2);
  expect(s.totals).toEqual([{ currency: "INR", total: 3000, count: 2 }]);
});

test("never adds different currencies into one figure", () => {
  const s = summarisePayments([p(1000), p(500, { currency: "USD" }), p(250, { currency: "USD" })]);
  expect(s.totals).toEqual([
    { currency: "INR", total: 1000, count: 1 },
    { currency: "USD", total: 750, count: 2 },
  ]);
});

test("rounds decimal sums to two places", () => {
  const s = summarisePayments([p(0.1), p(0.2)]);
  expect(s.totals[0].total).toBe(0.3);
});

test("ignores zero, negative, missing and non-numeric amounts", () => {
  const s = summarisePayments([p(0), p(-50), p(""), p("abc"), p(null), p(undefined), p(700)]);
  expect(s.count).toBe(1);
  expect(s.totals).toEqual([{ currency: "INR", total: 700, count: 1 }]);
});

test("a boolean or a single-item array can never add money", () => {
  const s = summarisePayments([p(true), p([500]), p(400)]);
  expect(s.count).toBe(1);
  expect(s.totals).toEqual([{ currency: "INR", total: 400, count: 1 }]);
});

test("the total equals the sum of the lines shown after rounding", () => {
  const s = summarisePayments([p(0.004), p(1000.005), p(1000.005)]);
  expect(s.totals[0].total).toBe(2000.02);
});

test("groups by customer within each currency and names an unnamed payer", () => {
  const s = summarisePayments([
    p(1000, { customer: "Acme" }),
    p(500, { customer: "Acme" }),
    p(300, { customer: "Beta Ltd" }),
    p(200, { customer: "   " }),
  ]);
  expect(s.customers).toEqual([
    { currency: "INR", customer: "Acme", total: 1500, count: 2 },
    { currency: "INR", customer: "Beta Ltd", total: 300, count: 1 },
    { currency: "INR", customer: "Customer not named", total: 200, count: 1 },
  ]);
});

test("tolerates a missing or malformed log", () => {
  expect(summarisePayments(null)).toEqual({ count: 0, bills: 0, totals: [], customers: [] });
  expect(summarisePayments([null, 42, "x"])).toEqual({ count: 0, bills: 0, totals: [], customers: [] });
});

test("csv keeps one row per logged payment and marks formula-like text", () => {
  const csv = paymentLogCsv([
    p(1000, { customer: "=cmd()", invoice_no: "INV,1", logged_on: "2026-12-11" }),
    p(250.5, { customer: "Beta", invoice_no: "B-2", currency: "USD" }),
  ]);
  expect(csv.split("\n")).toEqual([
    "Customer,Invoice,Amount,Currency,Logged on",
    '"[text] =cmd()","INV,1",1000,"INR","2026-12-11"',
    '"Beta","B-2",250.5,"USD",""',
  ]);
});

test("counts each referenced bill once and leaves unnamed payments out of the count", () => {
  const s = summarisePayments([
    p(1000, { invoice_no: "INV-1" }),
    p(500, { invoice_no: "INV-1" }),
    p(300, { invoice_no: "INV-2" }),
    p(200, { invoice_no: "  " }),
  ]);
  expect(s.count).toBe(4);
  expect(s.bills).toBe(2);
});
