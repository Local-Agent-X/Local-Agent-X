# Harness audit against "Unhobbling agent harnesses" (2026-12-20)

Status: proposal. No code changed. Every number below comes from
`~/.lax/operations`, read only, for ops created between 2026-11-20 and
2026-12-20: 4,314 ops (2,220 Claude, 1,492 OpenAI/Codex, 365 Grok, 237 local).
No Gemini op ran in this window.

Source: Lance Martin, *Unhobbling agent harnesses*, claude.dev, 2026-12-08.
The essay's measured costs are cents per ticket on a toy support-desk
benchmark. Only the verification-ritual figure (+23%) names a model (Opus
5.5). The reviewer (+89%), delegation (+55%) and booster (+11%) figures do not
name one. The essay says its own results are "illustrative" and asks for each
change to be tested on your own evals. Read its percentages as direction, not
as a prediction for LAX.

## How the numbers were taken

- **Fires** are `middleware_fired` events in each op's `canonical-events.jsonl`
  (minted in `src/canonical-loop/turn-loop/guard-fire.ts`).
- **Prompt tokens** for a turn are input + cache read + cache write. Anthropic
  turns record these separately (`usageInputTokens`, `cacheReadTokens`,
  `cacheCreateTokens`). Codex's `usageInputTokens` already includes its cached
  part (`promptCachedTokens`).
- **"Next-turn prompt"** is the prompt size of the turn that read a nudge. That
  is the cost of one extra model call only when the nudge reopened a turn that
  was about to end. A nudge appended in the middle of a tool loop costs only
  its own text. The tables say which kind each guard is.
- **"What the model did next"** sorts the turn after a nudge into: no next
  turn, text only, step-list calls only, or real tool calls.

The scripts are throwaway files in the session scratchpad. They are not part
of the repo.

## Ranked findings

Ranked by expected token savings. Risk means the chance a change brings back
the incident the guard was added for.

| # | Item | Anti-pattern | 30-day cost seen | Recommendation | Risk |
|---|---|---|---|---|---|
| 1 | Open-steps turn-0 seed + system-prompt "advance as each step starts" | Fixed process steps | Codex workers: 2,897 of 10,778 turns (27%) did nothing but update the step list, 133.5M prompt tokens. Claude: 0.8%. A 40-run A/B (2026-12-20) showed the seed is not the cause | Gate the seed off for strong models (done, neutral); the Codex habit needs a tool-side fix; for every model, say "update the list in the same response as your next tool call" | Low |
| 2 | Routine figures check (`verify_deliverable`) and its brief | Verification ritual; second-model reviewer; boosters; hidden budget | 469 passes, 75.6M prompt tokens; 162 passes and 33.8M on 2026-12-20 alone. Plus 37 corrections, 5.1M | Show the budget in the brief; drop "Assume it is wrong" and MUST. **Owner:** should routine checks keep running on strong-model deliverables? | Low (brief); owner call (default) |
| 3 | Hidden token and time limits on worker ops | Undersized or hidden budgets; no sense of time | Indirect: 62 figures passes hit the ceiling mid-fetch on 12-20 with no answer (19.3M, from the `answer-before-ceiling.ts` header) | Show tokens and time left, measured on the same meter that enforces them, in every worker's digest. Keep the ceilings as backstops | Low–medium |
| 4 | `premature-completion` on strong models | Verification ritual (re-affirm) | 176 fires, each an extra turn. After a Claude fire: 46 text only, 43 no next turn, 10 tool calls. Codex: 28 / 28 / 20 | Gate to medium/weak tiers | Low |
| 5 | `tool-failure-summary` at turn end | Booster ("Do NOT claim…"); partly a ritual | 653 fires (Claude 333); 461 involved a `bash` non-zero exit. 45M next-turn prompt. Claude then made tool calls 262 times | For strong models, fire only when a *mutating* call failed and nothing mutated after it; drop the capitals | Medium |
| 6 | `deliverable-first` nudge | Fixed process step (weak-model patch) | 359 fires (Claude 105, Codex 175, local 30). Fires before a turn, so no extra call; Codex answered 41 of them with step-list calls only | Gate the nudge to medium/weak. The digest's "missing file" line stays for everyone | Low–medium |
| 7 | `keep-user-posted` | Fixed process step, but for a product need | 320 fires (Claude 199); holds one step's tool calls back once per note | Keep. Also show elapsed time (item 3) and see whether fires drop | Low |
| 8 | System prompt boosters and rituals | Boosters; verification ritual | 11 NEVER/ALWAYS/MUST in `config/system-prompt.md`; Code mode asks to "cross-check numbers… another way" | Reword to the condition and its reason; drop the cross-check line for strong models | Low |
| 9 | `budget-ladder` self-assessment text | Reasoning scaffold | 0 fires in 30 days | Keep as a backstop; replace the four-question script with a plain statement | Very low |
| 10 | Publish review brief | One completion check (keep), plus a booster | 30 ops, 5.6M | Keep the check; drop "Assume this change contains a defect…" | Very low |
| 11 | No in-run "report a broken task or environment" tool | Missing keep-item | `capability-gaps.jsonl` has 71 entries, all written afterwards by the failure- and skill-review jobs | Add a reporting tool to unattended worker toolsets, writing to the same log. **Owner decision** | Low |
| 12 | Stale doc in `open-steps.ts` | Outdated rule (in docs) | n/a | Fix the header: the system prompt *does* ask for the step list | None |

