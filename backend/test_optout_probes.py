"""Independent reviewer's 25 synthetic probes (18 Nov 2026), pinned verbatim, plus
planner-level guarantees for dual-intent replies. Any regression names itself here."""
import unittest
from datetime import date, timedelta
from followup_planner import (Label, Kind, Event, Invoice, classify_reply, reply_flags, next_action)

# (text, acceptable labels). "dont_contact" is acceptable ONLY for clear opt-outs.
PROBES = [
 ("Please do not stop sending reminders", {Label.UNKNOWN}),
 ("Don't stop sending reminders", {Label.UNKNOWN}),
 ("I will not opt out", {Label.UNKNOWN}),
 ("I won't opt out, keep sending", {Label.UNKNOWN}),
 ("do not email me the invoice, call instead", {Label.UNKNOWN}),
 ("Please stop sending the old invoice, send the corrected one", {Label.UNKNOWN}),
 ("Stop sending reminders to the old address, use this one", {Label.UNKNOWN}),
 ("stop sending reminders on weekends", {Label.UNKNOWN}),
 ("please stop sending me the same invoice", {Label.UNKNOWN}),
 ("do not contact my accountant, contact me", {Label.UNKNOWN}),
 ("don't email me, call me", {Label.UNKNOWN}),
 ("don't stop", {Label.UNKNOWN}),
 ("never email me again", {Label.UNKNOWN, Label.DONT_CONTACT}),
 ("stop sending to this address", {Label.UNKNOWN}),
 ("STOP.", {Label.DONT_CONTACT}),
 ("unsubscribe", {Label.DONT_CONTACT}),
 ("stop contacting me", {Label.DONT_CONTACT}),
 ("don't contact us again", {Label.DONT_CONTACT}),
 ("stop sending me emails", {Label.DONT_CONTACT}),
 ("stop emailing me, the invoice is wrong", {Label.DONT_CONTACT, Label.UNKNOWN}),
 ("this is disputed, do not contact me again", {Label.DONT_CONTACT, Label.UNKNOWN}),
 ("stop sending me emails about this, I never received the goods", {Label.DONT_CONTACT, Label.UNKNOWN}),
 ("invoice is wrong, I already paid", {Label.DISPUTE}),
 ("not paid yet will pay by friday", {Label.PROMISE}),
 ("I did not receive the goods, will pay once delivered", {Label.PROMISE, Label.DISPUTE, Label.UNKNOWN}),
 # Regression: punctuation/Unicode/apostrophe-less negations must NOT become sticky STOP
 # (found live 18 Nov 2026: "dont stop..." bypassed the guard). Clear opt-outs preserved.
 ("dont stop sending me reminders, I will pay Friday", {Label.PROMISE}),
 ("Dont stop sending reminders", {Label.UNKNOWN}),
 ("don\u2019t stop sending reminders", {Label.UNKNOWN}),
 ("DONT STOP SENDING REMINDERS", {Label.UNKNOWN}),
 ("pls dont stop the reminders", {Label.UNKNOWN}),
 ("cant stop the reminders, I need them", {Label.UNKNOWN}),
 ("cannot stop the reminders please", {Label.UNKNOWN}),
 ("I can not stop you from sending", {Label.UNKNOWN}),
 ("I wont opt out, keep sending", {Label.UNKNOWN}),
 ("I won\u2019t opt out", {Label.UNKNOWN}),
 ("I wouldnt opt out of these", {Label.UNKNOWN}),
 ("dont stop emailing me, the amount is wrong", {Label.DISPUTE}),
 ("dont contact us again", {Label.DONT_CONTACT}),
 ("don\u2019t contact us again", {Label.DONT_CONTACT}),
]

# Reviewer's supplemental probes (18 Nov 2026), pinned verbatim: apostrophe-less,
# curly-apostrophe, uppercase and cant/cannot negations, plus clear opt-out controls.
# Bare, unpunctuated replies a person actually sends when they want you to stop.
SHORT_OPTOUTS = [
    "stop", "Stop.", "STOP!", "please stop", "please stop.", "no more", "No more!",
    "stop it", "Stop it now", "enough", "Enough already.", "stop all", "Stop all.",
    "that's enough", "cut it out", "ok stop", "just stop please",
]
# The same words inside a longer sentence keep their usual route.
SHORT_OPTOUT_NOT = [
    "stop by tomorrow to collect the cheque",
    "no more delay on our side, payment is coming",
    "enough stock to cover it",
    "dont stop", "don't stop sending reminders", "we will not opt out",
    "call me instead", "stop sending reminders on weekends",
]

SUPPLEMENT_NOT_OPTOUT = [
 "dont stop sending reminders",
 "pls dont stop sending",
 "don\u2019t stop sending reminders",
 "cant stop sending reminders now",
 "cannot stop sending reminders",
 "DON'T STOP SENDING REMINDERS",
 "Dont Stop Sending",
 "doesnt mean stop sending",
 "wont opt out",
 "I won\u2019t opt out",
 "didnt say stop emailing",
 "I did not say stop, keep sending",
 "Never stop sending reminders",
 "Don\u2019t email me, call me",
 "dont email me call me",
 "stop sending reminders to my accountant",
 "stop sending reminders to the old address",
]
SUPPLEMENT_CLEAR_OPTOUT = [
 "stop sending reminders",
 "STOP",
 "Stop sending me emails",
 "don\u2019t contact us again",
 "dont contact me again",
 "please unsubscribe me",
]

