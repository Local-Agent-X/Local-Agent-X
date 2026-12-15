# Worker parity

Every worker LAX starts (a chat's `agent_spawn` kinds, the autonomous build's
builders, skeptics, breakers and fixers, `op_submit_async` lanes, scheduled
jobs, LAX's work on its own code) should do what a Claude Code subagent does:
be told what it needs, hold the tools the job needs, run what it claims, land
its work through a check, and report what happened. On 2026-12-13 three gaps
turned up one at a time in one test (a worker's card showed no activity, a
reviewer's stdin probe was refused as a file write, the reviewer had no bar);
this plan is the audit that replaces finding them by accident.

## How the gaps were found

Four read-only audits on 2026-12-13, each over one checklist (the brief,
tools, isolation and landing, verification, the bar, failure handling,
results, cleanup, provider parity, long runs):

- the chat's workers (`src/agents/`, `src/agency/`, `src/server/handler-events.ts`);
- the autonomous build (`src/auto-build/`);
- background and self-edit workers (`src/ops/`, the worker process in
  `src/canonical-loop/process-execution-backend.ts`, `src/server/background-jobs/`,
  `src/autopilot/`, `src/self-edit/`);
- the last 30 days of real runs: 955 agent runs and 1,341 worker ops in
  `~/.lax` (39,969 tool calls ok, 2,283 error, 589 blocked, 46 timed out).

The largest claims were checked against the code and the recorded runs before
they went in, and the plan was then attacked by a separate critic, who checked
twelve claims (eight held) and found the task-list gap's cause was wrong; its
corrections are folded in. A gap marked *latent* is in the code but did not
happen in the last 30 days.

## Gaps, by class

Each class is fixed once, at its owner, for every kind of worker; a fix for
one role with the rest as a follow-up does not close a class.

### A. What a worker is told

1. No structured brief. `agent_spawn` takes free text only
   (`src/agents/tools.ts`); `src/canonical-loop/agent-runner/run.ts` builds the context pack with
   `successCriteria: []` and `constraints: []`. Done-when, what is ruled out
   and the report shape exist only if the chat thinks to write them.
2. The project's own `AGENTS.md` reaches a code chat
   (`build-system-prompt.ts` `projectAgentsMd`) and no worker: not a spawned
   worker, not a build chunk's builder or skeptic.
3. Wrong lines in every worker's rules (`handler-events.ts`
   `buildExecutionRules`): "use python -c one-liners, not read" for any run
   with a worktree, a tool-call cap from `maxIterations` (160 by default),
   browser and login rules for a
   code worker that has no browser. Builders also get secrets, user facts and
   the parent chat's last ten turns; the build reviewers are told `curl` is
   refused when curl to a granted loopback port is allowed.
4. Machine facts are a list of problems (`src/machine-facts/probe.ts`
   probes git, python and gradle; identity appears only when missing). No
   inventory of installed CLIs and SDKs, no ports in use. `op_submit_async`
   workers and scheduled jobs get no OS, shell or machine facts at all.
5. Lessons do not carry: a build's earlier chunks' notes are lost on resume
   (`auto-build/loop/run.ts` starts `outcomes = []`), and only machine
   refusals are shared across projects.

### B. Legitimate work the harness refuses

6. Scratch probes and edits through the shell: 246 refusals of "Use the
   write/edit tools instead" in 30 days, 138 of them throwaway probes. 165
   finished runs, mostly reviewers, report a check they could not run. The
   heredoc case is fixed (2026-12-13); `python -c` / `node -e` probes that
   write a scratch file are not.
7. A refusal's way out names a tool the run does not hold. 42 `rm`
   refusals pointed at `delete_file`, and some runs were then told
   `delete_file` is not available (the audits count 8 to 53 depending on the
   phrasing matched); the same for `tool_search`. The worker kinds were fixed
   for shell refusals on 2026-12-11 (`withShellCompanions`,
   `worker-kits.test.ts`), but not the other guards (fence, egress, approval,
   check-in), not the build's roles, `op_submit_async` lanes, scheduled jobs
   or templates, and not the code brief's own "remove probes with
   delete_file".
8. A worker cannot reach its own dev server: 38 shell calls and 10 browser
   navigations to `127.0.0.1` refused.
9. Missing tools: the code kind has no browser, web search or image view
   (`tool-kits.ts`); build reviewers cannot see a UI (`chunk-runner.ts`
   `REVIEWER_REACH`); `op_submit_async` lanes have no shell or process tools;
   a spawned agent asked to send an email had no `email_send`.

### C. Claims and findings nobody checks

10. A reviewer's finding goes back unchecked: the `review` kind reports
    straight to the chat; a build skeptic's BROKEN sends a chunk back
    without a re-run (`chunk-judge.ts`), and its probe folder is deleted
    before the builder sees it (`skeptic.ts`), so the builder gets prose.
    161 times in 30 days a fix round closed what was found and the next
    review found something else.
11. The pre-merge review never sees the task and cannot run anything
    (`merge-review.ts` passes no task text to a one-shot classifier).
12. A builder's "tests pass" is only checked for npm projects
    (`gate-build-exec.ts` `discoverCommands` reads `package.json` only, though
    `project-kind.ts` knows pytest, cargo and go).
13. A worker's claim that the machine blocked it halts a chunk on its word
    (`gate-done-when.ts` `machineBlocked`).
14. Self-edit never runs the tests (`src/self-edit/sandbox.ts` gates:
    deps, build, bind, smoke, refute, the last fail-open).

### D. Where work lands

15. A code worker on a folder that is not a git repo edits the real folder
    with no gate, review or undo (`handler-events.ts`: no worktree reads as
    merged). The same for `op_submit_async`'s build lane (`work_root` is a
    plain folder).