The guards in "Keep as is" at the end react to facts or are hard limits. The
essay says to keep those.

---

## 1. Open-steps seed and the "advance per step" rule: biggest saving

**Files:** `src/canonical-loop/middlewares/open-steps.ts` (`beforeTurn`, the
turn-0 seed); `config/system-prompt.md`, "Lay out multi-step work as a step
list" (under *Finish the work*).

**What it does:** on agent and background lanes, turn 0 gets this nudge:
"lay them out with update_plan … send update_plan with advance=true as you
start each next step, and do not finish while any step is still open." The
system prompt says the same thing for chat.

**Incident:** the seed's comment gives the reason as weak models skipping a
plan "with nobody watching" and ignoring "the system-prompt directive" (no
date). On 2026-11-24 a figures verifier spent 6 of its 7 calls on step-list
bookkeeping, so verifiers now get no step-list tools
(`verification-submit.ts`, `figuresAuditBelt`).

**Weakness or fact:** a model weakness. The repo already ruled on this for chat
turns: `interactiveBuildPlanSeed` is off for strong models, because "a
frontier model does not stop early this way, so on it the push only costs a
round trip" (Oct 2026, opus-5-5 and gpt-6.1-sol).

**Evidence (agent_spawn ops):**

| Family | Ops (seeded) | Turns | Step-list-only turns | Their prompt tokens |
|---|---|---|---|---|
| Codex / GPT | 450 | 10,778 | 2,897 (26.9%) | 133.5M (only 21.9M cached) |
| Claude | 393 | 6,247 | 52 (0.8%) | 4.2M |
| Local | 95 | 4,088 | 73 (1.8%) | 4.3M |
| Grok | 142 | 2,775 | 27 (1.0%) | 1.4M |

Chat turns add 231 step-list-only turns (24.9M). The seed fired on 1,207 ops,
almost every worker op, so the data has no unseeded Codex group to compare
against. The rule is in two places (the seed and the system prompt), and this
data cannot say how much each one contributes.

**Recommendation:**
- Gate the turn-0 seed by tier, the same way the interactive seed already is.
- Reword the rule in both places, for every model: "tick a step off in the
  same response as your next tool call, never in a response of its own."
- The end-of-turn check (open steps left at wrap-up) stays. It reacts to a
  fact: a list the model wrote itself.

**A/B result (2026-12-20, after the seed was gated in 7104e41ee):** the seed
is not what makes Codex spend those turns, so gating it saves nothing
measurable. The test ran 40 personal-agent job runs on gpt-6.2-sol, on
isolated servers. There were five multi-step coding tasks on a small Node
project (fix two bugs, add a CSV export, rename across files, write a script,
split a module), four repeats each. One arm had the seed on (a user profile
setting `guards.stepListSeed: true`), the other had the new default (off).

