import { sessionHistoryText } from "./App";

const reply = { type: "reply", day: "2026-12-12", customer: "Acme", invoice_no: "INV-34", note: "Will pay by Friday" };

test("a reply note is labelled as what the customer wrote", () => {
  const text = sessionHistoryText([reply], "INR");
  expect(text.split("\n")).toEqual([
    "Updates I logged this session (DueRise)",
    "- 2026-12-12: Acme / INV-34: Reply received",
    "  What they wrote: Will pay by Friday",
    "This is what I logged in this session. Nothing was sent for me, and nothing is saved once I close the page.",
  ]);
});

test("a consent note is the user's own words, so it is labelled Note", () => {
  const text = sessionHistoryText([{ type: "reconsent", day: "2026-12-12", customer: "Acme", note: "Called, they agreed" }], "INR");
  expect(text).toContain("  Note: Called, they agreed");
  expect(text).not.toContain("What they wrote");
});

test("a multi-line reply keeps its lines under the bullet", () => {
  const text = sessionHistoryText([{ ...reply, note: "First line\nSecond line\n\nFourth line" }], "INR");
  const lines = text.split("\n");
  const at = lines.indexOf("- 2026-12-12: Acme / INV-34: Reply received");
  expect(lines[at + 1]).toBe("  What they wrote: First line");
  expect(lines[at + 2]).toBe("  Second line");
  expect(lines[at + 3]).toBe("  ");
  expect(lines[at + 4]).toBe("  Fourth line");
});

test("payments keep their amount and entries without a note stay one line", () => {
  const text = sessionHistoryText([
    { type: "payment", day: "2026-12-12", customer: "Acme", amount: 1500 },
    { type: "sent", day: "2026-12-12", customer: "Acme" },
  ], "INR");
  const lines = text.split("\n");
  expect(lines[1]).toBe("- 2026-12-12: Acme: Payment received \u20b91,500");
  expect(lines[2]).toBe("- 2026-12-12: Acme: Reminder marked as sent");
});

test("an empty session has nothing to copy", () => {
  expect(sessionHistoryText([], "INR")).toBe("");
  expect(sessionHistoryText(null, "INR")).toBe("");
});