16. Research and review workers given a repo merge into its branch with no
    gate: only `code` sets `mergeGate` (`worker-kinds.ts`). The review kind
    has no write fence (`writesOnlyUnder` is set only by the build).
17. A build reviewer's shell is not fenced: `filesOnly` fences skip the
    shell check (`worktree-fence.ts`), so a skeptic's `npm install` or
    `git checkout` can change the code it reviews and land in the commit.
18. The merge gate refuses good work: 13 runs in 30 days, none a real
    regression (a base install failing on npm warnings, vitest taking over
    30 minutes or reporting no tests, the review model not answering, a
    reviewer that changed nothing reported as "detached HEAD").
19. A merge conflict is not sent back to the worker that can fix it
    (`mergeWorktree` without `resolveConflicts`); a clean merge of parallel
    chunks that fails tests halts the build (`merged-regate.ts`).
20. Two build workers writing in one folder parked 29 writes for the owner
    in 30 days, against the rule that an autonomous build never waits on the
    owner.
21. Self-edit undo is a hard reset of the last merge
    (`self-edit/rollback.ts`), discarding later commits; worker merges undo
    with a new commit (`merge-undo.ts`).

### E. The worker process

22. *Latent, security.* Settings held in the server's memory do not reach
    the worker process: a scheduled job's browser profile and approval
    profile (`cron-runner.ts`), autopilot's worktree anchor and self-edit
    ceiling (`autopilot/registry.ts`, `resolve-tool.ts`, which fails open).
    Such a run placed in the worker process would browse with the signed-in
    profile and edit outside its worktree. All 9 scheduled jobs of the last
    30 days ran in-process; nothing keeps them there.
23. Of the events a run in this process sends its caller, a worker-process
    run sends only tool starts (fixed 2026-12-13), usage and text: not
    `tool_progress`, `tool_end`, `file_changes`, approvals, review notices.
24. Relay failures: a payload "not plain JSON" failed every call of one run,
    "operation lock is busy", 6 runs died with
    `runtime_reconstruction_failed`, 92 tool calls came back "No result was
    recorded". A worker-process run dies with the server; only cancel and
    approval reach it, not pause.

### F. Limits and failure handling

25. A build's build and test commands are cut at 180 s
    (`gate-build-exec.ts`) and the timeout is charged to the chunk as a hang.
26. Rate limits spend fix rounds: 22 runs exhausted on 429s while parallel
    waves shared one account; a rate-limit failure becomes "failed before a
    report", a push-back.
27. The work check-in stops a run that changes nothing on disk for 72 turns
    (`work-check-in.ts`), reviewers included.
28. Wall clocks of 15 minutes (`op_submit_async`, `runAgent`) and 20
    (scheduled jobs) cut long work; a cancel is reported as "timed out"
    (`handler-events.ts`).
29. Parallel workers start the same app on the same default port.

### G. State and results