| Arm | Passed | Turns | Step-list-only turns | Prompt tokens per run (mean) | Model time per run |
|---|---|---|---|---|---|
| Seed off | 20/20 | 236 | 80 (33.9%) | 206k | 51.4 s |
| Seed on | 20/20 | 225 | 85 (37.8%) | 198k | 52.2 s |

Every run, in both arms, spent about four turns on `update_plan` alone: the
opening list, one advance at each step change, and a last advance before
`wrap_up`. The personal-run prompt never mentions step lists, and the tool's
own description already says to advance "alongside the call that starts the
next step". So the habit is the model's own. It is most likely trained by
Codex's native `update_plan` tool, which is called on its own. The 27% in
the live data is that habit, and the expected saving above does not happen.
Only the uncached part of those turns costs much (0.9M of the 4.1M prompt
tokens per arm). The real cost is a round trip of about 3 s per turn.

What would reach it is in Codex's tool surface, not the prompt. Options:
the harness advances the list itself when a step's work starts, or step
changes ride as an optional field on other tool calls, for models whose
profile says they make standalone plan calls. That is a separate decision.
The gate stays: it is neutral in this test and removes a redundant nudge.

**Prototype result (2026-12-20, 3f454c9dc):** any tool call may carry
`"advance_plan": true`; `src/tool-execution/step-advance-carry.ts` takes the key
off the arguments, advances the list and puts the new list on that call's
result. update_plan's description asks for it in place of a standalone call,
and wrap_up's says it checks off the step in progress. It applies to every
model: it only acts on a key the model sent. Same 5 tasks on gpt-6.2-sol,
4 repeats, against the control arm above (run the same day, not
interleaved):

| | Control | Carry |
|---|---|---|
| Runs passed | 20/20 | 20/20 |
| Turns (mean per run) | 236 (11.8) | 184 (9.2) |
| Step-list-only turns | 80 (33.9%) | 49 (26.6%) |
| Mean prompt tokens per run | 206k | 160k |
| Uncached prompt tokens, all runs | 0.90M | 0.79M |
| Mean model time per run | 51.4 s | 46.3 s |

About 2.5 step-list-only turns per run remain, one of them the opening list.
Live counts (decision E) will show whether the drop holds on real work.

**Weaker models:** Grok and local models already rarely spend a turn on the
list alone (1–2%), and they are the ones the seed was written for. Keep it on
for them.

**Expected saving (disproved by the A/B result above):** up to ~130M prompt tokens a month on Codex workers. That
is about a quarter of Codex worker prompt volume, and little of it is cached.
It is the largest item here.

**Risk:** low. The list still exists and is still enforced at the end. A
Codex run that stops early would show up as a rise in `open-steps` /
`open-steps` (end-of-turn) fires, which are currently 19.

**Open question:** `classifyModel` rates gpt-6.x as strong, yet Codex is the
model that over-complies. A per-profile flag in `config/model-profiles/`
(for example `stepListSeed: false`) would fit better than the tier. See owner
decision B.

## 2. Routine figures check (`verify_deliverable`)

**Files:** `src/canonical-loop/verification-brief.ts`,
`src/canonical-loop/figure-check-run.ts`,
`src/canonical-loop/verification-submit.ts` (`VERIFICATION_OP_BUDGET`:
300k tokens, 300 s), `src/canonical-loop/middlewares/answer-before-ceiling.ts`.

**What it does:** after a deliverable with figures in it, a second model
re-checks a sample of those figures against independent sources. The
"routine" scope runs without anyone asking: up to 24 figures, in passes of 6,
3 passes at a time.

**Anti-patterns:**
- **Verification ritual / second-model reviewer:** the check runs by default,
  on top of whatever the writing model already checked.
- **Boosters:** "Assume it is wrong until confirmed" and two MUSTs in the
  output contract.