# Production finding, 12 Dec 2026: a clear opt-out written politely and at length was
# classified "not understood", so the customer stayed in the chase list. These are pinned
# verbatim from the reviewer's production check and the wording main listed as required.
CLEAR_OPTOUTS_WIDENED = [
 "Please stop emailing me about this invoice. We want to opt out of all reminders.",
 "Stop. Do not contact us again. Opt out.",
 "do not contact us again",
 "stop calling me",
 "stop messaging me about this",
 "remove me from your list",
 "please unsubscribe us",
 "leave us alone",
 "no further reminders please",
 "we want to opt out of all reminders",
 "stop all reminders",
 "Stop all",
 "Stop all.",
 "STOP ALL",
 "please stop",
 "stop it now",
 # An explicit opt-out verb records itself even when the sentence also names a place.
 "please unsubscribe me and stop all emails to my accountant",
 "please opt me out and stop emailing my team",
 "do not contact us again",
 "do not contact me",
 "unsubscribe",
 "please remove us from all lists",
 "never contact us again",
 "never contact me again",
 "please never contact me again",
 "not ever contact me",
 "delete my details",
]
# The same wording, but qualified or negated, must stay a human decision.
STILL_NOT_OPTOUT_WIDENED = [
 "dont email me, call me",
 "stop sending reminders to my accountant",
 "stop sending reminders to the old address",
 "stop sending reminders on weekends",
 "I will not opt out",
 "we do not want to opt out",
 "please do not stop sending reminders",
 "stop all sending to my accountant",
 "stop all emails to my accountant",
 "stop all emails to the old address",
 # A place or a third party named after "to" is a qualifier, whatever the place is.
 "stop all calls to the office",
 "stop all calls to our Delhi branch",
 "stop all emails to head office",
 "stop all emails to the Delhi branch",
 "stop all reminders to my team",
 "no more emails to my accountant",
 # Demonstratives are qualifiers too, whatever the device or desk is called.
 "stop all calls to that number",
 "stop all emails to that phone",
 "stop all calls to that intercom",
 # A redirect to another person is not a stop for this contact, whatever the role is.
 "do not contact my colleague, contact me",
 "do not contact my boss, contact me",
 "do not contact my team",
 "do not contact my partner, contact me",
 "do not contact my assistant, contact me",
 "stop emailing my colleague, email me",
 "unsubscribe my accountant from your list",
 # An address after "to" is a place, and "stop calling me a liar" is not a stop.
 "please stop emailing invoices to accounts@acme.com",
 "stop sending anything to billing@acme.com",
 "stop calling me a liar",
 # A complaint about our silence is a request for MORE contact, not a stop.
 "you leave me alone for months",
 "you do not contact me anymore",
 "there are no more emails from you",
 "you never contact me",
 "you never call me",
 "you never email me",
 "you never message me about the invoice",
 "they never contact us",
 "you never contact me about the invoice, only when you want money",
 # An address or a number is a place wherever it sits, including as the verb's object.
 "stop emailing me at john@example.com",
 "stop emailing billing@acme.com",
 "stop contacting billing@acme.com",
 "stop calling me at 9876543210",
 # A cause or time conjunction introduces a complaint, not a conditional stop.
 "because you do not contact me anymore I am switching suppliers",
 "although you leave me alone for months I keep paying",
 "if you do not contact me soon I will stop paying",
 "even though you do not contact me anymore I still send payment",
 "while you leave me alone my balance grows",
 "since you leave me alone I never know what to pay",
 "when you do not contact me I assume the invoice is settled",
]

D = date(2026, 11, 18)
INV = Invoice("X", 1000.0, D - timedelta(days=20))


