# Harness worker kinds

Status: in progress, 2026-12-12. Chunks 1, 2, 2b, 3 and 3b built (the kits, the refusal test, agent_spawn by kind, reach, the merge gate, undo/redo).

## Problem

When the chat agent hands work to a worker, it borrows a **team template**
(Coder, Researcher, ...) built for an organization's roster. Those templates
were never designed or maintained as harness workers:

- `agent_spawn` only runs a catalog entry; "inline ad-hoc spawns are not
  supported". The run's tools are the template's **saved copy** in
  `~/.lax/agent-templates.json`, frozen at first run, and a spawn can only
  narrow them.
- Saved copies drift from the code. On the owner's machine, 2026-12-11:
  Researcher has no `web_search`; Worker lacks `delete_file`, `restore_file`,
  `review_changes`, `structural_search`, `bulk_replace`; Manager and CEO lack
  `work_note` / `agent_escalate` / `agent_create`.
- The Coder's code default never had `delete_file` or the process tools, so
  the shell's own refusals ("use delete_file", "use process_start") sent four
  spawned coders to tools they did not hold. Commit 124cc84b4 patched that for
  every run with the shell (`withShellCompanions`), but the cause is the path.

The harness's own workers are fine: the build chunk runners, the self-edit
surgeon and the app builder take kits from `src/tools/tool-kits.ts`
(`CODING_KIT`, `REVIEW_KIT`, `BUILDER_KIT`), fixed in one place with dated
reasons. `op_submit_async` workers get `src/ops/tools/delegated-toolset.ts`,
but off the build lane they are read-only. So there is no harness path for
"code on a branch of this repo", and the chat used the team Coder.

## Proposal

The chat chooses **what kind of job** it delegates; the harness owns **which
tools** that job gets. Team templates go back to teams.

### 1. Worker kinds, one owner

`WORKER_KITS` in `src/tools/tool-kits.ts` defines each kind's tools once,
beside the kits the build workers use:

| Kind | Tools | Workspace | Result |
|---|---|---|---|
| `research` | file read/search, web search/read, write notes | workspace only | report |
| `code` | `CODING_KIT` + process + step list | own worktree, always | merged when the harness's tests show nothing broke, else the branch is kept |
| `review` | `REVIEW_KIT` + process; writes only to a probe folder | the branch under review | verdict with evidence |
| `read-only` | file read/search | as given | report |

Each kind also fixes its prompt (the execution rules in
`server/handler-events.ts`), its turn cap, and its model default: the calling
chat's model unless the call names one.

### 2. One entry

`agent_spawn` takes `kind` as an alternative to `agent`. It already has what
a worker needs: `work_dir` and worktree isolation, `touches` claims, `model`,
and (since 124cc84b4) the wake when the last worker ends. `op_submit_async`'s
read-only lanes fold into `research` / `read-only` in a later step, so there is
one way to delegate.

### 3. Reach without bloat

Every schema is re-sent on every model call, so kits stay small (this matters
most for Qwen 4). A kind lists the tools its job may reach through
`tool_search`, like `BUILD_REACH_TOOLS` does for build workers; each call
still passes the delegated gate. The model never writes its own tool list.

### 4. Refusals only name tools the run holds

A test over every kind: every alternative a refusal names (`delete_file`,
`process_start`, `write`/`edit`, `bulk_replace`) is in every kind that can hit
that refusal. Today `canonical-loop/unavailable-tool-hint.ts` notices the
mismatch at run time and only appends "Not available in this run".

### 5. Team templates stay for teams

- `agent_spawn`'s description sends harness work to `kind`; `agent` is for a
  named agent the user hired or asked for.
- Built-in templates pick up tools their code default gains, recorded per
  template (`defaultToolsSeen`) so a tool the user removed stays removed. This
  replaces the one-off migrations in `agent-store/template-store.ts`.

## Owner decisions (2026-12-11)

