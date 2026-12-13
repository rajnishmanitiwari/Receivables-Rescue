"""Reply-aware next-action planner for overdue invoices (private prototype, synthetic data only).

One pure function: next_action(invoice, events, today) -> Action.
It never sends anything. A classifier may label inbound replies, but the decision
logic is deterministic and testable. Tier thresholds follow a simple ladder.
"""
from __future__ import annotations
from dataclasses import dataclass, field
from datetime import date, timedelta
from enum import Enum
import re

class Kind(str, Enum):
    NONE = "none"            # nothing to do today
    DRAFT = "draft"          # prepare a follow-up for human approval
    HOLD = "hold"            # wait until a date
    PAUSE = "pause"          # dispute: stop chasing, a human must resolve
    STOP = "stop"            # paid or closed
    HUMAN = "human"          # ambiguous or risky, ask a person

class Label(str, Enum):
    PAID = "paid"; DISPUTE = "dispute"; PROMISE = "promise"; DONT_CONTACT = "dont_contact"
    PARTIAL = "partial"; UNKNOWN = "unknown"

TIERS = [("reminder", 1, 14), ("firm", 15, 30), ("escalation", 31, 60), ("final", 61, 10**6)]
MIN_GAP_DAYS = 5

@dataclass(frozen=True)
class Event:
    day: date
    type: str                  # "sent", "reply", "payment", "resolved" (owner reviewed the thread),
                               # "reconsent" (owner attestation: the contact asked to be contacted again)
    label: Label | None = None
    promise_date: date | None = None
    amount: float | None = None
    tier: str | None = None
    flags: frozenset = frozenset()   # "optout" / "dispute" from reply_flags; survives label loss

@dataclass(frozen=True)
class Invoice:
    number: str; amount: float; due: date; status: str = "open"   # open|void|paid

@dataclass(frozen=True)
class Action:
    kind: Kind; reason: str; tier: str | None = None; until: date | None = None

_APOS = re.compile(r"[\u2019\u2018\u0060\u00b4\u2032\u02bc]")
def _norm(text: str) -> str:
    """Shared normalization for classifier AND flags: lowercase, unify curly/Unicode
    apostrophes to straight, then drop apostrophes so 'dont', "don't" and curly
    variants all hit the same guards. Case folding covers uppercase forms."""
    return _APOS.sub("'", text.lower()).replace("'", "")

_RE_DISPUTE = r"\b(disput\w*|incorrect|wrong amount|not (our|my) invoice|never received (the )?(goods|service)|not delivered|overcharged|(invoice|bill|amount|charge) is wrong)\b"
_RE_OPTOUT = (r"\b(stop (emailing|contacting|calling|messaging|texting|sending)|"
               r"do not (contact|email|call|message|text)|dont (email|contact|call|message|text)|"
               r"unsubscribe|remove (me|us)|leave (me|us) alone|no (further|more) (reminders?|emails?|calls?|messages?|contact)|"
               r"(^|[.!?]\s*|please\s+|do not\s+|dont\s+)(never|not ever) (contact|email|call|message|text) (me|us)\b|"
               r"delete my (details|data|information)|"
               r"opt( me)?[ -]?out|stop (all|any) (contact|reminders?|emails?|calls?|messages?)|"
               r"stop (all|any|it|everything))\b|^\s*(please|kindly|just)?\s*stop[.!\s]*$")
# Unambiguous, whole-relationship opt-outs. These outrank the qualifier guards below:
# "please stop emailing me about this invoice, we want to opt out of all reminders" is a
# clear opt-out even though it names an invoice. A negated form ("we do not want to opt
# out") is still blocked by _OPT_NEGATED before this is consulted.
# An explicit opt-out verb ends the relationship with this contact, so it records the
# opt-out even when the same sentence also names a place: "please unsubscribe me and stop
# all emails to my accountant" is a clear opt-out. A place only downgrades the weaker
# "stop ..." and "no more ..." forms.
_RE_OPTOUT_EXPLICIT = re.compile(
    r"\bopt(ing)?( me)?[ -]?out\b|\bunsubscribe\w*\b|\bremove me\b|"
    r"\bleave (me|us) alone\b|\b(do not|dont) contact\b"
)
# One predicate for "this points at someone or somewhere else", used by every path:
# "stop emailing my colleague, email me", "stop all calls to that number",
# "unsubscribe my accountant from your list". A redirect to another person or desk is
# not a stop for this contact.
_RE_NAMES_OTHER = re.compile(
    r"\b(contact|email|call|mail|message|text|send|unsubscribe|opt)\w*\s+(my|our|the|that|this)\s+[a-z]"
    r"|\bto (my|our|the|that|this)\s+[a-z]"
    r"|\b(at|on|to)\s+[\w.+-]+@[\w.-]+"          # an address
    r"|\b(at|on|to)\s+\+?\d[\d\s-]{5,}"           # a phone number
    r"|\b(email|contact|call|send|mail)\w*\s+[\w.+-]+@"   # the verb's own object
)


