import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { applyPromiseDateToEvents, clearPromiseDateFromEvents, buildNextActionEvents, localIso, isOutlierDate, confirmedDueDate } from "./promiseDate";
import { safeEmailAddress, buildMailto } from "./mailto";
import SAMPLE_ROWS from "./sample";
import { chaseCsv } from "./chaseCsv";
import { summarisePayments, paymentLogCsv } from "./paymentLog";

const API = (process.env.REACT_APP_BACKEND_URL || "").replace(/\/$/, "");
const SYMBOLS = { INR: "₹", USD: "$", EUR: "€", GBP: "£", AED: "AED " };
const TIER_CLASS = { reminder: "t-ok", firm: "t-warn", escalation: "t-hot", final: "t-crit" };
// One line per update the user logs, in the order they logged it.
const ACTIVITY_LABELS = {
  sent: "Reminder marked as sent",
  reply: "Reply received",
  payment: "Payment received",
  resolved: "Marked as reviewed",
  reconsent: "New consent recorded",
  optout: "Opt-out recorded",
};

const BLANK = { customer: "", invoice_no: "", amount: "", due_date: "", email: "", phone: "", confidence: "manual", date_assumed: false, date_assumed_reason: "", due_date_raw: "" };

// Import notes about guessed dates are derived live from the rows, not kept
// as static strings: once a row is confirmed the note must not keep saying
// its bill is unscheduled while a chase draft sits below.
const GUESS_NOTE_MARKERS = ["could be read day-first or month-first", "unlabelled column and is unconfirmed"];

export function guessNotes(rows) {
  const out = [];
  const ambiguous = rows.filter((r) => r.date_assumed && r.date_assumed_reason === "ambiguous").length;
  if (ambiguous) out.push(
    ambiguous + " date(s) like 05/06/2026 could be read day-first or month-first. Shown as a guess, " +
    "unconfirmed; those bills are not scheduled for chasing. Confirm or fix the dates where you review them.");
  const ambComputed = rows.filter((r) => r.date_assumed && r.date_assumed_reason === "ambiguous-computed").length;
  if (ambComputed) out.push(
    ambComputed + " due date(s) were computed from an invoice date like 05/06/2026 that could be read day-first or " +
    "month-first, so the estimate could be a month off. Shown as a guess, unconfirmed; those bills are not " +
    "scheduled for chasing. Confirm or fix the dates where you review them.");
  const positional = rows.filter((r) => r.date_assumed && r.date_assumed_reason === "positional").length;
  if (positional) out.push(
    positional + " row(s) came without a header row, so the due date was read from an unlabelled column and " +
    "is unconfirmed. Those rows are not scheduled for chasing. Confirm or fix the dates where you review " +
    "them, or add a header row naming the due date column.");
  return out;
}

export function customerNotes(rows) {
  const missing = rows.filter((r) => !String(r.customer || "").trim()).length;
  if (!missing) return [];
  return [missing + " bill(s) have no customer name. Type who owes you in the review table; we never guess it."];
}

// Copied session history. A note keeps its line breaks and its continuation
// lines sit under the bullet, so a pasted reply stays readable.
export function sessionHistoryText(activity, currency) {
  if (!activity || !activity.length) return "";
  const lines = activity.flatMap((a) => {
    const head = "- " + a.day + ": " + (a.customer || "Bill") + (a.invoice_no ? " / " + a.invoice_no : "")
      + ": " + (ACTIVITY_LABELS[a.type] || a.type)
      + (a.type === "payment" && a.amount ? " " + money(a.amount, currency) : "");
    if (!a.note) return [head];
    const label = a.type === "reconsent" ? "Note: " : "What they wrote: ";
    const [first, ...rest] = String(a.note).split("\n");
    return [head, "  " + label + first, ...rest.map((line) => "  " + line)];
  });
  return ["Updates I logged this session (DueRise)", ...lines,
    "This is what I logged in this session. Nothing was sent for me, and nothing is saved once I close the page."].join("\n");
}

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

export function money(n, cur = "INR") {
  const v = Number(n) || 0;
  const options = { minimumFractionDigits: Number.isInteger(v) ? 0 : 2, maximumFractionDigits: 2 };
  if (cur === "INR") {
    return (v < 0 ? "-" : "") + SYMBOLS.INR + Math.abs(v).toLocaleString("en-IN", options);
  }
  return (SYMBOLS[cur] || cur + " ") + v.toLocaleString("en-US", options);
}

export function rowsToCsv(rows) {
  // Analysis transport must preserve text. Download-only markers belong in chaseCsv.
  const esc = (s) => '"' + String(s == null ? "" : s).replace(/"/g, '""') + '"';
  return "Customer,Invoice No,Amount,Due Date,Email,Phone\n" + rows
    .map((r) => [esc(r.customer), esc(r.invoice_no), Number(r.amount) || 0, esc(r.due_date), esc(r.email), esc(r.phone)].join(","))
    .join("\n");
}

// An assumed date only becomes real when the user edits or confirms it in the
// review table; untouched ones are sent blank so those bills stay unscheduled.
export function stripUnconfirmedDates(rows) {
  return rows.map((r) => (r.date_assumed ? { ...r, due_date: "" } : r));
}

/* ------------------------------------------------------------------ */

export function Copy({ text, label = "Copy" }) {
  const [status, setStatus] = useState("");
  const attempt = useRef(0);
  const timer = useRef(null);
  useEffect(() => {
    attempt.current += 1;
    setStatus("");
    return () => { attempt.current += 1; clearTimeout(timer.current); };
  }, [text]);
  const onClick = async () => {
    const request = ++attempt.current;
    clearTimeout(timer.current);
    let copied = false;
    try { await navigator.clipboard.writeText(text); copied = true; }
    catch (e) {
      if (request !== attempt.current) return;
      const ta = document.createElement("textarea");
      const previous = document.activeElement;
      ta.value = text; document.body.appendChild(ta); ta.select();
      try { copied = document.execCommand("copy") === true; } catch (e2) { copied = false; }
      finally { ta.remove(); if (previous && previous.focus) previous.focus(); }
    }
    if (request !== attempt.current) return;
    setStatus(copied ? "copied" : "failed");
    if (copied) timer.current = setTimeout(() => setStatus(""), 1600);
  };
  return <div className={"copy-control" + (status === "failed" ? " copy-failed" : "")}>
    <button type="button" className="btn ghost sm" onClick={onClick}>{status === "copied" ? "Copied" : label}</button>
    {status === "failed" ? <div>
      <p role="status">Copy did not work. Select and copy the text below.</p>
      <textarea aria-label="Text to copy manually" readOnly rows={5} value={text} onFocus={(e) => e.target.select()} />
    </div> : null}
  </div>;
}

function Steps({ step }) {
  const items = ["Add your bills", "Check what we read", "See who to chase"];
  return (
    <ol className="steps" aria-label="Progress">
      {items.map((label, i) => {
        const n = i + 1;
        const state = step > n ? "done" : step === n ? "now" : "todo";
        return (
          <li key={label} className={"step " + state}>
            <span className="step-dot">{state === "done" ? "✓" : n}</span>
            <span className="step-label">{label}</span>
          </li>
        );
      })}
    </ol>
  );
}

function Drop({ onFiles, busy }) {
  const [over, setOver] = useState(false);
  const ref = useRef(null);
  return (
    <div
      className={"drop" + (over ? " over" : "") + (busy ? " busy" : "")}
      onDragOver={(e) => { e.preventDefault(); setOver(true); }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => { e.preventDefault(); setOver(false); onFiles(Array.from(e.dataTransfer.files || [])); }}
      onClick={() => ref.current && ref.current.click()}
      onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); ref.current.click(); } }}
      role="button"
      tabIndex={0}
      aria-label="Add invoice files"
    >
      <input
        ref={ref} type="file" multiple hidden
        accept=".pdf,.png,.jpg,.jpeg,.webp,.csv,.tsv,.txt"
        onChange={(e) => { onFiles(Array.from(e.target.files || [])); e.target.value = ""; }}
      />
      <div className="drop-icon" aria-hidden="true">
        <svg width="34" height="34" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
          <path d="M14 2v6h6" /><path d="M12 18v-6" /><path d="m9 15 3-3 3 3" />
        </svg>
      </div>
      <div className="drop-title">{busy ? "Reading your bills…" : "Drop your unpaid bills here"}</div>
      <div className="drop-sub">
        A PDF of an invoice, or a spreadsheet. Add up to 12 files at once.
      </div>
    </div>
  );
}