class T(unittest.TestCase):
    def test_widened_clear_optouts(self):
        for text in CLEAR_OPTOUTS_WIDENED:
            self.assertEqual(classify_reply(text), Label.DONT_CONTACT, text)
            self.assertIn("optout", reply_flags(text), text)

    def test_widened_optouts_still_guarded(self):
        for text in STILL_NOT_OPTOUT_WIDENED:
            self.assertNotEqual(classify_reply(text), Label.DONT_CONTACT, text)
            self.assertNotIn("optout", reply_flags(text), text)

    def test_owner_recorded_optout_stops_chasing(self):
        # The one-tap fallback for an ambiguous reply: the owner records that the
        # customer asked them to stop. It must stop chasing and stay until a
        # later explicit re-consent clears it.
        a = next_action(INV, [Event(D, "optout")], D)
        self.assertEqual(a.kind, Kind.STOP)
        self.assertIn("opt-out", a.reason)
        cleared = next_action(INV, [Event(D, "optout"), Event(D + timedelta(days=3), "reconsent")], D + timedelta(days=4))
        self.assertNotEqual(cleared.kind, Kind.STOP)
        # A re-consent recorded BEFORE the opt-out cannot clear it.
        still = next_action(INV, [Event(D, "reconsent"), Event(D + timedelta(days=2), "optout")], D + timedelta(days=4))
        self.assertEqual(still.kind, Kind.STOP)

    def test_short_angry_replies_are_optouts(self):
        # The shortest replies are the ones people actually send, and they carry no
        # object for the patterns to match. A bare "Stop all" reached production as a
        # chase, which is the worst failure this product can have.
        for text in SHORT_OPTOUTS:
            self.assertEqual(classify_reply(text), Label.DONT_CONTACT, text)
            self.assertIn("optout", reply_flags(text), text)
        for text in SHORT_OPTOUT_NOT:
            self.assertNotIn("optout", reply_flags(text), text)
        # A short opt-out after a sent reminder stops the chase outright.
        a = next_action(INV, [Event(D, "sent", None, None, None, "firm"),
                              Event(D + timedelta(days=2), "reply", classify_reply("Stop all"))], D + timedelta(days=4))
        self.assertEqual(a.kind, Kind.STOP)

    def test_supplement_not_optout(self):
        for text in SUPPLEMENT_NOT_OPTOUT:
            self.assertNotEqual(classify_reply(text), Label.DONT_CONTACT, text)
            self.assertNotIn("optout", reply_flags(text), text)

    def test_supplement_clear_optout(self):
        for text in SUPPLEMENT_CLEAR_OPTOUT:
            self.assertEqual(classify_reply(text), Label.DONT_CONTACT, text)
            self.assertIn("optout", reply_flags(text), text)

    def test_reviewer_probes(self):
        bad = [(t, classify_reply(t), sorted(o.name for o in ok))
               for t, ok in PROBES if classify_reply(t) not in ok]
        self.assertEqual(bad, [])

    def test_dual_intent_is_human_with_sticky_no_contact(self):
        # "stop emailing me, the invoice is wrong": person resolves the dispute,
        # no-contact never lifts without explicit re-consent, and nothing is ever drafted.
        ev = Event(D, "reply", classify_reply("stop emailing me, the invoice is wrong"),
                   flags=reply_flags("stop emailing me, the invoice is wrong"))
        self.assertEqual(ev.flags, frozenset({"optout", "dispute"}))
        a = next_action(INV, [ev], D)
        self.assertEqual(a.kind, Kind.HUMAN)
        a2 = next_action(INV, [ev, Event(D + timedelta(days=1), "resolved")], D + timedelta(days=1))
        self.assertEqual(a2.kind, Kind.STOP)   # opt-out survives resolution; no resume
        a3 = next_action(INV, [ev, Event(D + timedelta(days=1), "resolved"),
                               Event(D + timedelta(days=2), "sent", tier="firm")], D + timedelta(days=2))
        self.assertNotEqual(a3.kind, Kind.DRAFT)

    def test_plain_optout_stops_immediately(self):
        ev = Event(D, "reply", Label.DONT_CONTACT, flags=reply_flags("stop contacting me"))
        self.assertEqual(next_action(INV, [ev], D).kind, Kind.STOP)

    def test_qualified_optout_never_sticks(self):
        ev = Event(D, "reply", Label.UNKNOWN, flags=reply_flags("stop sending reminders on weekends"))
        self.assertEqual(ev.flags, frozenset())
        a = next_action(INV, [ev], D)
        self.assertNotEqual(a.kind, Kind.STOP)
        self.assertEqual(a.kind, Kind.HUMAN)

    def test_api_dual_intent_end_to_end(self):
        import os
        os.environ.pop("CORS_ORIGINS", None)
        from fastapi.testclient import TestClient
        import server
        c = TestClient(server.app)
        r = c.post("/api/next-action", json={
            "number": "INV-1", "amount": 1000, "due": "2026-10-01",
            "events": [{"day": "2026-11-18", "type": "reply",
                        "text": "stop emailing me, the invoice is wrong"}]})
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.json()["kind"], "human")
        r2 = c.post("/api/next-action", json={
            "number": "INV-1", "amount": 1000, "due": "2026-10-01",
            "events": [{"day": "2026-11-18", "type": "reply", "text": "stop contacting me"}]})
        self.assertEqual(r2.json()["kind"], "stop")

    def test_one_tap_optout_reaches_the_api(self):
        # The card's "They asked me to stop" button posts an owner-recorded optout event.
        # The API must accept it, stop the chase, and refuse a future-dated one.
        from fastapi.testclient import TestClient
        import server
        c = TestClient(server.app)
        body = {"number": "INV-1", "amount": 1000, "due": "2026-10-01", "today": "2026-11-18",
                "events": [{"day": "2026-11-10", "type": "sent", "tier": "firm"},
                           {"day": "2026-11-15", "type": "reply", "text": "Thanks, noted"},
                           {"day": "2026-11-18", "type": "optout"}]}
        r = c.post("/api/next-action", json=body)
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["kind"], "stop")
        body["events"][-1]["day"] = "2026-12-01"
        r2 = c.post("/api/next-action", json=body)
        self.assertEqual(r2.status_code, 422)


if __name__ == "__main__":
    unittest.main()