# An opt-out phrase only counts inside a directive frame. "you do not contact me
# anymore", "you leave me alone for months" and "there are no more emails from you"
# are the customer describing our silence, not asking for it, and the clause they sit
# in opens with a subject pronoun or an existential.
_SUBJECTS = frozenset({"you", "we", "they", "he", "she", "it"})
# A subject immediately after one of these is inside a condition, not the subject of a
# stop: "we will pay by the 20th unless you stop contacting us" is still a stop. Cause
# and time conjunctions ("because you do not contact me", "while you leave me alone")
# introduce complaints about our silence, so they are deliberately not here.
_SUBORDINATORS = frozenset({"unless", "until", "till", "except"})
_RE_VERB_ITSELF_IS_EXPLICIT = re.compile(
    r"\bopt(ing)?( me)?[ -]?out\b|\bunsubscribe\w*\b|\bremove (me|us)\b|\bdelete my\b")
_RE_TOKEN = re.compile(r"[a-z]+")


def _complaint_frame(t: str, pos: int) -> bool:
    """True when the words just before an opt-out phrase make it a description of our
    own behaviour ("you leave me alone", "there are no more emails") rather than an
    instruction to us."""
    raw = t[max(0, pos - 40):pos].split()[-4:]
    window = []
    for chunk in raw:
        words = _RE_TOKEN.findall(chunk)
        window.append(words[-1] if words else "")
    if not window:
        return False
    if window[-1] in ("is", "are", "was", "were") and len(window) >= 2 and window[-2] == "there":
        return True
    if window[-1] in _SUBJECTS:
        return not (len(window) >= 2 and window[-2] in _SUBORDINATORS)
    return False


def _first_directive(pattern, t: str) -> bool:
    # pattern is a compiled regex or a plain pattern string (_RE_OPTOUT is a string)
    return any(not _complaint_frame(t, m.start()) for m in re.finditer(pattern, t))


def _explicit_optout(t: str) -> bool:
    """An explicit verb records the opt-out unless the verb's own object is a third
    party: "unsubscribe my accountant from your list" is not a stop for this contact,
    while "please unsubscribe me and stop all emails to my accountant" still is."""
    for m in _RE_OPTOUT_EXPLICIT.finditer(t):
        if re.match(r"\s+(my|our|the|that|this)\s+[a-z]", t[m.end():m.end() + 40]):
            continue
        if _complaint_frame(t, m.start()) and not _RE_VERB_ITSELF_IS_EXPLICIT.search(m.group(0)):
            continue
        return True
    return False
_RE_OPTOUT_STRONG = re.compile(
    r"\bno (further|more) (reminders?|emails?|calls?|messages?|contact)\b"
)
_PATTERNS = [
    (Label.DONT_CONTACT, _RE_OPTOUT),
    (Label.DISPUTE, _RE_DISPUTE),
    (Label.PAID, r"\b(already paid|have paid|has been paid|payment (was )?made|payment (is )?done|paid on|paid (this|it|that|the invoice|the bill|invoice))\b"),
    (Label.PROMISE, r"\b(will pay|will transfer|pay (you )?(by|on)|paying (today|tomorrow|tonight)|payment (will|is) (be )?(made|scheduled)|processing (the )?payment|by (monday|tuesday|wednesday|thursday|friday|saturday|sunday|next week|month end|eom))\b"),
    (Label.PARTIAL, r"\b(partial payment|part payment|paid half|paid part)\b"),
]