export function ReviewTable({ rows, setRows, currency }) {
  const reviewId = useId();
  const update = (i, key, val) => setRows(rows.map((r, n) => (n === i ? {
    ...r, [key]: val, ...(key === "due_date" ? { date_assumed: false } : {}),
    // Correcting a provisional name must not silently reuse the old party's contacts.
    ...(r.recipient_review_required && ["customer", "email", "phone"].includes(key) ? { recipient_unconfirmed: true } : {}),
    ...(key === "customer" && r.recipient_review_required ? { email: "", phone: "" } : {}),
  } : r)));
  const remove = (i) => setRows(rows.filter((_, n) => n !== i));
  const total = rows.reduce((s, r) => s + (Number(r.amount) || 0), 0);
  return (
    <div className="review">
      <div className="review-scroll">
        <table className="review-table">
          <thead>
            <tr>
              <th>Who owes you</th><th>Bill no.</th><th className="r">Amount</th>
              <th>Was due on</th><th>Email</th><th>Phone</th><th aria-label="Remove" />
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={i} className={r.confidence === "low" ? "shaky" : ""}>
                <td><input aria-label={"Who owes you, row " + (i + 1)} className={String(r.customer || "").trim() ? undefined : "need"} value={r.customer} onChange={(e) => update(i, "customer", e.target.value)} placeholder="Customer name" />
                  {r.recipient_unconfirmed ? <div className="recipient-check">
                    <p>Check this is who owes you, not the seller or shipping party. PDF layout can mix them up.</p>
                    <p><strong>{r.customer || "No name"}</strong><br />Email: {r.email || "None"}<br />Phone: {r.phone || "None"}</p>
                    <button type="button" className="btn ghost sm" disabled={!String(r.customer || "").trim()} onClick={() => update(i, "recipient_unconfirmed", false)}>Confirm name and contacts</button>
                  </div> : null}
                </td>
                <td><input aria-label={"Bill number, row " + (i + 1)} className="w-sm" value={r.invoice_no} onChange={(e) => update(i, "invoice_no", e.target.value)} placeholder="-" /></td>
                <td><input aria-label={"Amount, row " + (i + 1)} className="w-sm num" inputMode="decimal" value={r.amount} onChange={(e) => update(i, "amount", e.target.value)} placeholder="0" /></td>
                <td>
                  <input aria-label={"Due date, row " + (i + 1)} aria-describedby={r.due_date_raw ? reviewId + "-original-date-" + i : undefined} className="w-md" type="date" value={r.due_date || ""} onChange={(e) => update(i, "due_date", e.target.value)} />
                  {r.due_date_raw ? <div className="original-date" id={reviewId + "-original-date-" + i}>
                    <strong>Original date text</strong>
                    <div className="original-date-value">{r.due_date_raw}</div>
                    <span>{r.due_date ? "Using the date you entered above." : "Could not read this date. Enter the due date above, or leave it blank to keep this bill unscheduled."}</span>
                  </div> : null}
                  {r.date_assumed ? <button type="button" className="assumed" onClick={() => update(i, "date_assumed", false)}>We estimated this date. Tap to confirm, or fix it.</button> : null}
                </td>
                <td><input aria-label={"Email, row " + (i + 1)} value={r.email} onChange={(e) => update(i, "email", e.target.value)} placeholder="-" /></td>
                <td><input aria-label={"Phone, row " + (i + 1)} className="w-md" value={r.phone} onChange={(e) => update(i, "phone", e.target.value)} placeholder="-" /></td>
                <td><button type="button" className="x" onClick={() => remove(i)} aria-label={"Remove row " + (i + 1)}>&times;</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="review-foot">
        <button type="button" className="btn ghost sm" onClick={() => setRows([...rows, { ...BLANK }])}>+ Add a row</button>
        <div className="review-total">{plural(rows.length, "bill", "bills")} &middot; <strong>{money(total, currency)}</strong> total</div>
      </div>
    </div>
  );
}

export function Aging({ buckets, currency }) {
  const max = Math.max(...buckets.map((b) => b.amount), 1);
  return (
    <div className="aging">
      {buckets.map((b) => (
        <div className="aging-row" key={b.bucket}>
          <div className="aging-name">{b.bucket}</div>
          <div className="aging-track">
            <div
              className={"aging-bar " + (b.probability == null ? "b-neutral" : b.bucket.indexOf("Not") === 0 ? "b-ok" : b.probability >= 74 ? "b-warn" : "b-crit")}
              style={{ width: Math.max(2, (b.amount / max) * 100) + "%" }}
            />
          </div>
          <div className="aging-amt">{money(b.amount, currency)}</div>
        </div>
      ))}
    </div>
  );
}

const KIND_PRESENT = {
  draft:      { label: "Send a follow-up", cls: "t-ok" },
  hold:       { label: "Wait",             cls: "t-warn" },
  pause:      { label: "Pause chasing",    cls: "t-crit" },
  stop:       { label: "Stop chasing",     cls: "t-crit" },
  human:      { label: "Needs your call",  cls: "t-hot" },
  none:       { label: "Nothing to do",    cls: "t-ok" },
};