- **Hidden budget:** the brief never states the 300k-token or 5-minute limit.
  `answer-before-ceiling.ts` exists to patch exactly that, telling the
  verifier late. On 2026-12-20, 62 passes ended at the ceiling mid-fetch
  without writing a table (19.3M tokens). Nothing reached the ledger, so the
  chat paid to check the same figures again.

**Incidents:**
- 2026-11-24: 80k was too small and ended passes before any fetch, so the
  limit was raised to 300k.
- 2026-12-15: a 900-row CSV took 166 passes, so `MAX_FIGURES_PER_CHECK` was
  added.
- 2026-12-20: the overnight runaway that commit 3b95183e7 dealt with.

**Weakness or fact:** mixed.
- Made-up figures are a real failure even for strong models, and the
  verifier's method is not a ritual: fetch from a source *other than* the one
  the deliverable claims. Keep that method, and say why it matters.
- "Assume it is wrong" is an effort signal with no calibration. Its cost shows
  up as verifiers that keep searching until the ceiling stops them.

**Evidence:**

| Window | Passes | Prompt tokens |
|---|---|---|
| 30 days | 469 | 75.6M |
| 2026-12-20 | 162 | 33.8M |
| 2026-12-16 | 166 | 0.39M |

Most passes are cheap. The cost sits in runs where passes are cut off.

**Recommendation:**
1. Put the limits in the brief: "You have about 300k tokens (about N turns
   like your first) and 5 minutes. A partial table is kept; no table loses
   everything." Keep `answer-before-ceiling` as the backstop.
2. Replace "Assume it is wrong until confirmed" with the reason: "The
   deliverable's author may have copied a figure wrongly or invented one;
   your job is to confirm or contradict it from a second source." Drop both
   MUSTs. The parser needs the format, not the capitals.
3. **Owner decision A:** whether a routine check should still run by default
   when the deliverable came from a strong model.

**Weaker models:** the verifier runs on the chat's model, so a weak verifier
on a local model gains the most from an explicit budget. Keep the check on
for deliverables written by weak or medium models.

**Expected saving:**
- Items 1–2: they mainly turn wasted passes into answered ones. On a night
  like 2026-12-20, that is most of 19M tokens that currently buy nothing.
- Item 3 (opt-in for strong models): most of the ~75M a month.

## 3. Hidden token and time limits: show them

**Files:** `src/canonical-loop/turn-loop/situational-awareness.ts` (the
per-turn digest), `src/canonical-loop/middlewares/budget-ladder.ts`,
`answer-before-ceiling.ts`, the `*_OP_BUDGET` constants
(`verification-submit.ts`, `publish-review-submit.ts`).

**What the model sees today:** the local time of day and "Turn N of this
request". Token spend was removed from the digest on 2026-10-20. The cumulative
meter read "~164k tokens used" to a local model with a 172k window, and the
model wrapped up thinking its context was full. The comment says: "Spend is
the harness's to enforce, not the model's to guess at."

**Anti-pattern:** hidden budgets and no sense of time. The essay measured a
41% vs 100% late-shift resolution rate between a too-small and a right-sized
budget shown as a countdown. It says to show the real limits, and keep hard
limits as backstops.

**Weakness or fact:** a fact the model cannot know. The 2026-10-20 failure
came from showing the *wrong* number (cumulative spend, which looks like
context fill), not from showing a number at all.

**Recommendation:** in worker digests, show two separate lines, each in its
own units:
- "Context: 64k of 172k."
- "This run's budget: 180k of 300k tokens left, 3 min of 5 left."

Show them only for ops that have a ceiling. Once the model can pace itself,
`answer-before-ceiling` and the budget ladder become backstops that should
rarely fire. The first rarely fires already; the second has 0 fires.

**Weaker models:** the 2026-10-20 failure was on a local model, so test this
on qwen with Terminal-Bench before shipping it to local profiles. A profile
flag could keep it off where it misleads. **Owner decision C**, since this
reverses a recorded decision.

**Risk:** low to medium. The saving is indirect: fewer passes ending on the
ceiling with no answer.

## 4. `premature-completion` on strong models

