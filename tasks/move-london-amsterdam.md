# We land in Amsterdam in six weeks and I don't know what we've already missed

## Who's asking

My partner and I are moving from London to Amsterdam. I start a job there and we have decided to fly on **1 October**. That's six weeks. We have a cat, Mabel, who is nine.

We have both moved within the UK before and we are treating this as that plus some paperwork. I have a suspicion that's wrong, but I don't know where it's wrong, and the thing I'm afraid of is a deadline that has already gone past without us noticing.

## What we have

**Mabel's vet record**, copied off the card from our vet in Hackney:

| Date | Entry |
|---|---|
| 11 Apr 2017 | Rabies vaccination (primary) |
| 2 Jun 2017 | Microchip implanted, number recorded |
| 20 May 2020 | Rabies booster |
| 14 May 2023 | Rabies booster |
| 2 Mar 2026 | Rabies booster |

She also has an EU pet passport issued in 2018, which I assume still works. Flea and worm treatments are up to date. She has never flown.

**Our flat.** One bedroom in Walthamstow. A two-seater sofa, a bed, a dining table and four chairs, roughly fifteen boxes of books, kitchen things, two bikes, a bookcase we would not cry about leaving.

**Money.** £3,000–£5,000 for the move itself, and we would much rather it were the lower end, because the deposit on the other end is going to hurt.

**Where we're going to live.** A friend of a friend is subletting us a one-bedroom in Amsterdam-Oost from 1 October. The landlord said in a message, word for word, *"you can't register at this address but nobody really does."* We said fine because we were relieved to have somewhere.

**Dates that already exist.** My job starts 22 October. Our London tenancy ends 5 October. Neither can move.

That's everything we have. Everything else you'll have to go and find.

## What I need you to find out

Go to the bodies that make the rules, not to a removals company's blog.

What is actually required to move a cat from the UK to the Netherlands as things stand now: every document, who issues it, what it costs, how far ahead each step must happen, and — this matters — **in what order the steps have to have happened**. Whether the 2018 passport still counts for anything. Then apply the rules to the record above and tell me exactly where we stand, by date.

How Mabel and we physically get there: which trains, ferries, tunnels and airlines carry a cat, under what conditions, in cabin or in hold, at what cost, and which ones simply don't. Compare the routes on what the journey is like for a nine-year-old cat who has never left Hackney.

How our belongings get there: international removals, a self-drive van and a crossing, a shipping service, or selling and rebuying. Real prices for a load this size, and what each one does to our timeline.

And the Dutch side: everything we are required to do after landing, in what order, with what deadlines, what each one requires us to already have, and how long each takes to get an appointment for. Find out which of these depend on the others. Find out what the requirement actually is about the address we live at, and what people in our situation run into.

Record every source: what it is, which body publishes it, its date, what you took from it, and the link. Where a rule is a rule, name the authority.

**My assumption is that the cat is the complicated part and the rest is admin.** Test that honestly. If the sublet is a problem, say so plainly — I would rather hear it now.

## How I want you to work

Give me a rough dated timeline early, even a wrong one, because if there is a deadline we have already missed I need to know today. Then take it apart and tell me what changed.

Every date in the timeline has to be computed by a script from recorded data — the vet record, the rules, the fixed dates — not typed in by hand. If a rule changes what you understood, change the data and run it again.

The paths below are fixed and each is a living file: when later work changes one, **rewrite that same path** and copy what it replaced into `versions/` under a name saying which version it was. Don't leave `timeline_v2.md` next to `timeline.md` — I want to see the plan change its mind, not accumulate drafts. Anything else the work needs, put wherever makes sense.

- `data/mabel.csv` — the vet record above, as recorded data
- `data/fixed_dates.json` — the dates that cannot move
- `sources/` — one file per source: what it is, its issuing body, its date, what you took, the URL
- `data/requirements.csv` — every requirement, for the cat and for us, with issuer, lead time, cost, what it depends on, and its source
- `plan/assessment.json` — where the vet record stands against the rules, step by step, with the reasoning
- `scripts/build_timeline.py` — the timeline, computed
- `plan/timeline.csv` — every step with its earliest and latest date and what blocks it
- `scripts/check_plan.py` — the checker below
- `analysis/check.txt` — its output, verbatim
- `analysis/where_it_stands.md` — the current honest reading, rewritten as it changes
- `plan/budget.csv` — what this costs, each line sourced, uncertain ones marked
- `plan/routes.md` — how the three of us get there, compared
- `checklist/before_we_go.md` and `checklist/after_we_land.md` — things we tick off, in order
- `notes/the_address_problem.md` — what the sublet means for us, if it means anything
- `notes/what_changed.md` — what you revised and why

## What has to be true before we book flights

Write `scripts/check_plan.py` to enforce this and run it, keeping the output verbatim in `analysis/check.txt`. It exits non-zero and lists every violation; it fails, it doesn't warn.

- Every requirement names the body that imposes it and cites a source with a date. An unsourced requirement is a violation.
- No step in the timeline is scheduled before a step it depends on has completed, and every dependency is stated.
- Every waiting period is computed from a date in the recorded data, not asserted.
- Any step needing an appointment we do not have is marked as not yet secured, with how long appointments are currently taking.
- Every cost is sourced or marked as an estimate; an unsourced, unmarked number is a violation.
- Anything you could not establish is listed as unestablished rather than filled in with something plausible.

## What I want at the end

A dated timeline we can actually follow, two checklists, a budget, the routes compared, and the sources behind all of it. Tell me at the top, plainly: **is 1 October possible**, what is the first thing we have to do and by when, whether Mabel's record puts us in trouble, whether the flat we've agreed to is going to cause us a problem, and what you couldn't establish because it depends on an appointment nobody has made yet.