export function FollowUp({ m, sender, company, currency, onDecision, onPlanState, onPaymentRecorded, onEventLogged }) {
  const [events, setEvents] = useState([]);
  const [decision, setDecision] = useState(null);
  const [replyOpen, setReplyOpen] = useState(false);
  const [payOpen, setPayOpen] = useState(false);
  const [replyText, setReplyText] = useState("");
  const [editDate, setEditDate] = useState("");
  const [editingDate, setEditingDate] = useState(false);
  const [dismissedSug, setDismissedSug] = useState("");
  const [payAmount, setPayAmount] = useState(String(m.amount || ""));
  const [reconOpen, setReconOpen] = useState(false);
  const [reconNote, setReconNote] = useState("");
  const [reconAttest, setReconAttest] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  const decide = useCallback(async (nextEvents) => {
    if (m.days_overdue == null) {
      // No confirmed due date: never invent one (due=today) for the planner.
      setErr("Confirm this bill's due date before planning the next step.");
      return;
    }
    // A recorded event can make the old chase unsafe before the new plan
    // arrives. Keep it unavailable on failure until these same events retry.
    const due = confirmedDueDate(m.due_date);
    if (!due) {
      setErr("Generate a fresh chase with a confirmed due date before planning the next step.");
      return;
    }
    setBusy(true); setErr(""); setDecision(null);
    if (onPlanState) onPlanState("pending");
    const today = new Date();
    const iso = localIso;
    try {
      const res = await fetch(API + "/api/next-action", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          number: (m.invoice_no || m.customer || "invoice").slice(0, 60),
          amount: Number(m.amount) || 1,
          due,
          today: iso(today),
          customer: (m.customer || "").slice(0, 120),
          email: (m.to_email || "").slice(0, 200),
          phone: (m.to_phone || "").slice(0, 40),
          sender: (sender || "").slice(0, 80),
          company: (company || "").slice(0, 80),
          currency: currency || "INR",
          events: buildNextActionEvents(nextEvents, iso(today)),
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !Object.prototype.hasOwnProperty.call(KIND_PRESENT, json.kind)) throw new Error(json.detail || "The follow-up helper is unavailable right now.");
      // Older servers can return a chase against the original bill amount
      // after payment. Match the API fail-close in both the card and plan,
      // dropping its draft, date suggestion and wait metadata together.
      const hasRecordedPayment = nextEvents.some(e => e.type === "payment" && Number(e.amount) > 0);
      const safeDecision = hasRecordedPayment && (json.kind === "draft" || json.kind === "hold")
        ? { kind: "human", reason: "recorded payments require balance review before another message" }
        : json;
      setDecision(safeDecision);
      if (onDecision) onDecision(safeDecision);
      if (onPlanState) onPlanState("ready");
    } catch (e2) {
      setErr(e2.message || "The follow-up helper is unavailable right now.");
      if (onPlanState) onPlanState("error");
    } finally { setBusy(false); }
  }, [m, sender, company, currency, onDecision, onPlanState]);

  const nextEventId = useRef(1);
  // The day a reply was actually received, editable: pasting a reply today
  // does not mean the customer wrote it today. Defaults to local today.
  const [replyDay, setReplyDay] = useState(() => localIso(new Date()));
  const log = (e) => {
    if (e.type === "payment" && (!Number.isFinite(e.amount) || e.amount <= 0)) { setErr("Enter a valid payment amount greater than zero."); return false; }
    const day = e.type === "reply" ? confirmedDueDate(replyDay) : localIso(new Date());
    if (!day) { setErr("Choose a valid reply received-on date. We do not assume today."); return false; }
    if (day > localIso(new Date())) { setErr("The reply date cannot be in the future."); return false; }
    const next = [...events, { ...e, id: nextEventId.current++, day }];
    setEvents(next);
    // The card only shows a count, so the session needs one place that lists
    // what was logged, in order, across every bill.
    const note = typeof e.text === "string" && e.text.trim() ? e.text.trim() : undefined;
    if (onEventLogged) onEventLogged({ type: e.type, day, note, amount: e.type === "payment" ? Number(e.amount) : undefined });
    if (e.type === "payment" && onPaymentRecorded) onPaymentRecorded(e.amount);
    decide(next);
    return true;
  };

  // A suggested promise date is only ever advisory: nothing changes in the plan
  // until the user confirms or edits it. Confirm/change sets an explicit
  // promise_date on the specific reply it belongs to; Remove strips it again.
  // A newer reply never inherits or loses the date by position: the confirmed
  // date stays on the event it was confirmed on, and at most one reply carries
  // a date at any time.
  const [editTarget, setEditTarget] = useState(null);
  // Far-future dates get one explicit extra confirmation; never a silent cap.
  const [pendingOutlier, setPendingOutlier] = useState(null);
  const applyPromiseDate = (dstr, targetId, skipOutlierCheck) => {
    const outlierDays = skipOutlierCheck ? 0 : isOutlierDate(dstr, localIso(new Date()));
    if (outlierDays) { setPendingOutlier({ dstr, targetId, days: outlierDays }); return; }
    const next = applyPromiseDateToEvents(events, dstr, targetId);
    setEvents(next); decide(next); setEditingDate(false); setEditTarget(null); setPendingOutlier(null);
  };
  const clearPromiseDate = (targetId) => {
    const next = clearPromiseDateFromEvents(events, targetId);
    setEvents(next); decide(next);
  };

  const sug = decision && decision.suggested_promise_date ? decision.suggested_promise_date : null;
  const sugKey = sug ? sug.date + "|" + sug.phrase + "|" + sug.reply_day : "";
  const todayIso = localIso(new Date());
  // The server echoes which reply it read (reply_index into the events we sent).
  // Confirm onto that exact event only when it still matches the suggestion's
  // reply_day and phrase; any mismatch means no confirmation, never a guess.
  const sugReply = (() => {
    if (!sug || !Number.isInteger(sug.reply_index)) return null;
    const ev = events[sug.reply_index];
    if (!ev || ev.type !== "reply") return null;
    if ((ev.day || todayIso) !== sug.reply_day) return null;
    if (!ev.text || !ev.text.toLowerCase().includes(String(sug.phrase || "").toLowerCase())) return null;
    return ev;
  })();
  const promisedReply = [...events].reverse().find((e) => e.type === "reply" && e.promise_date);

  const present = decision ? KIND_PRESENT[decision.kind] || KIND_PRESENT.none : null;
  const lastIsReply = !!(events.length && events[events.length - 1].type === "reply");
  const replyUnclear = !!(decision && lastIsReply &&
    (decision.kind === "human" || decision.kind === "draft"));
  return (
    <div className="followup">
      <div className="fu-head">
        <strong>What happened since?</strong>
        <span className="hint">A fixed set of rules suggests the next step. This session only: nothing is saved, and nothing is sent for you.</span>
      </div>
      <div className="fu-actions">
        <button type="button" className="btn ghost sm" disabled={busy}
          onClick={() => log({ type: "sent", tier: m.tier })}>I sent this message</button>
        <button type="button" className="btn ghost sm" disabled={busy}
          onClick={() => { setReplyOpen(!replyOpen); setPayOpen(false); }}>They replied</button>
        <button type="button" className="btn ghost sm" disabled={busy}
          onClick={() => { setPayOpen(!payOpen); setReplyOpen(false); }}>Payment came in</button>
      </div>
      {replyOpen ? (
        <div className="fu-box">
          <label htmlFor={"fu-reply-" + m.invoice_no}>Paste their reply</label>
          <textarea id={"fu-reply-" + m.invoice_no} rows={3} value={replyText}
            onChange={(e) => setReplyText(e.target.value)}
            placeholder="e.g. Will pay by Friday, or We never received the goods" />
          <label htmlFor={"fu-rday-" + m.invoice_no}>Reply received on</label>
          <input id={"fu-rday-" + m.invoice_no} type="date" value={replyDay}
            max={localIso(new Date())}
            onChange={(e) => setReplyDay(e.target.value)} />
          <button type="button" className="btn primary sm" disabled={busy || !replyText.trim()}
            onClick={() => { if (log({ type: "reply", text: replyText })) { setReplyText(""); setReplyOpen(false); } }}>
            Work out the next step
          </button>
        </div>
      ) : null}
      {payOpen ? (
        <div className="fu-box">
          <label htmlFor={"fu-pay-" + m.invoice_no}>Amount received</label>
          <input id={"fu-pay-" + m.invoice_no} inputMode="decimal" value={payAmount}
            onChange={(e) => setPayAmount(e.target.value)} />
          <button type="button" className="btn primary sm" disabled={busy || !Number.isFinite(Number(payAmount)) || !(Number(payAmount) > 0)}
            onClick={() => { log({ type: "payment", amount: Number(payAmount) }); setPayOpen(false); }}>
            Record payment
          </button>
        </div>
      ) : null}
      {busy ? <p className="hint" role="status">Checking the next step. The previous message is hidden.</p> : null}
      {err ? <div className="error" role="alert">{err}</div> : null}
      {err && events.length && !busy ? <button type="button" className="btn ghost sm" onClick={() => decide(events)}>Retry next step</button> : null}
      {decision && present ? (
        <div className={"fu-decision"}>
          <span className={"tier " + present.cls}>{present.label}{decision.tier && decision.kind === "draft" ? ": " + decision.tier : ""}</span>
          <span className="fu-reason">
            {decision.reason}{decision.until ? ", until " + decision.until : ""}
          </span>
        </div>
      ) : null}
      {decision && (decision.kind === "pause" ||
        (decision.kind === "human" && /dispute|not understood/.test(decision.reason || ""))) ? (
        <div className="fu-box">
          <span className="fu-suggest-text">
            {replyUnclear
              ? "This reply was not clear enough to plan the next step. If the customer asked you to stop, record it here so nothing further goes out. If you have looked into this yourself and closed it out, mark it reviewed (dated today)."
              : "If you have looked into this yourself and closed it out, mark it reviewed (dated today)."}
          </span>
          <span className="fu-suggest-actions">
            {replyUnclear ? (
              <button type="button" className="btn primary sm" disabled={busy}
                onClick={() => log({ type: "optout" })}>They asked me to stop</button>
            ) : null}
            <button type="button" className="btn ghost sm" disabled={busy}
              onClick={() => log({ type: "resolved" })}>I reviewed this</button>
          </span>
        </div>
      ) : null}
      {replyUnclear && !/dispute|not understood/.test(decision.reason || "") ? (
        <div className="fu-box">
          <span className="fu-suggest-text">
            The plan above does not treat this reply as an opt-out. If the customer asked you to stop, record it here so nothing further goes out.
          </span>
          <span className="fu-suggest-actions">
            <button type="button" className="btn primary sm" disabled={busy}
              onClick={() => log({ type: "optout" })}>They asked me to stop</button>
          </span>
        </div>
      ) : null}
      {decision && decision.kind === "stop" && /opt-out/.test(decision.reason || "") ? (
        <div className="fu-box">
          {!reconOpen ? (
            <span className="fu-suggest-actions">
              <button type="button" className="btn ghost sm" disabled={busy}
                onClick={() => setReconOpen(true)}>They asked to hear from you again</button>
            </span>
          ) : (
            <div>
              <label className="fu-check">
                <input type="checkbox" checked={reconAttest}
                  onChange={(e) => setReconAttest(e.target.checked)} />
                The contact asked to be contacted again (in writing or a reply).
              </label>
              <label htmlFor={"fu-recon-" + m.invoice_no}>Note (optional, kept in this session only)</label>
              <input id={"fu-recon-" + m.invoice_no} type="text" value={reconNote}
                onChange={(e) => setReconNote(e.target.value)}
                placeholder="e.g. Called on the 15th, happy to get reminders" />
              <span className="fu-suggest-actions">
                <button type="button" className="btn primary sm" disabled={busy || !reconAttest}
                  onClick={() => { log({ type: "reconsent", text: reconNote.trim() || undefined }); setReconOpen(false); setReconNote(""); setReconAttest(false); }}>
                  Record re-consent
                </button>
                <button type="button" className="btn ghost sm" disabled={busy}
                  onClick={() => { setReconOpen(false); setReconAttest(false); }}>Cancel</button>
              </span>
              <span className="hint">
                Only record this if it actually happened. DueRise records what you tell it - when and whether to write again stays your call.
              </span>
            </div>
          )}
        </div>
      ) : null}
      {sug && sugReply && dismissedSug !== sugKey ? (
        <div className="fu-suggest">
          <span className="fu-suggest-text">
            We read “{sug.phrase}” as <strong>{sug.date}</strong>, assuming the reply was
            received {sug.reply_day} (the date you logged). Nothing changes until you
            confirm. You can also pick another date.
          </span>
          <span className="fu-suggest-actions">
            <button type="button" className="btn primary sm" disabled={busy || !sugReply}
              onClick={() => applyPromiseDate(sug.date, sugReply && sugReply.id)}>Use {sug.date}</button>
            <button type="button" className="btn ghost sm" disabled={busy || !sugReply}
              onClick={() => { setEditingDate(true); setEditDate(sug.date); setEditTarget(sugReply && sugReply.id); }}>Pick another date</button>
            <button type="button" className="btn ghost sm" disabled={busy}
              onClick={() => { setDismissedSug(sugKey); setEditingDate(false); }}>Dismiss</button>
          </span>
        </div>
      ) : null}
      {!sug && decision && decision.kind === "hold" && promisedReply ? (
        <div className="fu-suggest">
          <span className="fu-suggest-text">
            Promised date <strong>{promisedReply.promise_date}</strong> is in use for this plan.
          </span>
          <span className="fu-suggest-actions">
            <button type="button" className="btn ghost sm" disabled={busy}
              onClick={() => { setEditingDate(true); setEditDate(promisedReply.promise_date); setEditTarget(promisedReply.id); }}>Change</button>
            <button type="button" className="btn ghost sm" disabled={busy}
              onClick={() => clearPromiseDate(promisedReply.id)}>Remove</button>
          </span>
        </div>
      ) : null}
      {editingDate ? (
        <div className="fu-box">
          <label htmlFor={"fu-pdate-" + m.invoice_no}>Promised payment date</label>
          <input id={"fu-pdate-" + m.invoice_no} type="date" value={editDate}
            onChange={(e) => setEditDate(e.target.value)} />
          <span className="fu-suggest-actions">
            <button type="button" className="btn primary sm" disabled={busy || !editDate}
              onClick={() => applyPromiseDate(editDate, editTarget)}>Set date</button>
            <button type="button" className="btn ghost sm" disabled={busy}
              onClick={() => { setEditingDate(false); setEditTarget(null); }}>Cancel</button>
          </span>
        </div>
      ) : null}
      {pendingOutlier ? (
        <div className="fu-box">
          <span className="fu-suggest-text">
            That puts follow-ups on hold for <strong>{pendingOutlier.days} days</strong>, until{" "}
            <strong>{pendingOutlier.dstr}</strong>. Use this date?
          </span>
          <span className="fu-suggest-actions">
            <button type="button" className="btn primary sm" disabled={busy}
              onClick={() => applyPromiseDate(pendingOutlier.dstr, pendingOutlier.targetId, true)}>Use {pendingOutlier.dstr}</button>
            <button type="button" className="btn ghost sm" disabled={busy}
              onClick={() => setPendingOutlier(null)}>Cancel</button>
          </span>
        </div>
      ) : null}
      {events.length ? (
        <div className="fu-log">{plural(events.length, "update", "updates")} logged this session.</div>
      ) : null}
    </div>
  );
}