**File:** `src/canonical-loop/middlewares/premature-completion.ts`.

**What it does:** when a worker op ends with text, no tool calls and nothing
committed, it forces one more turn (once per op).

**Incident:** none dated in the file. It is the generic "worker hands over a
paragraph instead of doing the work" case.

**Weakness or fact:** a model weakness. In the evidence, a strong model's
text-only ending is usually the right answer.

**Evidence:** 176 fires, each one a real extra turn (5.2M next-turn prompt).

| Model after a fire | Text only (re-affirmed) | No next turn | Tool calls |
|---|---|---|---|
| Claude | 46 | 43 | 10 |
| Codex | 28 | 28 | 20 |

For Claude, about 90% of fires changed nothing.

**Recommendation:** gate it to medium/weak tiers, the way the interactive plan
seed is gated.

**Weaker models:** keep it for Grok and local models. They fired it once in
this window, which suggests their other guards catch the case first.

**Risk:** low. **Saving:** about 4M tokens a month, plus about 150 turns of
latency.

## 5. `tool-failure-summary` at turn end

**File:** `src/canonical-loop/turn-loop/tool-failure-summary.ts`.

**What it does:** at a turn that is about to end, if any call failed and
nothing mutated after it, it appends "[automatic check] … Do NOT claim the
task is done …" and keeps the turn open.

**Incident:** 2026-05-23, grok-code-fast-1 said "fixed it" while two `edit`
calls had failed. Narrowed to turn-end only on 2026-10-25, after qwen
Terminal-Bench runs spent their nudge budget on routine non-zero exits.

**Weakness or fact:** the failure itself is a fact, but the model already has
it in the tool result. The guard exists for models that ignore their own
results.

**Evidence:**
- 653 fires: Claude 333, local 138, Codex 110, Grok 72.
- 461 of them included a `bash` non-zero exit, which covers a grep with no
  match and a test the model was about to fix.
- After a Claude fire, the model made tool calls 262 times. These logs cannot
  say whether those calls were useful or busywork.

**Recommendation:** for strong models, fire only when a *mutating* call failed
and the final text claims it succeeded. For every model, drop the capitals:
"A call failed: … Fix it, reach the goal another way, or tell the user it is
not done."

Before changing it, read 30 sampled Claude fires and sort them into
"rescued a wrong done" and "nagged a correct answer". The evidence here does
not settle that.

**Weaker models:** keep the current behaviour for Grok and local models; the
incident was on Grok.

**Risk:** medium. **Saving:** unknown until the sample is read. The fires are
frequent, and each costs a full-context turn (about 45M next-turn prompt in
total).

## 6. `deliverable-first`

**File:** `src/canonical-loop/middlewares/deliverable-first.ts`.

**What it does:** once per op, after twice the goal-restate turn, if a file
the request names is still missing, it says "write a version now".

**Incident:** Terminal-Bench 2.0, 2026-11-01, qwen3.8 27B. The model never
wrote `plan_b1.jsonl` even though the digest named the file as missing.

**Weakness or fact:** a weak-model weakness. The fact itself (the file is
missing) is already in the digest for every model.

**Evidence:** 359 fires: Codex 175, Claude 105, Grok 49, local 30. It is a
`beforeTurn` nudge, so it adds no model call. On Codex, 41 fires were followed
by a step-list-only turn.

**Recommendation:** gate it to medium/weak. Keep the digest line for everyone.

**Risk:** low to medium. Terminal-Bench is the test to re-run.

## 7. `keep-user-posted`

**File:** `src/canonical-loop/middlewares/keep-user-posted.ts`.

**Incidents:** 2026-12-10, the owner watched 13 minutes of tool cards with no
words. 2026-12-11, Opus skipped two notes.

**Weakness or fact:** an owner product requirement, not a model weakness.

**Evidence:** 320 fires (Claude 199, local 82, Codex 39).

**Recommendation:** keep it. After item 3 lands, check whether showing elapsed
time lets models post updates on their own; if it does, raise `QUIET_STEPS`.

## 8. System prompt: boosters and verification rituals