# Negation guards: a negated phrase must not be taken at face value. A guard that blocks a
# match drops the reply to UNKNOWN, which sends it to a human - never to a wrong follow-up.
_NEG_PAID = re.compile(r"\b(did not|didnt|have not|havent|has not|hasnt|never|not)\b[^.!?;]{0,40}\b(paid|payment (was )?made|payment done)\b")
_NEG_DISPUTE = re.compile(r"\bno disput\w*\b")
# Qualified or negated opt-outs are NOT clear opt-outs. "Not opting out", a channel or
# address change ("don't email, call me"), excluding a third party ("stop contacting my
# accountant") or one disputed invoice all need a human - never a sticky STOP.
_OPT_NEGATED = re.compile(
    r"\b(do not|dont|does not|doesnt|will not|wont|would not|wouldnt|cannot|can not|cant|never)\s+"
    r"(\w+\s+){0,3}(stop\b|opt(ing)?(\s+me)?[ -]?out|unsubscribe\w*)"
    r"|\b(did not|didnt|does not|doesnt|do not|dont|never|not)\s+"
    r"(say|said|saying|ask|asked|asking|tell|told|telling|mean|meant|opting?(\s+me)?[ -]?out|unsubscribe\w*)\b"
    r"|\bdoes\s*not\s+mean\s+stop\b|\bdoesnt\s+mean\s+stop\b"
)
# "stop ... to my/our/the <anywhere>" points at a place or a third party, not at the
# relationship with this contact: "stop all calls to the office", "stop emails to our
# Delhi branch", "stop all reminders to my team". An enumerated list of places always
# misses the next one, so the general form is a qualifier on its own.

_OPT_QUALIFIED = re.compile(
    r"\b(dont|do not|stop)\s+(?:all\s+|any\s+)?(email|mail|contact|messag\w*|text|call|send)\w*\b[^.!?;]{0,60}?\b("
    r"this (address|e?mail|number|invoice|bill)|that (address|e?mail|number|invoice|bill)|"
    r"(same|old|corrected) (invoice|bill|address|e?mail|copy)|"
    r"my other|work e?mail|personal e?mail|"
    r"me (a|an|names)\b|"
    r"call me|contact me|email me|write to me|reach me|call instead|phone|whatsapp|text me|sms|letter|instead|"
    r"accountant|bookkeeper|ca\b|chartered|finance team|accounts team|lawyer|advocate|"
    r"office|branch|head office|department|desk|"
    r"weekends?|weekdays?|at night|after hours)\b"
    r"|" + _RE_NAMES_OTHER.pattern +
    r""
)

# The shortest replies are the ones people actually send: "stop", "stop all",
# "enough", "no more". They carry no object and no punctuation, so the patterns
# above miss them. After dropping politeness filler, a reply that is nothing but
# one of these is a whole-relationship opt-out. A longer sentence ("stop by
# tomorrow", "no more delay, payment is coming") is not in the set and keeps its
# usual route, and a negated form is caught before this is consulted.
_SHORT_OPTOUT_FILLER = frozenset({
    "please", "pls", "plz", "kindly", "just", "now", "already", "thanks",
    "thank", "you", "so", "and", "ok", "okay", "for", "again",
})
_SHORT_OPTOUT_CORE = frozenset({
    "stop", "stop it", "stop this", "stop that", "stop all", "stop everything",
    "stop all of this", "stop it now", "stop now", "enough", "enough already",
    "thats enough", "that is enough", "no more", "no more please",
    "cut it out", "quit it", "leave it",
})
_RE_SHORT_STRIP = re.compile(r"[^a-z0-9' ]+")


def _is_short_optout(t: str) -> bool:
    words = [w for w in _RE_SHORT_STRIP.sub(" ", t).split()
             if w not in _SHORT_OPTOUT_FILLER]
    return " ".join(words) in _SHORT_OPTOUT_CORE


def _is_clear_optout(t: str) -> bool:
    """True only for a whole-relationship opt-out. A negated opt-out ("I will not opt out")
    never counts. A qualifier ("call me instead", "my accountant", "weekends") blocks the
    weaker phrasing but not an explicit opt-out or unsubscribe."""
    if _OPT_NEGATED.search(t):
        return False
    if _explicit_optout(t):
        return True
    if _RE_OPTOUT_STRONG.search(t):
        # "no more emails to my accountant" names someone else, so a person decides.
        return not _RE_NAMES_OTHER.search(t) and _first_directive(_RE_OPTOUT_STRONG, t)
    if _is_short_optout(t):
        return True
    return _first_directive(_RE_OPTOUT, t) and not _OPT_QUALIFIED.search(t)