1. **A `code` branch merges when the harness's own test run says nothing
   broke; otherwise it is kept and reported.**
   - The harness runs the project's tests on the branch, never the worker's
     claim that they pass.
   - Compared against the base: it merges when no test that passed on the
     base fails on the branch. An absolute "all green" never merges a repo
     whose base is already red (66 failing on LAX's main, 2026-12-11).
   - No test command in the project: no merge; the branch is kept and the
     report says why. Changed 2026-12-22: a project with no tests on the
     branch or on its base merges on the review alone, when the review read
     the change and found nothing, and the report says no test checked it.
     Kept, every part handed out on a new project stayed on a branch for its
     lead to bring in. With the review off the branch is kept as before.
   - The report says what the green covered and what it did not ("214 passed,
     0 newly failing; not checked: how the page looks").
   - LAX's own repo is the live app: work on it keeps the self_edit rules
     (protected files held for the owner).
   Reason: for an owner who cannot read a diff, "you merge" is not a check;
   they press the button. The check has to be the harness's.
2. **Every merge can be undone, and every undo can be redone.**
   - Undo is a `git revert`, never a reset: nothing is deleted, the work
     stays in history and on the worker's branch.
   - Redo reverts the revert, putting the work back as it was. After an undo
     the button becomes Redo, and the merge's history shows both.
   - Undo names what it takes out before it runs ("removes the scoreboard,
     9 files, merged at 9:14; you can redo it"), one confirmation.
   - Undo refuses when later work builds on the change, and says why,
     instead of breaking that work.
3. **Every `code` branch is reviewed by default, before the merge gate.** The
   reviewer is the same model in a fresh session: its value is a read not
   anchored on the writer's reasoning, not a different model (a smaller one
   misses things; a larger one costs on every branch). Another provider is an
   option. It looks for what tests miss: a weakened test, scope creep, the
   wrong approach that passes, a change to the check that judges it. Findings
   go back to the code worker at most twice; then the work is parked with
   notes. The owner can turn review off. Only `code` is reviewed: `research`
   produces a report, whose numbers the existing figures check already
   verifies, and `review` / `read-only` change nothing.
4. **The chat uses a team template only when the user names one;** harness
   work uses kinds.
5. **`research` reaches the web by default,** under the web-access mode that
   already governs egress.

## Chunks

1. Done: `WORKER_KITS` with the four kinds, and `src/tools/worker-kits.test.ts`,
   which reads every string in the shell's refusal sources and fails when one
   names a tool that does not exist (it found `process_stop`) or one a kind
   with the shell neither holds nor declines with a reason. Found on the way:
   a templated run took its tools from the saved template, not from the list
   `agents/invoke.ts` built, so 124cc84b4's shell companions never reached
   one (`runToolNames`, server/handler-events.ts).
2. Done: `agent_spawn` takes `kind` (or `agent`, for an agent the user
   names). Each kind runs as a job run (no team tools) with its kit and its
   own brief (`src/agents/worker-kinds.ts`); a code worker without work_dir is
   refused before anything starts. The system prompt's Delegation section
   sends jobs to kinds. Not done: a turn cap per kind (the loop's progress
   checks already end a stuck run; a cap would also cut off a long one), and
   reach: a spawned run cannot load tools mid-run (tool-augmentation.ts
   bounds the agent lane), so a kind held only its `tools` until chunk 2b.
2b. Done: a kind's run carries its reach on its op (`routing.toolReach`),
   and `canonical-loop/tool-augmentation.ts` admits those tools by tool_search
   or by name, and nothing else; a spawned run with no reach still loads
   nothing. A kind with a reach holds tool_search, and its brief names the
   reach, since tool_search lists every match.
3. Done: the `code` merge gate (decision 1, `src/agency/merge-gate.ts`). A
   code worker's branch, with its base merged in, runs the project's tests
   (vitest, jest, pytest, go, cargo per test; an `npm test` script as one
   result); the base runs them in a checkout of its own, once per commit. The
   branch merges only when no test that was not failing on the base fails on
   it (a worker's own new failing test counts) and no passing test is gone;
   a failing test's file is run again alone, and a test that fails there too
   keeps the branch. One that passes alone is excused only when the base
   fails it under its own whole suite as well, or when a second whole run of
   the branch passes it; otherwise the base is run whole once more as the
   control, and a test it still passes keeps the branch as not settled. A
   passing test counts as gone only when two runs of the base gave it the
   same name (a name that changes from run to run is matched by its place in
   its file), and a passing test the branch skips keeps it. One suite runs
   at a time across workers, and a run's limit is twice the base's last
   whole run, never under an hour; a branch's own run never moves it. A check that could not run for a reason the branch cannot
   have caused (the base's own run, no tests on either side, shell access
   off) keeps the branch as "not checked": that run is reported finished
   with its work unmerged, not failed, since no check faulted it. A branch
   whose own run gives no results where its base's gives some, or that has
   no tests where its base has them, may have caused that and is kept as a
   failed run; the base's whole run is what says so, and a runner that gives
   no results there either is "no tests on either side". That case alone
   merges once the review has passed the change
   (`merge-review.ts` `checkCodeMerge`). The result names what ran, how long it took and what it did not
   cover. Open: a code worker
   whose work_dir is not a git repository edits in place, with no branch to
   gate.
3b. Done: undo/redo of a merge (decision 2). Every worker merge is recorded
   (`src/agency/merge-ledger.ts`: the commit the base was on, the one it
   moved to, the files). Undo is a new commit putting those files back as they
   were; redo is another putting them back as merged (`merge-undo.ts`). Both
   are refused, with the reason, when later work changed one of those files,
   when the base no longer holds the merge, or when a checkout of it has
   edits to them. The step is offered on the worker's card and in Settings →
   Worker merges; its confirmation names the work, the file count, the time
   and the files. The chat's result tells it the owner can undo the merge.
3c. Done: review by default (decision 3, `src/agency/merge-review.ts`).
   Before the test gate, the regression auditor (the in-turn gate's reviewer,
   the same model unless Settings names a second opinion) reads the worker's
   whole branch diff against its base, with its conversation hidden; a change
   bigger than one audit is read in parts, by file, then hunk, then line, and
   one too big for 24 parts is kept for the owner. Findings go back to the
   same worker run, with its history, at most twice; findings left after
   that, or a review that cannot run, keep the branch with the reason. The
   tests then run on the change as the review left it, and both notes lead
   the merge report. Settings → Security → Autonomy → Review workers' code
   (`workerCodeReview`, the owner's; on by default) turns it off; the tests
   run either way.
4. Done: built-in template tool refresh (section 5,
   `src/agent-store/template-tool-refresh.ts`). Each built-in records the
   default tools it has seen (`defaultToolsSeen`); at load, a default tool it
   has not seen is added and a seen tool the default dropped is removed, so a
   tool the user removed stays removed and one they added stays. A template
   saved before the record gets every default tool it lacks once, as the
   one-off migrations did. The two tool migrations (`list_directory` → `glob`,
   the worker's Office tools) are gone; the prompt, model and strategy
   migrations are not about tools and stay.
5. Done: `op_submit_async`'s read-only lanes (interactive, background, and a
   build lane with no work root) run as the `research` kind
   (`ops/tools/delegated-toolset.ts`): its kit and the step list, resolved as
   a kind's job run is, its reach loadable by tool_search, minus what a worker
   with no work root may not hold. Before, they took the whole spawned-agent
   audience minus a denylist: a worker its lane called read-only held
   email, chat sends, `setting`, `browser` and memory writes, and could load
   nearly anything else by tool_search. The research kit gained the image
   viewer and memory search, which those workers used. A build worker with a
   work root is unchanged; folding it into `code` is not part of this.
6. Eval: rerun Primal's Phase 1 brief (four coders on branches) on Claude,
   Codex, Grok and Qwen 4; pass = no blocked self-cleanup, the chat wakes
   once, branches reported, no false merge.