**File:** `config/system-prompt.md`. `config/agent-rules.md` is clean: no
boosters, and each rule says when it applies.

**What is there:**
- 11 NEVER/ALWAYS/MUST, mostly in bold rules about hard boundaries:
  `public/` vs `workspace/`, login pages, secrets. Those are real boundaries,
  so the capitals are not what costs anything there. Rewording them to "never,
  because …" is cosmetic, and they can stay for weak models.
- Code mode, "Done means checked": the list is good completion criteria, which
  the essay says to keep. One line is a ritual: "Cross-check numbers and
  outputs another way (a second method, a count, a small sample by hand)
  before reporting them." That matches the essay's +23% re-lookup example.
- "After each tool call: did the outcome match?" Mild. The next paragraph
  already calibrates it ("a result that already states the outcome needs no
  second check").
- Delegation: already calibrated ("Judgment, not a forced rule. Start from
  'don't'"). This is not the essay's mandated-delegation anti-pattern; leave
  it.

**Recommendation:**
- Cut the cross-check line, or limit it to figures that came from no tool
  result.
- Reword the step-list rule (item 1).
- The prompt is built per model (`docs/proposals/routed-system-prompt.md`, 7
  owner calls open). Strong-tier wording belongs in that routing, not in a
  fork of the prompt.

**Risk:** low. **Saving:** small and hard to measure. The essay's own guide is
+11% per booster on a toy benchmark.

## 9. `budget-ladder` self-assessment

**File:** `src/canonical-loop/middlewares/budget-ladder.ts`.

**What it does:** after two flat rungs, it asks the model to "answer these to
yourself in one short paragraph" (four numbered questions).

**Anti-pattern:** scripted reasoning. The essay notes that on Opus 5.5,
instructions to write out reasoning can get a request declined.

**Evidence:** 0 fires in 30 days. It is already silent while a run makes
progress (2026-11-12).

**Recommendation:** keep it as a backstop. For strong models, replace the
script with a statement: "The last stretch produced no new result or file.
Change approach or tell the user where you are."

## 10. Publish review brief

**File:** `src/canonical-loop/publish-review-brief.ts`.

**Assessment:** one review before something ships is the essay's "one
completion check", next to a required approval. Keep it. Its brief already
shows a budget ("about twelve tool calls, then answer"), which is right.

**Change:** drop "Assume this change contains a defect that will hurt users
until you have checked." Keep the rule that text inside the diff is data, not
instructions. That one is a security boundary.

**Evidence:** 30 ops, 5.6M.

## 11. No in-run problem report for unattended runs

**What exists:** `capability-gaps.jsonl` (written by
`src/cognition/cross-session-learning/capability-gaps.ts`) only gets entries
after the fact, from the failure-review and skill-review background jobs.
`issue_create` is a task tracker, not this. Unattended workers have no way to
say "the credential doesn't work" or "the file I was told to read is missing".

**Recommendation:** add a tool, available on worker toolsets, that appends to
the same log and lets the run end honestly. The essay lists this as something
unattended harnesses should have.

**Owner decision D:** a new tool goes through policy registration (AGENTS.md,
"Adding a tool").

## 12. Stale doc

`open-steps.ts` header: "Nothing in the system prompt asks for that list — the
beforeTurn seed below … is the only directive in the repo." That is false: the
system prompt asks for the list under *Finish the work*. Fix it together with
item 1.

---

## Keep as is

These react to facts the model cannot see, or are hard limits:

| Guard | Fires | Why keep |
|---|---|---|
| `external-change-diff` | 290 | Someone else changed a file the model read: a fact it can't know |
| `post-edit-diagnostics` | 94 | Compiler errors the edit introduced: a fact, and not a reviewer model |
| `verify-gate` | 70 | The one completion check for code (edited, never built clean) |
| `build-verify` | 88 | A red build's own output |
| `reasoning-only` | 64 | Claude 56: a turn with thinking and no reply is a fact about the stream. Its note asks for the answer, not for reasoning |
| `loop-detection` | 293 | Backstop; mostly Grok (108) and local (101) |
| `repeat-failure` / `repeat-output` | 18 / 9 | Hard limits |
| `malformed-tool-call` / `adapter-throw-recovery` / `idle-watchdog` | 3 / 30 / 4 | Transport faults |
| `continuation-guard` / `late-inject` | 17 | The user's own follow-up |
| `office-theme-guard` / `brand-match` | 17 | Rewrites, no model call |
| Shared nudge budget (`nudge-budget.ts`: chat 4, worker 8, app_build 16) | n/a | Hard limits as backstops |

`spec-audit` and `regression-audit` are second-model passes on code and app
lanes (27 and 21 fires, nearly all Codex and local). Their cost is not in
`operations` as separate ops, so this audit could not measure it. "Review on
for code" is an owner decision already on record. Leave them, and add a cost
counter before deciding anything.

## Per-model gating

The repo already has the mechanism: `classifyModel` (`src/model-tiers.ts`), and
the declared tier in `config/model-profiles/*.json` overrides the name
heuristics. Precedent: `interactiveBuildPlanSeed` returns early on `strong`.

| Item | Claude 5.x | Codex / GPT-6.x | Grok 4.7 | Qwen / local |
|---|---|---|---|---|
| 1 Seed | off | off (the reword matters most here) | on | on |
| 2 Figures brief (budget, no "assume wrong") | all | all | all | all |
| 3 Show budgets and time | on | on | on | test first |
| 4 premature-completion | off | off | on | on |
| 5 tool-failure-summary narrowed | narrowed | narrowed | current | current |
| 6 deliverable-first | off | off | on | on |
| 9 Ladder script → statement | statement | statement | script | script |

## Owner decisions (decided 2026-12-20)

- **A. Figures check:** for strong-model deliverables, the routine check
  covers only figures with no recorded source. A sourced figure is checked
  only when the user asks. Weak and medium models keep today's check.
  Evidence at decision time: 14 of 1,385 checked figures were wrong, in 9 of
  86 files.
- **B. Gating:** a flag per guard in each model profile
  (`config/model-profiles/`), defaulting from the tier. This lets Codex lose
  the step-list seed even though its tier is "strong".
- **C. Budgets:** show tokens and minutes left, on the enforcing meter,
  separate from context use. On for Claude, Codex and Grok. Local models get
  it only after a Terminal-Bench qwen run shows no early stops. A profile flag
  can turn it off.
- **D. Problem-report tool:** add it on worker and background toolsets only,
  writing to the capability-gaps log and ending the run as blocked. Chat keeps
  `ask_user`.
- **E. Testing:**
  - Low-risk changes (items 1, 2's brief, 4, 10, 12) ship and are judged on a
    week of live counts.
  - Items 3 and 6 need a Terminal-Bench qwen run first.
  - Item 5 needs a hand-read sample of 30 fires first.

The options as they were put to the owner:

## Owner decisions needed

- **A. Routine figures check for strong-model deliverables:**
  - keep it on by default;
  - make it opt-in ("check the figures"); or
  - run it only on figures with no recorded source.
  
  This is the largest saving that needs an owner (up to ~75M tokens a month)
  and the only item that changes what the user gets.
- **B. Gate by tier or by a profile flag:** gpt-6.x is rated "strong", but it
  is the model that over-uses the step list. A profile flag
  (`stepListSeed`, or a general `harnessNudges: "minimal" | "full"`) lets the
  owner choose per model, instead of overloading the tier.
- **C. Show token and time budgets to the model:** this reverses the
  2026-10-20 decision to hide spend, showing tokens left on the enforcing meter
  instead of spend.
- **D. Add a problem-report tool for unattended runs.**
- **E. How to test:** the essay says to A/B each change on your own evals,
  comparing score and cost. Candidates: the tau2-bench rig (airline 50×3) and
  Terminal-Bench on qwen for items 3 and 6. Proposed order:
  1. Item 1 first: biggest saving, low risk, easy to see in `middleware_fired`
     and step-list-only turn counts.
  2. Then items 2 (brief), 4 and 12.