30. The task list loses tasks between turns: 553 errors of "No task with id"
    in 227 runs. A worker holds two step-list tools over one store with
    opposite rules: `task_create` adds, `update_plan` with `items` replaces
    the session's whole list (`src/tools/task-tools.ts` `replacePlan`). In
    225 of the 228 runs the critic checked, an `update_plan(items)` came
    after the tasks were made: in `op_agent_spawn_01ee8b287397426b` turn 0
    made `inspect`, `fix`, `verify`, then `update_plan` replaced them. The
    144 `update_plan` calls with `items: []` and `advance` (gap 33) are the
    same two-model confusion. *Latent*: the store is one file for every
    session, rewritten whole with no lock, and a failed parse reads as empty
    and is saved back, wiping every session's tasks.
31. What comes back is thin: a resumed worker's own report is dropped
    (`interrupted-workers.ts`), the wake says the worker's name not its task,
    an awaited op lists 5 changed files.

### H. Cleanup and providers

32. Servers a spawned worker starts outlive it (the build kills them;
    `agent_spawn` does not). Kept `agent/<id>` and self-edit branches are
    never pruned. The boot sweep logged 25,900 "recovery ambiguous" lines for
    folders already gone.
33. Provider differences: the worker path skips the chat's tool shrinking
    for small tiers and Gemini's tool cap (suspected); the build advisor's
    18 s timeout fails every time on a slow local model.

### I. What a Claude Code subagent has that no class above covers

34. The parent checking a worker's result before it says done is a line in
    the prompt (`config/system-prompt.md`), nothing more: past the merge
    gate, a code worker's "tests pass" and a research worker's citations
    reach the user unchecked.
35. A follow-up to a finished worker (`agent_message`, `agent_resume`,
    `agent_redirect`) is untested for keeping the worker's brief and
    context.
36. Parallel readers of one checkout, and a brief with no budget or effort
    field. `system-prompt.md` still says `agent_spawn` "runs a catalog
    agent", against the kinds it now takes.

## Classes across the gaps

- **Who pays for a fault** (13, 18, 25-28): the harness charges the worker
  for a fault of the harness or the machine: a timeout read as a hang, a 429
  as a push-back, a cancel as "timed out", the check-in stopping a reviewer,
  a merge gate's own failure as the branch's. One failure taxonomy decides
  who pays.
- **The probe has no home** (6, 10): a probe can't be written through the
  shell, and the one a skeptic writes is deleted before the builder sees it.
- **Read-only is not enforced on every write path** (16, 17).
- Gap 19 is two cases: the build already resolves conflicts
  (`parallel-waves.ts`); chat workers, self-edit and update-land do not.

## Chunks

In order: the security fail-open first, then the cheap fixes every later
measurement depends on, then what makes workers waste or fake work, then
landing, then the rest. Each chunk ships with tests over every worker kind,
role and lane it touches, and every provider where the model path is
involved.

1. **Worker-process state fails closed** (22). Done 2026-12-13. Wider than
   the audit saw, and partly live: a spawned worker inherits its parent's
   taint, external-ingestion mark, approval profile, browser profile and
   project in this server's memory, and kind workers had run in the worker
   process since 2026-12-12, where all of it reads as empty; a research
   worker from a tainted chat sent past an egress check that thought the
   session clean. Every store of per-session state held only in memory now
   declares itself (`src/session/process-local-state.ts`, eleven stores), a
   run whose session holds any stays in this process with a log line saying
   which, and a completeness test fails on a new store until it declares
   itself or says why the worker process does not need it. An autopilot
   registry that cannot be read refuses the call instead of failing open
   (`resolve-tool.ts`). Carrying the state into the worker process, so these
   runs can use it again, is part of chunk 12.
2. **One step-list model** (30). Done 2026-12-13, not as planned:
   reconciling by wording would have missed the audit's own case, whose
   plan reworded every step it had just made. `update_plan` is now the step
   list's one writer, as a coding subagent has one to-do tool: `task_create`
   and `task_update` are gone, so no id is left to miss; `task_list` and
   `task_get` still read it. Every nudge names `update_plan`, and the
   turn-0 seed fires on it. `items: []` beside `advance` was already an
   advance (2026-12-11). The store is written atomically under a lock the
   server and the worker process both take, and a store that does not parse
   is reported and left as it is, never read as empty and saved over.
3. **Wrong rule lines** (3). Done 2026-12-13. `buildExecutionRules` takes
   the run's tools and says only what is true of it: no tool-call cap (the
   count was a checkpoint cadence the loop never enforced), browser, login
   and form rules only to a run holding the browser, and no "python -c, not
   read" or "save to workspace/" for a run with a work root. The build
   reviewers are told a shell `curl` may reach the app's local port, which
   is what the shell rule allows; a test pins that line to the rule.