export function MessageCard({ m, currency, sender, company, onPaymentRecorded, onEventLogged }) {
  const [open, setOpen] = useState(false);
  const [channel, setChannel] = useState("whatsapp");
  const [fuDecision, setFuDecision] = useState(null);
  const [planState, setPlanState] = useState("ready");
  const [hasPayment, setHasPayment] = useState(false);
  const paymentRecorded = (amount) => {
    setHasPayment(true);
    if (onPaymentRecorded) onPaymentRecorded({ customer: m.customer, invoice_no: m.invoice_no, amount, currency });
  };
  const planUnavailable = planState !== "ready";
  // The card shows the CURRENT plan's draft: after a new decision with a
  // message, that message (and its tier) replaces the original analysis one.
  const dm = fuDecision && fuDecision.message && (fuDecision.kind === "draft" || fuDecision.kind === "hold") ? fuDecision.message : null;
  const blocked = fuDecision && (fuDecision.kind === "stop" || fuDecision.kind === "pause" || fuDecision.kind === "human" || fuDecision.kind === "none");
  const curSubject = dm ? dm.subject : m.subject;
  const curWhatsapp = dm ? dm.whatsapp : m.whatsapp;
  const curEmail = dm ? dm.email : m.email;
  const body = channel === "email" ? curEmail : curWhatsapp;
  const wa = m.to_phone ? "https://wa.me/" + m.to_phone.replace(/[^0-9]/g, "") + "?text=" + encodeURIComponent(curWhatsapp) : null;
  // Accept exactly one well-formed address; anything with control chars, query
  // separators or extra recipients is dropped instead of interpolated.
  const safeEmail = safeEmailAddress(m.to_email);
  const mailto = buildMailto({ ...m, subject: curSubject, email: curEmail });
  const badge = planUnavailable ? { cls: "t-warn", label: planState === "pending" ? "Checking next step" : "Next step unavailable" } : blocked ? KIND_PRESENT[fuDecision.kind] : hasPayment ? { cls: "t-warn", label: "Balance needs review" } : null;
  return (
    <div className={"msg" + (open ? " open" : "")}>
      <button type="button" className="msg-head" onClick={() => setOpen(!open)} aria-expanded={open}>
        <span className={"tier " + (badge ? badge.cls : TIER_CLASS[dm ? dm.tier : m.tier])}>{badge ? badge.label : (dm ? dm.tier_label : m.tier_label)}</span>
        <span className="msg-cust">{m.customer}</span>
        <span className="msg-meta">
          {m.invoice_no ? m.invoice_no + " · " : ""}{hasPayment ? "Original bill: " : ""}{money(m.amount, currency)}
          {" · "}{m.days_overdue > 0 ? m.days_overdue + " days late" : "not late yet"}
        </span>
        <span className="chev" aria-hidden="true">{open ? "−" : "+"}</span>
      </button>
      {/* Keep this session's events and retry context when the card closes. */}
      <div hidden={!open}>
        <div className="msg-body">
          {planUnavailable ? (
            <p className="hint">{planState === "pending" ? "Checking your latest update before showing a message." : "The latest update could not be checked. Retry the next step below; the previous message stays hidden."}</p>
          ) : blocked ? (
            <p className="hint">No message to send while this one is {fuDecision.kind === "stop" ? "stopped" : fuDecision.kind === "pause" ? "paused" : fuDecision.kind === "none" ? "settled" : "waiting on your call"} - the plan below says why.</p>
          ) : hasPayment ? (
            <p className="hint">A payment is logged for this bill. Its remaining balance has not been reconciled, so no further message is available in this session.</p>
          ) : (
            <>
              <p className="msg-why">{dm ? dm.why : m.why}</p>
              <div className="tabs" role="tablist">
                <button type="button" role="tab" aria-selected={channel === "whatsapp"} className={channel === "whatsapp" ? "tab on" : "tab"} onClick={() => setChannel("whatsapp")}>WhatsApp</button>
                <button type="button" role="tab" aria-selected={channel === "email"} className={channel === "email" ? "tab on" : "tab"} onClick={() => setChannel("email")}>Email</button>
              </div>
              {channel === "email" ? <div className="subject"><strong>Subject:</strong> {curSubject}</div> : null}
              <pre className="msg-text">{body}</pre>
              <div className="msg-actions">
                <Copy text={channel === "email" ? curSubject + "\n\n" + curEmail : curWhatsapp} label="Copy message" />
                {channel === "email" && mailto ? <a className="btn ghost sm" href={mailto}>Open in email</a> : null}
                {channel === "whatsapp" && wa ? <a className="btn primary sm" href={wa} target="_blank" rel="noreferrer">Send on WhatsApp</a> : null}
                {!safeEmail && !m.to_phone ? <span className="hint">No email or phone saved for this one.</span> : null}
              </div>
            </>
          )}
          <FollowUp m={m} sender={sender} company={company} currency={currency} onDecision={setFuDecision} onPlanState={setPlanState} onPaymentRecorded={paymentRecorded} onEventLogged={onEventLogged ? (ev) => onEventLogged({ ...ev, customer: m.customer, invoice_no: m.invoice_no }) : undefined} />
        </div>
      </div>
    </div>
  );
}