def reply_flags(text: str) -> frozenset:
    """Independent of the single returned label: a reply can carry BOTH a clear opt-out
    and a dispute. The planner uses these flags so dual-intent replies keep the
    no-contact sticky AND get a human for the dispute."""
    t = _norm(text)
    out = set()
    if _is_clear_optout(t):
        out.add("optout")
    if re.search(_RE_DISPUTE, t) and not _NEG_DISPUTE.search(t):
        out.add("dispute")
    return frozenset(out)

def classify_reply(text: str) -> Label:
    """Keyword baseline with negation guards. Order matters: disputes and opt-outs win over 'paid'."""
    t = _norm(text)
    # A bare "stop", "stop all", "enough" carries no object for the patterns below
    # to match, so it is settled here before the loop. The same guards apply: a
    # negated or qualified form still falls through to a human.
    if _is_clear_optout(t):
        return Label.DONT_CONTACT
    for label, pat in _PATTERNS:
        if re.search(pat, t):
            if label == Label.PAID and _NEG_PAID.search(t):
                continue
            if label == Label.DISPUTE and _NEG_DISPUTE.search(t):
                continue
            if label == Label.DONT_CONTACT and not _is_clear_optout(t):
                continue
            if label == Label.PROMISE and _NEG_PROMISE.search(t):
                continue
            return label
    return Label.UNKNOWN

# A suggestion is never applied to the plan: it is shown to the user with its
# provenance, and only a confirmed/edited explicit promise_date reaches the planner.
# Negated, conditional, retracted, reported-speech, multi-date and ambiguous
# (same-weekday, "next X", numeric) replies yield None and stay human-routed.
_NEG_PROMISE = re.compile(
    r"\b(cant|cannot|can not|will not|wont|would not|wouldnt|do not|dont|never)\s+"
    r"(pay|paying|transfer|be paying)\b|\bnot\s+paying\b")
# Hedged, partial or already-settled phrasing is not a date promise: ability
# (can/could/should), intention (try/hopefully), approximation (around/before),
# partial amounts (half/part/balance/rest) and settled claims (paid) stay human.
_SUG_HEDGE = re.compile(
    r"\b(before|around|approximately|roughly|hopefully|hope|try|trying|"
    r"can|could|should|might|may|half|part|partial|partially|balance|rest)\b")
_SUG_PAID = re.compile(r"\bpaid\b")
_SUG_PAID_NEG = re.compile(r"\b(not|never|havent|hasnt|didnt|did not|yet)\s+(?:been\s+)?paid\b|\bpaid\s+yet\b")
_SUG_VETO = re.compile(
    r"\b(if|unless|provided|providing|once|as soon as|after|otherwise|until|when)\b"      # conditional
    r"|\b(but|however|actually|no wait|maybe|sorry|unfortunately)\b"                        # retracted/hedged
    r"|\b(he|she|they|accounts?|client|customer|team|boss|manager)s?\s+said\b|\bsaid\s+(he|she|they)\b|\btold\s+(me|us)\b"  # reported speech
    r"|\bnext\s+(week|month|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b"   # ambiguous "next X"
    r"|\b\d+(st|nd|rd|th)?\b|\b(in|within)\s+\d+\s+(days?|weeks?|months?)\b")         # numeric dates / relative offsets
_SUG_WD = {"monday": 0, "tuesday": 1, "wednesday": 2, "thursday": 3,
           "friday": 4, "saturday": 5, "sunday": 6}   # full names only: abbreviations anchor on names
_SUG_FORMS = [
    ("day_after_tomorrow", re.compile(r"\bday after tomorrow\b"), lambda r: r + timedelta(days=2)),
    ("tomorrow",           re.compile(r"\btomorrow\b"),           lambda r: r + timedelta(days=1)),
    ("today",              re.compile(r"\b(tonight|today|this evening|this afternoon|end of day|eod)\b"), lambda r: r),
    ("month_end",          re.compile(r"\b(month end|end of the month|eom)\b"),
     lambda r: date(r.year + (r.month == 12), r.month % 12 + 1, 1) - timedelta(days=1)),
    ("weekday",            re.compile(r"\b((?:by|on|this)\s+)?(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b"), None),
]