4. **Every way out names a held tool** (7). Done 2026-12-13, smaller than
   planned: the seam existed. Every refused result is already checked against
   what the run can call (`canonical-loop/unavailable-tool-hint.ts`), and an
   unbounded run loads a named tool on its first call; since the 12-11 shell
   fix only two misses remained, both from bounded runs (spawned agents, the
   one kind that cannot load by name). `withWayOutTools` (`tool-kits.ts`)
   adds what a run's refusals name, within the families it already uses
   (shell: process tools; writing: delete_file; editing: the edit family,
   the bulk_replace a refused `sed -i` names) and never wider:
   `http_request`, named by the shell's network refusal, stays out, since it
   would give a run web access it was not given. Applied in `agents/invoke.ts`,
   where every bounded run's tools settle; the publish reviewer, the other
   bounded run, reads only and gets none. The check reads only the harness's
   own words: a failed command's output that quotes a tool name is not
   advice.
5. **Who pays for a fault** (13, 18, 25-28). Done 2026-12-13. A refusal a
   worker reports counts only when a call in its run shows it
   (`chunk-review/claimed-refusals.ts`); one none shows goes back to the
   worker. A provider that turns a worker away (rate limit, overload) is
   waited out and the worker goes on, with no fix round spent; only a
   provider still busy after about two hours stops the build, for Resume
   (`loop/model-account.ts`). A build command gets twice what it last took
   here (`chunk-review/command-timings.ts`), and a cut-off is the chunk's
   only when the command used to finish. The work check-in judges only a
   run that edits files (`routing.editsFiles`), so a reader is not stopped
   for leaving the tree as it found it. A stopped run says why it was
   stopped, not "timed out". Gap 18's causes were closed by the merge-gate
   commits of 2026-12-13 (install, no results, blame by attribution,
   detached HEAD, a review that could not run kept as unreviewed). The wall
   clocks of gap 28 are chunk 13's.
6. **A run's own scratch** (6, 8, 17). In progress 2026-12-13. Owner
   rulings: a worker's shell runs where the owner's chat's does, an
   unconfined host included, under every other gate (API runs keep the
   acknowledgement; `sandbox/index.ts`); review and research workers never
   change a repo and work in a scratch of their own, as the coding agents
   this plan measures against do. Done: a build reviewer leaves the code it
   reviews as it found it (`auto-build/agents/reviewer-leaves-tree.ts`: the
   tree is recorded before the review and put back after it). Gap 8 shows
   no worker refusal since 2026-12-11. Left: the scratch folder itself, and
   the probes that write through the shell (gap 6). The invariants:
   - the scratch is a path the harness grants, checked by
     `evaluateFileAccess`, outside the work root and never in the merge
     diff; the shell's write guard is not loosened by guessing what a
     command writes;
   - loopback reaches only ports the run's own `process_start` opened
     (`loopback-grant.ts`), never LAX's own or reserved ports;
   - `rm` reaches only the scratch; `workspace/` rules are unchanged;
   - a build reviewer's shell is fenced in the same chunk (gap 17), so
     reviewers keep a place to run probes when their shell stops reaching
     the code.
7. **Findings are checked** (10, 11, 13). Partly done 2026-12-13. A build
   skeptic's break names its probe, and the run must hold that call, made
   and answered (`chunk-review/probe-evidence.ts`); one no call shows reads
   as a review that did not answer, not the chunk's fault, and a shown one
   reaches the builder with the probe's command, output and files. The probe
   is checked in the run's record rather than run again: it is the model's
   command, and a model-written command goes through the tool pipeline's
   gates. The pre-merge review is told the task (`regression-audit.ts`).
   Gap 13 landed in chunk 5. Left: a `review` worker's findings still reach
   the chat unchecked, the pre-merge review still cannot run anything, and
   a UI finding waits on chunk 11's tools.
8. **One brief** (1, 2, 4, 5, 36): one owner builds every worker's brief
   from fields (goal, done-when, ruled out, report shape, budget, effort),
   the project's `AGENTS.md`, machine facts with an inventory, and lessons
   carried across resume and projects. Every role and lane reads it.
   Partly done 2026-12-13: `agent_spawn` takes `done_when`, `ruled_out` and
   `report` beside the task (`agents/worker-brief.ts`); every worker with a
   folder reads the project's `AGENTS.md` (`agency/agent-workspace.ts`); a
   build's landed chunks' notes are kept in its state and brief the chunks
   after a resume (`failure-recovery.ts` `recordChunkNotes`); the prompt's
   `agent_spawn` line names the kinds. Left: machine facts as an inventory,
   lessons across projects, budget and effort in the brief.
