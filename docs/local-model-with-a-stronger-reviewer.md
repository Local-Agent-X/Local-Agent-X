# A local model does the work, a stronger model reviews it

A chat running on a local model can hand its finished change to a reviewer on
another model before it commits. The local model does the reading, writing and
fixing for free; the stronger model is paid for one review. This page says how
to ask for it and what it cost when we measured it.

## How to ask

Sign in to the provider you want the reviewer on in Settings, keep
your chat on the local model, and say which model reviews. In the measured runs
the whole instruction was one sentence at the end of the request:

> Before you commit, have a review worker read the uncommitted change, and use
> Claude Opus 5.6 for that reviewer instead of your own model. Fix what it
> finds that is real, then commit.

The chat starts a review worker on that model, the worker reads the change
(and runs the project's build and tests in a scratch copy when it can), and its
report comes back to the chat. The chat then goes on by itself: it checks each
finding, fixes the real ones and commits. Any provider you are signed in to
works the same way; name the model in your own words.

Two things to know:

- **The automatic commit review is separate.** On a model below the strong
  tier, the app has a reviewer read every commit before it is made. That one
  always runs on the chat's own model and cannot be pointed at another. It
  still runs after the stronger model's review, on what the chat changed since.
- **A review is one pass, not a guarantee.** See the catch rates below.

## What it cost (measured 2026-12-23)

One task, run in isolated copies: a security-hardening change to a production
web app (browser security headers, session storage, two database migrations;
8 to 10 files). The local model was `muse-glimmer-1.5:30b`; the reviewer and
the comparison run were Claude Opus 5.6. Dollar figures are what the app's
usage log booked at API list prices on that day. On a subscription sign-in the
same tokens count against the plan instead of being billed.

| | Runs | Tokens (cloud model) | Cost at API prices | Cloud model time |
|---|---|---|---|---|
| Local model does the job, Opus reviews once | 7 | 0.43M to 1.42M, mean 0.85M | $0.76 to $1.51, mean $1.05 | 2 to 5 minutes |
| Opus does the whole job | 1 | 3.82M | $5.42 | about 10 minutes |

So the review cost about a fifth of having the stronger model do everything.
Most of the tokens in both rows are cache reads, the cheapest kind; the review
wrote 13k to 25k tokens of output, the whole job 46k.

The local model's own part of the three runs that went from the review to a
commit with no further word from the user used 2.7M to 4.4M tokens and cost
nothing but the time on your machine: several more minutes to check the
findings, fix them and get the commit through the automatic review.

## What the stronger reviewer caught

The change had two defects that mattered. The same change was also read by the
local model as its own reviewer in earlier runs, which gives a comparison:

| Defect | Opus as reviewer | Local model as its own reviewer |
|---|---|---|
| A migration that revoked a database function from `PUBLIC` but left the named `anon` grant in place, so the hole it claimed to close stayed open | 6 of 6 | 1 of 11 |
| A content security policy with no `media-src`, which silences an audio player that lives in a file the change never touched | 4 of 7 | 5 of 21 |

In every run that reached the fixing step, the local model fixed the defects
above that the review had named. The whole-job run is not the same change: Opus
did its own audit and made a larger commit (24 files). Its policy had the
`media-src` rule and its revokes named `anon`.

## Reading these numbers

- It is one task on one codebase, seven reviews and a single whole-job run,
  and the whole-job run fixed more than the local model's change did. Treat the
  one-fifth figure as an order of magnitude, not a price list.
- A review's size varies three-fold with how much the reviewer chooses to run.
  The largest ones ran the build, about a thousand tests and probes of their
  own; the smallest read the code only.
- The stronger reviewer missed the audio defect in 3 of 7 reviews. A defect in
  code the change does not touch is the kind a single reading can miss, on any
  model.
- What the local model writes before the review still sets the ceiling on
  design. The reviewer finds defects; it does not redo the work.