export default function App() {
  const [rows, setRows] = useState([]);
  const [notes, setNotes] = useState([]);
  const [reading, setReading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [resultSnapshot, setResult] = useState(null);
  // Payment logs do not recalculate the original analysis. Retire its monetary
  // snapshots and keep this session's payment record even if inputs are edited.
  const [payments, setPayments] = useState([]);
  // Stamp the day the entry was made. It is when the user logged it, not a
  // verified date the money arrived.
  const recordPayment = useCallback((payment) => setPayments((prev) => [...prev, { ...payment, logged_on: localIso(new Date()) }]), []);
  const hasPayments = payments.length > 0;
  const [activity, setActivity] = useState([]);
  const logActivity = useCallback((entry) => setActivity((prev) => [...prev, entry]), []);
  const [showPaste, setShowPaste] = useState(false);
  const [showDetails, setShowDetails] = useState(false);
  const [showAssume, setShowAssume] = useState(false);
  const [paste, setPaste] = useState("");
  const [caps, setCaps] = useState({ vision: false, pdf: true, upload: true });

  const [currency, setCurrency] = useState("INR");
  const [sender, setSender] = useState("");
  const [company, setCompany] = useState("");

  // A chase belongs to the exact inputs used to generate it. Hide it in
  // the same render as any edit, before an effect or an old response runs.
  const analysisKey = JSON.stringify([rows, currency, sender, company]);
  const result = resultSnapshot && resultSnapshot.key === analysisKey ? resultSnapshot.value : null;
  const analysisRequest = useRef(0);
  // Reset/example start a new import session. Concurrent deliberate uploads
  // in one session remain additive, but abandoned completions own nothing.
  const importSession = useRef({ epoch: 0, pending: 0 });
  const abandonImports = () => {
    importSession.current = { epoch: importSession.current.epoch + 1, pending: 0 };
    setReading(false);
  };
  useEffect(() => {
    // Edits cancel ownership of pending responses, not just visible output.
    analysisRequest.current += 1;
    setResult(null);
    setBusy(false);
  }, [analysisKey]);

  const resultRef = useRef(null);
  const reviewRef = useRef(null);
  const step = result ? 3 : rows.length ? 2 : 1;

  useEffect(() => {
    fetch(API + "/api/health").then((r) => r.json())
      .then((h) => {
        setCaps(h);
        if (h.upload === false) setShowPaste(true);
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (result && resultRef.current) resultRef.current.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [result]);

  const addFiles = useCallback(async (files) => {
    if (!files.length) return false;
    if (files.length > 12) {
      setError("You selected " + files.length + " files. Add up to 12 at a time. None of this selection was imported; split it into smaller batches.");
      return false;
    }
    const session = importSession.current;
    session.pending += 1;
    analysisRequest.current += 1;
    setBusy(false);
    setReading(true); setError(""); setResult(null);
    const fd = new FormData();
    files.forEach((f) => fd.append("files", f));
    try {
      const res = await fetch(API + "/api/extract", { method: "POST", body: fd });
      const json = await res.json().catch(() => ({}));
      if (session !== importSession.current) return false;
      if (!res.ok) throw new Error(json.detail || "Those files could not be read.");
      const got = (json.rows || []).map((r) => {
        // Source fallback also gates document rows during a rolling API update.
        const documentRecipient = r.recipient_review_required || /\.(pdf|png|jpe?g|webp|heic)$/i.test(r.source || "");
        return { ...BLANK, ...r, amount: r.amount == null ? "" : r.amount, due_date: r.due_date || "",
          ...(documentRecipient ? { recipient_review_required: true, recipient_unconfirmed: true } : {}) };
      });
      setRows((prev) => [...prev, ...got]);
      // Guessed-date notes are derived from the live rows (see guessNotes);
      // keeping the static strings would leave a stale "not scheduled"
      // warning after the user confirms the date.
      // Imports are additive, so keep warnings from each completed attempt.
      // Equal skip-count notes can describe different files; do not deduplicate.
      const importNotes = (json.notes || []).filter((n) => !GUESS_NOTE_MARKERS.some((m) => n.includes(m)));
      if (!got.length && !(json.notes || []).length) importNotes.push("Nothing readable was found in those files.");
      setNotes((prev) => [...prev, ...importNotes]);
      if (got.length && reviewRef.current) setTimeout(() => {
        if (session === importSession.current && reviewRef.current) reviewRef.current.scrollIntoView({ behavior: "smooth", block: "start" });
      }, 120);
      return got.length > 0;
    } catch (err) {
      if (session === importSession.current) setError(err.message || "Those files could not be read.");
      return false;
    } finally {
      if (session === importSession.current) {
        session.pending -= 1;
        setReading(session.pending > 0);
      }
    }
  }, []);

  const usePaste = async () => {
    if (!paste.trim()) return;
    const session = importSession.current;
    setReading(true); setError("");
    const submitted = paste;
    const blob = new Blob([submitted], { type: "text/csv" });
    const imported = await addFiles([new File([blob], "pasted.csv", { type: "text/csv" })]);
    if (session === importSession.current && imported) {
      // Do not discard text the user corrected while the import was running.
      setPaste((current) => current === submitted ? "" : current);
    }
  };

  const run = useCallback(async () => {
    if (hasPayments) return;
    const clean = rows.filter((r) => Number(r.amount) > 0);
    if (!clean.length) { setError("Add at least one bill with an amount."); return; }
    const missingCustomer = clean.filter((r) => !String(r.customer || "").trim()).length;
    if (missingCustomer) {
      setError(missingCustomer + " bill(s) have no customer name. Type who owes you in the review table; we never guess it.");
      return;
    }
    if (clean.some((r) => r.recipient_unconfirmed)) {
      setError("Check and confirm the name and contacts on each PDF or photo bill before generating a chase.");
      return;
    }
    const request = ++analysisRequest.current;
    setBusy(true); setError(""); setResult(null);
    try {
      const unconfirmed = clean.filter((r) => r.date_assumed).length;
      const res = await fetch(API + "/api/analyse", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          data: rowsToCsv(stripUnconfirmedDates(clean)), currency, sender_name: sender, company_name: company,
          bank_rate: null, today: localIso(new Date()),
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.detail || "Something went wrong reading those rows.");
      if (unconfirmed) json.warnings = [...(json.warnings || []),
        unconfirmed + " assumed due date(s) were not confirmed, so those bills stay unscheduled. Confirm or enter their dates to chase them."];
      if (request === analysisRequest.current) setResult({ key: analysisKey, value: json });
    } catch (err) {
      if (request === analysisRequest.current) setError(err.message || "Something went wrong. Try again.");
    } finally { if (request === analysisRequest.current) setBusy(false); }
  }, [rows, currency, sender, company, analysisKey, hasPayments]);

  const rep = result && result.report;
  const overdueRows = rep ? rep.priority.filter((p) => p.days_overdue > 0) : [];
  const overdueTotal = overdueRows.reduce((sum, p) => sum + p.amount, 0);
  const overdueCount = overdueRows.length;
  const late90Total = overdueRows.filter((p) => p.days_overdue > 90).reduce((sum, p) => sum + p.amount, 0);
  const unknownDates = rep ? rep.priority.filter((p) => p.days_overdue == null).length : 0;
  const oldestDays = rep ? Math.max(0, ...rep.priority.map((p) => p.days_overdue)) : 0;

  const csvOut = useMemo(() => rep ? chaseCsv(rep.priority) : "", [rep]);

  // The payment log is the only thing this session still has after a payment
  // is recorded, so it carries its own total, per-customer subtotal, download
  // and copy text. All of it adds up what the user logged; none of it
  // recalculates a bill or claims a verified receipt.
  const paymentSummary = useMemo(() => summarisePayments(payments), [payments]);
  const paymentCsv = useMemo(() => paymentLogCsv(payments), [payments]);
  const paymentLogText = useMemo(() => {
    if (!payments.length) return "";
    const lines = payments.map((p) => "- " + (String(p.customer || "").trim() || "Customer not named")
      + (p.invoice_no ? " / " + p.invoice_no : "") + ": " + money(p.amount, p.currency) + " received"
      + (p.logged_on ? " (logged " + p.logged_on + ")" : ""));
    const totals = paymentSummary.totals.map((t) => "Total logged as received: " + money(t.total, t.currency)
      + " in " + plural(t.count, "payment", "payments")
      + (paymentSummary.totals.length === 1 && paymentSummary.bills ? " across " + plural(paymentSummary.bills, "bill", "bills") : ""));
    // The card shows a subtotal per customer once more than one is involved;
    // copied text should agree with what is on screen.
    const byCustomer = paymentSummary.customers.length > 1
      ? ["By customer:", ...paymentSummary.customers.map((c) => "- " + c.customer + ": " + money(c.total, c.currency)
        + " in " + plural(c.count, "payment", "payments"))]
      : [];
    return ["Payments logged this session (DueRise)", ...lines, ...totals, ...byCustomer,
      "This adds up what I entered this session. It is not a verified receipt or a reconciled balance."].join("\n");
  }, [payments, paymentSummary]);
  const activityText = useMemo(() => sessionHistoryText(activity, currency), [activity, currency]);

  const downloadPayments = () => {
    const blob = new Blob([paymentCsv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = "payments-logged-this-session.csv";
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const download = () => {
    const blob = new Blob([csvOut], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = "chase-list.csv";
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const shareText = rep
    ? "My DueRise input summary: " + plural(rep.invoice_count, "bill", "bills")
      + " entered, totalling " + money(rep.total_outstanding, currency)
      + " outstanding. This summarises the bills I entered, not verified receipts or a current balance ledger."
    : "";

  // The missing-customer gate error retires as soon as every row has a name.
  useEffect(() => {
    if (error && error.includes("no customer name") && !customerNotes(rows).length) setError("");
    if (error && error.startsWith("Check and confirm the name and contacts") && !rows.some((r) => Number(r.amount) > 0 && r.recipient_unconfirmed)) setError("");
    if (rows.some((r) => r.recipient_unconfirmed)) setResult(null);
  }, [rows]);  // eslint-disable-line react-hooks/exhaustive-deps
  const reset = () => {
    if (hasPayments && !window.confirm("Start a new session? This clears the payment log and follow-up history. It does not update your original bill amounts. Only enter outstanding balances in the new session.")) return;
    setPayments([]); setActivity([]); setPaste(""); abandonImports(); analysisRequest.current += 1; setBusy(false); setRows([]); setResult(null); setNotes([]); setError(""); };

  return (
    <div className="page">
      <header className="topbar">
        <div className="wrap bar">
          <div className="logo"><span className="dot" aria-hidden="true" />DueRise</div>
          {rows.length || result || hasPayments ? (
            <button type="button" className="btn ghost sm" onClick={reset}>Start over</button>
          ) : null}
        </div>
      </header>

      <main className="wrap">
        <div className="intro">
          <h1>Find the money you are already owed.</h1>
          <p>Add your unpaid bills. See who to chase first, how late each one is, and get a
             reminder ready to send. Nothing is kept between visits, and there is no sign-up.</p>
        </div>

        <Steps step={step} />

        {hasPayments ? <section className="card payment-record" aria-label="Payments recorded this session">
          <h2>Payments recorded, balances not recalculated</h2>
          <p>Earlier totals, aging, customer balances and download/share are hidden because they do not include these payments. Further drafts for those bills are unavailable. This is a session log, not a reconciled ledger.</p>
          <ul>{payments.map((p, i) => <li key={i}>{p.customer}{p.invoice_no ? " / " + p.invoice_no : ""}: {money(p.amount, p.currency)} received{p.logged_on ? " (logged " + p.logged_on + ")" : ""}</li>)}</ul>
          {paymentSummary.totals.length ? <div className="payment-totals">
            {paymentSummary.totals.map((t) => <div className="payment-total" key={t.currency} aria-live="polite">
              <span className="payment-total-value">{money(t.total, t.currency)}</span>
              <span className="payment-total-label">logged as received in {plural(t.count, "payment", "payments")}{paymentSummary.totals.length === 1 && paymentSummary.bills ? " across " + plural(paymentSummary.bills, "bill", "bills") : ""}</span>
            </div>)}
            {paymentSummary.customers.length > 1 ? <div className="payment-by-customer" role="group" aria-label="Logged totals by customer">
              {paymentSummary.customers.map((c) => <span key={c.currency + "|" + c.customer}>{c.customer}: {money(c.total, c.currency)}</span>)}
            </div> : null}
          </div> : null}
          <div className="head-actions payment-actions">
            <button type="button" className="btn ghost sm" onClick={downloadPayments}>Download payment log (CSV)</button>
            <Copy text={paymentLogText} label="Copy payment log" />
          </div>
          <p className="hint">The total adds up the amounts you logged here. It does not change your original bill amounts and does not prove a payment cleared. The date beside each entry is when you logged it, not when the money arrived. Names that look like spreadsheet formulas get [text] in front, so the file stays safe to open.</p>
          <p>The import and review inputs are locked to preserve this payment history. You can keep logging updates below. Recalculating is paused to avoid restoring old balances or counting payments twice. To calculate a new list, start a new session and enter only the balances still outstanding. Starting over clears this log.</p>
        </section> : null}

        {!hasPayments ? <>
        <section className="card">
          {caps.upload === false ? (
            <div className="upload-off">
              <strong>File uploads are unavailable on this server right now.</strong>
              <span>Type or paste your bills below instead. Everything else works normally.</span>
            </div>
          ) : (
            <Drop onFiles={addFiles} busy={reading} />
          )}
          <div className="alt">
            <button type="button" className="btn link" onClick={() => setShowPaste(!showPaste)}>
              {showPaste ? "Hide typing box" : "Type or paste them instead"}
            </button>
            {rows.length ? null : (
              <>
                <span className="sep" aria-hidden="true">&middot;</span>
                <button type="button" className="btn link" onClick={() => { abandonImports(); analysisRequest.current += 1; setBusy(false); setRows(SAMPLE_ROWS.map((r) => ({ ...BLANK, ...r }))); setNotes([]); setResult(null); }}>
                  Try it with example bills
                </button>
              </>
            )}
          </div>
          {showPaste ? (
            <div className="paste">
              <label htmlFor="paste">One bill per line: who owes you, bill number, amount, date it was due.</label>
              <textarea
                id="paste" rows={5} value={paste} spellCheck={false}
                onChange={(e) => setPaste(e.target.value)}
                placeholder={"Acme Traders, INV-2041, 425000, 2026-04-21\nBluepeak Logistics, INV-2044, 186500, 2026-06-14"}
              />
              <button type="button" className="btn ghost" onClick={usePaste} disabled={reading || !paste.trim()}>Add these</button>
            </div>
          ) : null}
          {notes.length ? <p className="hint">Import history includes earlier attempts in this session. Check the review table for the bills added.</p> : null}
          {[...notes, ...guessNotes(rows), ...customerNotes(rows)].length ? <div className="notes">{[...notes, ...guessNotes(rows), ...customerNotes(rows)].map((n, i) => <div key={i}>{n}</div>)}</div> : null}
          {!caps.vision && caps.upload !== false ? (
            <p className="cap-note">
              PDF bills are read automatically. Photos of paper bills need the AI reader turned on.
              Until then, type those in or paste them.
            </p>
          ) : null}
        </section>

        {rows.length ? (
          <section className="card" ref={reviewRef}>
            <div className="card-head">
              <h2>Check what we read</h2>
              <p>Fix anything that looks wrong before we work it out. Nothing here is sent anywhere.</p>
            </div>
            <ReviewTable rows={rows} setRows={setRows} currency={currency} />

            <button type="button" className="disclosure" onClick={() => setShowDetails(!showDetails)} aria-expanded={showDetails}>
              {showDetails ? "−" : "+"} Your details and currency
            </button>
            {showDetails ? (
              <div className="details">
                <div className="field">
                  <label htmlFor="sender">Your name</label>
                  <input id="sender" value={sender} onChange={(e) => setSender(e.target.value)} placeholder="Damini" />
                </div>
                <div className="field">
                  <label htmlFor="company">Your business</label>
                  <input id="company" value={company} onChange={(e) => setCompany(e.target.value)} placeholder="Nyneso" />
                </div>
                <div className="field">
                  <label htmlFor="cur">Currency</label>
                  <select id="cur" value={currency} onChange={(e) => setCurrency(e.target.value)}>
                    <option value="INR">Indian Rupee</option>
                    <option value="USD">US Dollar</option>
                    <option value="EUR">Euro</option>
                    <option value="GBP">Pound</option>
                    <option value="AED">UAE Dirham</option>
                  </select>
                </div>
                
              </div>
            ) : null}

            {error ? <div className="error" role="alert">{error}</div> : null}
            <button type="button" className="btn primary big" onClick={run} disabled={busy || hasPayments}>
              {busy ? "Working it out…" : "Show me who to chase"}
            </button>
          </section>
        ) : error ? (
          <div className="error standalone" role="alert">{error}</div>
        ) : null}

        </> : null}
        {rep ? (
          <div ref={resultRef}>
            {result.warnings && result.warnings.length ? (
              <div className="notes">{result.warnings.map((w, i) => <div key={i}>{w}</div>)}</div>
            ) : null}

            {!hasPayments ? <>
            <section className="stats">
              <div className="stat">
                <div className="stat-label">You are owed</div>
                <div className="stat-value">{money(rep.total_outstanding, currency)}</div>
                <div className="stat-sub">{plural(rep.invoice_count, "bill", "bills")} &middot; {plural(rep.customer_count, "customer", "customers")}</div>
              </div>
              <div className="stat good">
                <div className="stat-label">Past due</div>
                <div className="stat-value">{money(overdueTotal, currency)}</div>
                <div className="stat-sub">{plural(overdueCount, "bill", "bills")} past their due date{unknownDates ? " · " + plural(unknownDates, "bill", "bills") + " with unknown dates" : ""}</div>
              </div>
              <div className="stat bad">
                <div className="stat-label">Over 90 days late</div>
                <div className="stat-value">{money(late90Total, currency)}</div>
                <div className="stat-sub">{oldestDays > 0 ? "Oldest bill: " + oldestDays + " days late" : unknownDates ? "Lateness unknown for " + plural(unknownDates, "bill", "bills") : "Nothing overdue yet"}</div>
              </div>
            </section>

            {rep.statutory_interest_total > 0 ? (
              <section className="card msme-card">
                <h2>Possible late-payment interest (estimate)</h2>
                <p className="msme-figure">{money(rep.statutory_interest_total, currency)}</p>
                <p>
                  Under the MSMED Act, a buyer who pays a registered micro or small business late
                  may owe compound interest at <strong>{rep.statutory_rate}% a year</strong> - three times
                  the RBI Bank Rate. Whether that applies to you depends on your registration and
                  your buyers; this figure is an estimate, not an entitlement.
                </p>
                <p className="fineprint">{rep.assumptions.msmed.note}</p>
              </section>
            ) : null}

            {rep.risks && rep.risks.length ? (
              <section className="card">
                <h2>What is actually wrong</h2>
                <ul className="risks">{rep.risks.map((r, i) => <li key={i}>{r}</li>)}</ul>
              </section>
            ) : null}

            <section className="card">
              <h2>Where your money is sitting</h2>
              <Aging buckets={rep.buckets} currency={currency} />
              <button type="button" className="disclosure" onClick={() => setShowAssume(!showAssume)} aria-expanded={showAssume}>
                {showAssume ? "−" : "+"} The collection assumptions behind this view
              </button>
              {showAssume ? (
                <div className="assume">
                  <p>{rep.assumptions.note}</p>
                  <div className="curve">
                    {rep.assumptions.curve.map((c, i) => (
                      <span key={i}>{c.days_past_due} days &rarr; {c.collected}%</span>
                    ))}
                  </div>
                </div>
              ) : null}
            </section>

            </> : null}
            <section className="card">
              <div className="card-head row-head">
                <div>
                  <h2>Chase these first</h2>
                  {hasPayments ? <p>Original bill list and session follow-up history. This is not a current balance report.</p> : <p>Overdue bills first, then ordered using a generic aging assumption. This is not a collection forecast. Open any row for a message you can send now.</p>}
                </div>
                {!hasPayments ? <div className="head-actions">
                  <button type="button" className="btn ghost sm" onClick={download}>Download list</button>
                  <Copy text={shareText} label="Copy share text" />
                </div> : null}
              </div>
              {!hasPayments ? <p className="hint">Downloads and share text summarise the bills you entered, not collection forecasts or legal amounts. List order uses aging assumptions. Downloads mark formula-like text with [text]; that marker is part of the exported value.</p> : null}
              <div className="msgs">
                {result.messages.map((m, i) => <MessageCard key={i} m={m} currency={currency} sender={sender} company={company} onPaymentRecorded={recordPayment} onEventLogged={logActivity} />)}
              </div>
            </section>

            {activity.length ? <section className="card session-activity" aria-label="What you logged this session">
              <h2>What you logged this session</h2>
              <ul>{activity.map((a, i) => <li key={i}>
                <span className="activity-day">{a.day}</span>{" "}
                {a.customer || "Bill"}{a.invoice_no ? " / " + a.invoice_no : ""}: {ACTIVITY_LABELS[a.type] || a.type}
                {a.type === "payment" && a.amount ? " " + money(a.amount, currency) : ""}
                {a.note ? <div className="activity-note"><span className="activity-note-label">{a.type === "reconsent" ? "Note" : "What they wrote"}:</span> {a.note}</div> : null}
              </li>)}</ul>
              <Copy text={activityText} label="Copy session history" />
              <p className="hint">Every update you logged in this browser session, in the order you logged it. Nothing is sent for you, and nothing is saved once you close the page.</p>
            </section> : null}

            {!hasPayments ? <section className="card">
              <h2>By customer</h2>
              <div className="review-scroll">
                <table className="data customer-balances">
                  <thead>
                    <tr><th>Customer</th><th className="r">Owed</th><th className="r">Bills</th><th className="r">Oldest</th><th className="r">Share</th></tr>
                  </thead>
                  <tbody>
                    {rep.customers.map((c) => (
                      <tr key={c.customer}>
                        <td data-label="Customer">{c.customer}</td>
                        <td className="r" data-label="Owed">{money(c.amount, currency)}</td>
                        <td className="r" data-label="Bills">{c.count}</td>
                        <td className="r" data-label="Oldest">{c.oldest_days > 0 ? c.oldest_days + "d" : "-"}</td>
                        <td className="r" data-label="Share">{c.share}%</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section> : null}
          </div>
        ) : null}
      </main>


      <footer className="wrap foot">
        <p>
          This app processes your bills to build this page and does not save them; nothing you
          enter is kept for a next visit. DueRise is not legal, accounting or debt-collection advice.
        </p>
      </footer>
    </div>
  );
}