9. **Every project's tests run** (12, 14): commands from `project-kind.ts`
   for every language; the time limit comes from the project's last run.
   Self-edit runs the tests against a baseline. Done 2026-12-13: the build
   gate runs a Python, Go or Rust project's tests by the runner the merge
   gate finds (`gate-build-exec.ts`, `program-argv.ts` `testRunnerArgv`);
   the limit is the learned one from chunk 5; self-edit runs the merge
   gate's tests-against-base before it merges (`self-edit/sandbox.ts`).
10. **Every write lands through the gate** (15, 16, 19, 21, 20): a folder
    that is not a repo is copied to a scratch repo and lands back through
    the gate (no `.git` in the user's folder, no question to the owner);
    read-only kinds are enforced on every write path; conflicts go back to
    the worker; self-edit undo is a new commit; parallel writers in one
    folder are kept apart.
    Partly done 2026-12-13: a review, research or read-only worker sent to
    a repo reads it in place and its file tools write only a scratch of its
    own outside it, with no worktree and nothing merged
    (`agency/agent-workspace.ts` `readerWorkspace`, owner's ruling); a
    conflicted merge goes back once to the worker, which settles it in its
    kept folder, and the gate checks the branch again
    (`server/handler-events.ts`, `mergeWorktree` `keepOnConflict`);
    self_edit's merge is in the worker-merge ledger and its undo is a new
    commit (`self-edit/rollback.ts`). Left: a plain folder through the gate
    (built, waiting on the owner: whether work no check verified lands in
    a folder with no tests), op lanes' read-only fence, parallel build
    writers, and a clean merge of parallel chunks that fails its tests.

Done 2026-12-14 (gap 15, owner decision 5, "land it like claude code"): a
code worker on a plain folder works in a worktree of a mirror repo of LAX's
own (`agency/folder-repo.ts`), goes through the same review and tests, and
its merged files are copied back, never over an edit the owner made
meanwhile. Work no check could settle lands with a note saying so; work a
check faulted stays on its branch in the mirror. A folder merge offers no
undo: reverting the mirror would not take the files back out.
11. **Tools per kind** (9). Partly done 2026-12-13: a code worker holds web search,
    page reads and images, and loads the browser; a build's reviewers hold
    the browser and images; every worker run (`jobRun`) browses as its own
    session on a fresh profile of its own, wiped when it ends
    (`browser/worker-run-browser.ts`, owner's ruling), never on the owner's
    signed-in browser it used to inherit. Left: `op_submit_async` lanes'
    shell and process tools, and `email_send` for an agent asked to send.
12. **Worker-process events and relay** (23, 24): every event the caller
    gets in this process reaches it from the worker process; the relay
    failures are pinned. Partly done 2026-12-13: a worker-process run's caller gets
    every event the tool side sends (start, progress, end, file changes,
    approvals, review and delete notices) from its relayed session events
    (`canonical-loop/agent-runner/relayed-tool-events.ts`), in place of the
    tool-start-only bridge. Left: gap 24's relay failures, each to be
    traced to its cause, and pause and server-restart survival for a
    worker-process run.
13. **Limits** (28, 29): no wall clock cuts a worker that is working (see
    the spend decision below); ports are handed out and granted. Partly done
    2026-12-14 (gap 28, owner decision 4, "Claude parity"): no clock on a
    worker unless its caller names one. op_submit_async's 15-minute default
    and a scheduled job's 20 are gone (spawned agents already had none), a
    scheduled job waits for its sub-agents until they end, and the
    no-progress memory a wide spin could fool grew from 256 results to
    8192 (`agent-guards/loop-progress.ts` NOVELTY_MEMORY). A worker stops
    when it finishes, is stopped, or is found stuck (the work check-in for
    workers that edit files, dry checkpoints and the cycle detector for
    every one). No spend cap. Gap 29 done the same day: freeing a port
    (`process_restart`, `tools/dev-server-readiness.ts` reclaimPort) never
    kills a process another chat or worker started; the asker is told the
    port is held and uses another, as a Claude Code worker meeting a busy
    port does.
14. **The parent checks, follow-ups, results** (31, 34, 35): the harness
    checks a worker's claims before the chat repeats them; follow-ups keep
    the worker's brief; what comes back is whole. Partly done 2026-12-13
    (gap 31): a resumed worker's own report reaches its chat
    (`agency/interrupted-workers.ts`), the wake names a worker by its task
    (`handler-completion.ts` `wakeTaskOf`), and an op's result names up to
    40 changed files (`ops/files-changed-list.ts`). Left: gap 34 (the
    harness checks a worker's claims, a research worker's citations among
    them, before the chat repeats them) and gap 35 (follow-ups tested for
    keeping the brief). Both done 2026-12-14. Gap 34: a code worker's
    test claim is the merge gate's own run; a research worker's report
    reaches the chat with each cited link checked against what the run took
    in, and a link found nowhere is named as unsourced
    (`agents/citation-check.ts`); the rest stays the chat's to verify, as
    in Claude Code. Gap 35: `agent_message` to a finished worker goes on in
    the same conversation, as a Claude Code worker's does: same kind,
    folder and kept branch, the message its next turn
    (`agents/worker-follow-up.ts`).
15. **Cleanup and providers** (32, 33), then worker-kinds chunk 6, the
    cross-provider eval, which measures the result. Gap 32 done 2026-12-14: a
    spawned worker's background programs end with its run, except one it
    was told to keep running (`tools/process-session.ts` endRunPrograms);
    the boot sweep's "ambiguous" flood was fixed by 3603521e2; kept
    `agent/<id>` branches hold unmerged work and are not pruned, as Claude
    Code does not prune kept worktrees. Gap 33: the worker kits (19 tools
    at most, plus tool_search) fit Gemini's 21; tier shrinking for workers
    waits on the qwen 4 eval's evidence; build judgments on local models
    (advisor, chunk review, scenario judge, step planner) stream, and are
    stopped for a fact, not a clock: no first token in 30 s, counted once
    the model is loaded and free; no new token for 25 s; a 2-minute
    ceiling (`llm-dispatch/stream-liveness.ts`). They wait for a busy or
    cold model instead of skipping; hosted providers keep their limits
    (`JUDGMENT_STREAMS`, one row per provider). Thinking stays off: no
    local runtime caps reasoning tokens. A chunk review whose judgment
    gave no answer says so on the chunk's record.

16. **Hybrid build mode** (owner's design, 2026-12-14; not started). One
    build system that knows where each job runs, never a second one.
    - At build start the owner picks the boss model and the worker model
      for the project (e.g. Opus boss, local workers); the choice is kept
      with the project until changed, and a change applies from the next
      chunk. A paused build resumes with the same choice.
      Done 2026-12-14 (16d): `run_build_plan` takes `boss_model` and
      `worker_model` (`provider/model`), kept beside the project in
      `.lax-build-models.json` (an engine file: out of commits and sync)
      and read again at each chunk and each judgment. Workers spawn on the
      worker model; the advisor, chunk review, scenario judge and step
      planner run on the boss through `classifiers/judgment-provider-scope.ts`,
      which the build opens around its loop. A private chat's build with a
      cloud model is refused before it starts; a cloud boss of local workers
      gets the notice below in the build's first message. A judgment on a
      cloud boss that gets no answer back (an error, an empty reply, a
      timeout, its breaker open; an answer that will not parse was an
      answer) has the build send the boss one line; when that gets none
      either, the build pauses with the model named on its card, and
      Resume goes on from there. A chunk built in a worktree reads the
      choice from the build's own project, never the worktree, which holds
      no engine files.
    - Cloud jobs run side by side. Local jobs queue for the GPU, one at a
      time, or two when the card has room for two slots of the loaded
      model, on one loaded model so nothing unloads.
    - The owner's chat during a build gets its own Ollama slot when the card
      has room for a second context, else goes next in line; the build
      starts no new worker call while chat waits, chat says it is waiting,
      and a worker's call is never cut (owner, 2026-12-14). LAX checks the
      room itself (context-sizing's KV bytes per token for both contexts,
      plus other programs on the card), never the owner. Ollama's slot
      count is fixed when it starts (`OLLAMA_NUM_PARALLEL`) and LAX does not
      start it: LAX reads what it runs with, and when a second slot would
      fit says so once with the one setting to change; restarting Ollama
      itself only on the owner's yes.
      Done 2026-12-14 (16e): every call to a model on this machine takes
      one of its GPU's slots (`local-runtimes/gpu-slots.ts`) for as long as
      it runs: chat and worker turns at the request (`stream-once.ts`),
      judgments and other one-shot calls in dispatch (`llm-dispatch/local-slot.ts`,
      the wait counted against the call's own budget). Who is calling is the
      op's lane, opened at launch; a build's loop runs as work. With one
      slot a waiting chat is served before any waiting work call; with two
      or more, work uses all but one. The chat no longer takes the GPU lock
      for its whole turn; local build jobs hold it, one at a time or two
      when the runtime has slots for two beside the chat's
      (`setResourceSeats`). The slot count is read from the runtime
      (`local-runtime-slots.ts`, a row per runtime): Ollama from
      `OLLAMA_NUM_PARALLEL` in the shared environment, else its default of
      one; LM Studio from the loaded instance's `config.parallel`; llama.cpp
      from `/props` `total_slots`; vLLM and others, one. A chat that waits
      says "Waiting for the build's current model call to finish". At
      build start, when a second context of the loaded Ollama model fits
      beside what every program holds on the card, measured, the build's
      first message says so once with `OLLAMA_NUM_PARALLEL=2`
      (`second-slot-advice.ts`). A build judgment on an LM Studio model it
      has not loaded loads it with a one-token request first (its own JIT
      load, so its idle timer still applies).
    - In hybrid the judgments (advisor, chunk review, scenario judge, step
      planner) go to the cloud boss, never the GPU. A cloud outage pauses
      the build and says so; nothing falls back silently.
    - The local model stays loaded (keep_alive held) only while a build is
      running, and is let go when it ends, pauses or halts. Chat keeps
      today's idle timer.
      Done 2026-12-14 (16c): `residency.ts` holds the local models a
      running build calls (noted where a turn resolves its local target),
      re-touching each every 4 minutes on its own wire, an empty
      /api/generate on Ollama and a one-token request on LM Studio, until
      the last build's loop ends (pause, halt and crash included). A chat
      model switch no longer unloads a model a build is using.
    - Context: LAX sets num_ctx on both paths. The chat/worker path finds a
      silently truncated prompt after the fact only when the window was
      measured; the one-shot path (judgments) loads at 16,384 tokens or the
      chat's size and never checks the fit. Both check the prompt against
      the loaded window before sending, and a prompt that does not fit is
      refused with the reason, never cut.
      Done 2026-12-14 (16b), as the runtime's own count after the call
      rather than a count before it: no local runtime LAX supports gives a
      token count for a prompt before it runs, and an estimate would be a
      guess. Ollama's `prompt_eval_count` over the window it was sent, or an
      OpenAI-compatible runtime's `usage.prompt_tokens`, discards the
      answer to a cut prompt with the numbers in the log; LM Studio refuses
      an oversized prompt itself (HTTP 400). The chat and worker path keeps
      its preflight on a measured window.
    - Local workers get a smaller kit, chosen from the cross-provider eval;
      read, edit, write and the shell are never dropped.
      Decided 2026-12-14 (16g), from the eval: no smaller kit. qwen4
      workers built the project with the full builder kit (23 tools, about
      6k tokens of descriptions) and scored 4/4; the six tools they never
      called come to about 1.6k tokens, under 2% of the 840k input tokens a
      local build sent, and four of them would come back through
      `withWayOutTools` or a delete's undo pair. Shrinking it would trade
      tools a harder project may need for a saving the GPU does not notice.
      Revisit if a smaller model (under 16k context) joins the local tiers.
    - A chunk a local worker failed twice goes to a cloud worker only when
      the owner turned that on for the project (off by default).
      Done 2026-12-14 (16f): `run_build_plan`'s `handoff_model` (a cloud
      `provider/model`, `off` to clear) is kept with the project beside
      the boss and worker. A fix round after the chunk's second failed
      review spawns its worker on it, when the worker is a model on this
      machine, and the build says so on the chunk's line. A private chat's
      build refuses a cloud hand-off; the hybrid notice names it.
    - A private session is a hard line on model calls only: no cloud model
      call, ever, at every place a model call picks its provider; no
      fallback, no cloud judgment; if local cannot do it the build stops and
      says so. Web search, http, the browser and other tools stay available
      (owner, 2026-12-14: the point is not sending data to AI companies).
      The machine-wide strict local-only setting (`localOnlyMode`) is
      broader (it also blocks web access, sync, the phone relay) and stays
      as it is. The private line also covers Ollama cloud models (they look
      local), a "local" endpoint on another machine, and work that resumes
      after a restart (the flag is kept with the session and the build).
      Done 2026-12-14 (16a): a chat is made private from its status bar
      ("Make private", one way) or `POST /api/providers/session-private`;
      `session/private-session.ts` marks it, opens its scope around the
      chat turn and every op the scheduler or execution worker runs for it,
      marks the ops it starts, and every model send site refuses first
      (`private-session-sends.test.ts` keeps the list, a new send site fails
      it). Background jobs that read chats (dream, summaries, skill and
      failure review) skip a private one; its end-of-turn memory write runs
      on its local model. Cloud speech and image generation count as model
      calls; web search, http and the browser do not.
    - Hybrid says plainly, at build start, what the boss sees: the spec,
      the plan, worker reports, changed code (chunk review) and screenshots
      (scenario judge).
    - Hybrid joins the cross-provider eval: all-Opus, Opus boss with local
      workers, and all-local, on the same project and held-out scenarios
      (scenarios passed, time, cloud tokens).
      Harness 2026-12-14 (16i): `eval/hybrid-build/run.mjs --config
      cloud|hybrid|local` builds the project on an isolated server from a
      written spec and plan with the configuration's boss and worker, then
      scores the app with one judge for all three. The fixture and its
      scenarios live in the private eval folder (the repo is public).
      First results 2026-12-14 (tip splitter, 3 chunks, 4 scenarios, Opus
      judge): all-cloud 4/4 in 17 build minutes, 153k input / 219k output
      cloud tokens; all-local (qwen4 35B-A3B) 4/4 in 34 minutes, no cloud
      tokens; hybrid 3/4 with one scenario the judge could not drive (a
      number field refused typed letters, since fixed), 57 minutes, 11k / 5k
      cloud tokens in one boss call. Getting there fixed five judge-side
      faults that had failed working apps; each has a test.
    - No spend cap (owner, 2026-12-14): stuck-worker detection covers it.
    - Every point above holds for LM Studio as it does for Ollama (owner,
      2026-12-14: some users prefer it), and for llama.cpp and vLLM where
      their API allows; where one cannot, the code says why and gives the
      nearest honest behavior. A test lists every local runtime kind, so a
      new one fails until it is decided. What differs, from LM Studio's
      docs (2026-12-14):
      - Holding the model: LM Studio unloads a JIT-loaded model after its
        TTL (60 minutes by default; a request's `ttl` field sets it, from
        0.3.9) and never unloads one the user loaded. During a build LAX
        sends a TTL that outlasts the gap between worker calls and lets it
        lapse when the build ends; chat keeps LM Studio's own TTL. A model
        the user loaded is the user's: LAX never unloads it.
      - A prompt cut to fit: LM Studio's docs do not say whether its
        server errors or truncates a prompt over the loaded context, and
        its app has a per-model overflow setting. Measured on this machine
        2026-12-14 (Gemma 4 E4B at 2,048 tokens, a 5,884-token prompt): it
        refuses, never cuts: HTTP 400 `exceed_context_size_error` with both
        counts. Streamed, the same refusal comes back as HTTP 200 with the
        error inside the only chunk, which the one-shot stream reader read
        as an empty answer; it now fails the call with the runtime's words
        (Ollama's in-stream error line too). The count check (16b, done)
        stays on LM Studio's leg as a backstop. It loads a model with
        `parallel: 4` by default.
      - The loaded window and loading: `GET /api/v1/models` lists each
        model's loaded instances with their context length (empty when
        not loaded); `POST /api/v1/models/load` loads with a given
        `context_length`. A build judgment on a cold LM Studio model loads
        it first, as on Ollama, so the first-token window counts the
        answer and not the load.
      - Two slots: LM Studio reports a loaded instance's
        `config.parallel` (the predictions it serves at once) but its API
        cannot set it. LAX reads it for the chat-slot rule, runs the same
        room check, and names the setting in LM Studio when a second slot
        would fit.

## Owner decisions

- Whether a code worker gets the browser, and which profile: the signed-in
  one carries the user's sessions.
- A worker's shell on a machine with no sandbox: today it is refused until
  the owner acknowledges unconfined shell in Settings.
- Whether a `review` or `research` worker may ever change a repo, or only
  its own scratch.
- With no wall clock on working workers, whether a run gets a spend ceiling
  instead, and at what.