def suggest_promise_date(text: str, reply_day: date) -> dict | None:
    """Suggest a promised payment date for the user to confirm or edit. Returns
    {date, phrase, reply_day, rule} with provenance, or None (stay human-routed).
    Never applied to the plan by the planner or the API."""
    t = _norm(text)
    if _NEG_PROMISE.search(t) or _SUG_VETO.search(t) or _SUG_HEDGE.search(t):
        return None
    if _SUG_PAID.search(t) and not _SUG_PAID_NEG.search(t):
        return None  # "paid" as a settled claim; "not paid yet" is not one
    found = []
    for rule, pat, calc in _SUG_FORMS:
        for m in pat.finditer(t):
            if rule == "weekday":
                delta = (_SUG_WD[m.group(2)] - reply_day.weekday()) % 7
                if delta == 0:
                    continue  # same weekday as the reply day: today or next week is ambiguous
                found.append((rule, m.group(0), reply_day + timedelta(days=delta)))
            else:
                found.append((rule, m.group(0), calc(reply_day)))
    if len(found) != 1:
        return None  # zero forms, or multi-date: a human reads these
    rule, phrase, d = found[0]
    return {"date": d.isoformat(), "phrase": phrase,
            "reply_day": reply_day.isoformat(), "rule": rule}

def tier_for(days_overdue: int) -> str:
    for name, lo, hi in TIERS:
        if lo <= days_overdue <= hi:
            return name
    return "reminder"

def next_action(inv: Invoice, events: list[Event], today: date) -> Action:
    if inv.status in ("void", "paid"):
        return Action(Kind.STOP, f"invoice is {inv.status}")
    paid = sum(e.amount or 0 for e in events if e.type == "payment" and e.day <= today)
    if paid >= inv.amount:
        return Action(Kind.STOP, "fully paid by recorded payments")
    # Chronology rule for owner-recorded review ("resolved") and re-consent
    # ("reconsent") events - both are facts the business owner records, never
    # inferred from reply text. A restriction is cleared only when its day is
    # on/before the clearing event's day AND it appears earlier in the events
    # list; same-day ties are settled by list order. If the two signals disagree
    # the restriction stands with its usual kind and the reason says why:
    # ordering conflicts are never silent, and no signal alone can clear.
    indexed = sorted(((i, e) for i, e in enumerate(events) if e.day <= today),
                     key=lambda t: (t[1].day, t[0]))
    evs = [e for _, e in indexed]
    replies = [e for e in evs if e.type == "reply"]
    reply_pairs = [(i, e) for i, e in indexed if e.type == "reply"]
    resolved = [(i, e) for i, e in indexed if e.type == "resolved"]
    reconsents = [(i, e) for i, e in indexed if e.type == "reconsent"]

    def _clears(restr, clearers):
        return any(restr[1].day <= c[1].day and restr[0] < c[0] for c in clearers)

    def _conflicts(restr, clearers):
        return any((restr[1].day <= c[1].day) != (restr[0] < c[0]) for c in clearers)

    # An owner-recorded opt-out ("optout") is a fact the business records, like
    # reconsent, so it carries the same chronology rules and is only cleared by a
    # later explicit re-consent.
    optout_pairs = [(i, e) for i, e in indexed
                    if e.type == "optout" or (e.type == "reply"
                                              and (e.label == Label.DONT_CONTACT or "optout" in e.flags))]
    cleared_optouts = [o for o in optout_pairs if _clears(o, reconsents)]
    standing_optouts = [o for o in optout_pairs if not _clears(o, reconsents)]
    dispute_pairs = [(i, e) for i, e in reply_pairs
                     if e.label == Label.DISPUTE or "dispute" in e.flags]
    open_disputes = [d for d in dispute_pairs if not _clears(d, resolved)]

    # Resumption is never silent: a cleared opt-out is reported with both dates,
    # and a re-consent that cleared nothing is a visible no-op, not an error.
    history_note = ""
    if cleared_optouts:
        o = max(cleared_optouts, key=lambda t: (t[1].day, t[0]))
        c = min((c for c in reconsents if o[1].day <= c[1].day and o[0] < c[0]),
                key=lambda t: (t[1].day, t[0]))
        history_note = (f" (contact history: opted out {o[1].day.isoformat()}; "
                        f"re-consent recorded {c[1].day.isoformat()})")
    noop_note = ""
    if reconsents and not optout_pairs:
        earliest = min(reconsents, key=lambda t: (t[1].day, t[0]))
        noop_note = (f" (re-consent recorded {earliest[1].day.isoformat()} had no "
                     f"earlier opt-out to clear)")

    def _with_notes(a: "Action") -> "Action":
        if a.kind == Kind.STOP:
            return a
        note = noop_note
        if a.kind in (Kind.DRAFT, Kind.HOLD, Kind.NONE):
            note = history_note + noop_note
        if not note:
            return a
        return Action(a.kind, a.reason + note, a.tier, a.until)

    # Opt-out and dispute are sticky: only an owner-recorded re-consent reopens
    # contact, and only an owner-recorded review closes a dispute.
    if standing_optouts:
        if open_disputes:
            # Dual intent: keep no-contact sticky AND get a person for the dispute.
            # After resolution the opt-out still stands: no resume without re-consent.
            return Action(Kind.HUMAN, "opt-out recorded with an open dispute; a person must resolve it - no further contact unless you record an explicit re-consent")
        conflict_optouts = [o for o in standing_optouts if _conflicts(o, reconsents)]
        if conflict_optouts:
            o = min(conflict_optouts, key=lambda t: (t[1].day, t[0]))
            return Action(Kind.STOP, f"contact opt-out recorded; opt-out dated {o[1].day.isoformat()} could not be ordered before the recorded re-consent - confirm the event order")
        return Action(Kind.STOP, "contact opt-out recorded")
    if open_disputes:
        conflict_disputes = [d for d in open_disputes if _conflicts(d, resolved)]
        if conflict_disputes:
            d = min(conflict_disputes, key=lambda t: (t[1].day, t[0]))
            return Action(Kind.PAUSE, f"dispute dated {d[1].day.isoformat()} could not be ordered before the review record - confirm the event order")
        return Action(Kind.PAUSE, "dispute recorded; a person must resolve it")
    days_over = (today - inv.due).days
    if days_over < 1:
        return _with_notes(Action(Kind.NONE, "not overdue"))
    last_reply = replies[-1] if replies else None
    if last_reply and last_reply.label == Label.PAID:
        return _with_notes(Action(Kind.HUMAN, "customer says paid but no matching payment recorded"))
    if last_reply and last_reply.label == Label.PROMISE:
        if last_reply.promise_date is None:
            return _with_notes(Action(Kind.HUMAN, "promise without a date"))
        if today <= last_reply.promise_date:
            return _with_notes(Action(Kind.HOLD, "honouring promised date", until=last_reply.promise_date))
    last_pair = reply_pairs[-1] if reply_pairs else None
    if last_pair and last_reply.label == Label.UNKNOWN and not _clears(last_pair, resolved):
        if _conflicts(last_pair, resolved):
            return _with_notes(Action(Kind.HUMAN, f"latest reply dated {last_reply.day.isoformat()} could not be ordered before the review record - confirm the event order"))
        return _with_notes(Action(Kind.HUMAN, "latest reply not understood"))
    sent = [e for e in evs if e.type == "sent"]
    if sent and (today - sent[-1].day).days < MIN_GAP_DAYS:
        return _with_notes(Action(Kind.HOLD, "minimum gap since last follow-up",
                      until=sent[-1].day + timedelta(days=MIN_GAP_DAYS)))
    tier = tier_for(days_over)
    order = [t[0] for t in TIERS]
    if sent and sent[-1].tier in order and order.index(sent[-1].tier) >= order.index(tier):
        # never repeat the same tier; step at most one rung up from the last one sent
        nxt = order[min(order.index(sent[-1].tier) + 1, len(order) - 1)]
        if nxt == sent[-1].tier or days_over < dict((n, lo) for n, lo, _ in TIERS)[nxt]:
            return _with_notes(Action(Kind.HOLD, "already sent this tier; wait for next tier",
                          until=inv.due + timedelta(days=dict((n, lo) for n, lo, _ in TIERS)[nxt])))
        tier = nxt
    elif sent and sent[-1].tier in order:
        tier = order[min(order.index(sent[-1].tier) + 1, order.index(tier))]
    if last_reply and last_reply.label == Label.PARTIAL:
        return _with_notes(Action(Kind.DRAFT, "partial payment acknowledged; chase balance", tier="reminder"))
    return _with_notes(Action(Kind.DRAFT, f"{days_over} days overdue", tier=tier))
