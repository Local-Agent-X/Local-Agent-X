# Every checkout LAX leaves behind has an owner or a fact-based verdict

Status: built 2026-12-13 (chunks 1-5). Where the build differs from the plan below, the "As built" section says so.

## What happened

A cleanup on 2026-12-13 removed 19 merged agent branches, 6 worktree folders
and 9 log files that nothing would ever have removed. Five separate causes:

| Leftover | Who made it | Why nothing removed it |
|---|---|---|
| `lax-phase1-integration`, `lax-phase2-integration`, `lax-scoreboard-run`, `lax-main-tests`, `lax-base-repro` in the home folder | the agent, with `git worktree add` in `bash` / `process_start` (session `chat-mxjkm3vp`) | LAX has no record of a checkout a shell command made. One had `node_modules` as a junction to the real repo's, so a careless recursive delete would have wiped it. |
| 19 merged `agent/*` and `improve/*` branches | agent runs | `reapAppOwnWorktrees` skips **both** `git worktree prune` and the merged-branch delete when the repo has any worktree outside `%TEMP%\lax-worktrees`, which a dev checkout always has (`.claude/worktrees`). Only the prune was ever dangerous. |
| `field-agent-3-verify`, `field-agent-7-…`, `field-agent-8-…` | the agent (a hand-made folder, and two LAX worktrees it detached) | `classifyDirectory` calls anything whose record doesn't match "ambiguous" and keeps it forever without telling anyone. |
| `base-<sha>-<hex>` | the merge gate's base checkout (`merge-gate-run.ts` `onBase`) | No owner record. A crash, or a `worktree remove` that Windows refuses, leaves it, and it reads as "ambiguous". |
| `field-agent-1-…`, `base-eabb3cf024-…` pointing at a deleted `%TEMP%\lax-ws-*\workspace\users-repo` | an isolated LAX server (eval / repro run) | `WORKTREE_BASE` is machine-wide: every LAX process shares it unless `LAX_WORKTREE_BASE` is set, and only the unit suite sets it. `reapWorktreeRemnants` skips any folder with a `.git`, even one pointing at a repo that no longer exists. |

**Root cause.** The rule being broken: everything a run leaves is either recorded with an owner that removes it, or decided by the sweep one item at a time from facts. It breaks five ways:
- Checkouts can be made outside the one door that records them.
- One door (the merge gate's base checkout) doesn't record them.
- The sweep has no verdict for an unrecorded item except "keep forever, silently".
- One whole-repo safety check gates a delete that was never unsafe.
- Separate LAX processes share one folder.

## Canonical-check: EXTEND

- **Area:** sandbox / workspace lifecycle, in the git-worktree part.
- **Owners:**
  - `src/agency/worktree-lifecycle.ts` creates the checkouts (`createWorktree`, `createNamedWorktree`).
  - `src/agency/worktree-recovery.ts` owns the per-worktree ownership record and the startup classifier.
  - `src/agency/worktree-boot-sweep.ts` holds the whole-repo prune and the leftover-folder sweep.
- **Verdict:** an owner record already exists (`OwnershipRecord` v2: pid, process start time, run, branch), and so does a per-item classifier (`live` / `recoverable` / `disposable` / `ambiguous`). The fix extends both. No new module.
- **Forbidden:**
  - A second "cleanup janitor" next to the startup sweep.
  - A second registry of agent-made checkouts.
  - Parsing shell output to adopt the worktrees a command made.

## Blast-radius: COUPLED (one thing to split), the rest REVIEW

- **COUPLED:** `bootSweepSafeForRepo` gates two operations with different risks.
  - `git worktree prune` across the repo can drop the records of sibling worktrees, and git's automatic cleanup then deletes objects. That is the 2026 repo-corruption bug.
  - `git branch -d` on merged `agent/*` branches loses nothing: a merged branch's commits are reachable from the base, and git refuses to delete a branch that's checked out.
  - Split them. The prune stays behind the check; the branch delete always runs.
- **Who else uses them:**
  - `pruneMergedAgentBranches` is also called by `src/auto-build/loop/run.ts:299` (auto-build). It is unchanged.
  - `claimRecoveredWorktree` (auto-build's resume of an interrupted chunk, `carry-over.ts`) reads the `recoverable` verdicts. Chunk 2 changes `ambiguous` only, never `recoverable`.
  - `WORKTREE_BASE` is read in 6 files (`worktree-core`, `-lifecycle`, `-recovery`, `-boot-sweep`, `merge-gate-run`, `workspace/paths.ts`).
- **Tests run before any change** (the baseline): `worktree-git-safety`, `worktree-recovery`, `worktree-boot-sweep`, `worktree-set-aside`, `worktree`, `worktree-leftovers`, `merge-gate-runs`, `auto-build/loop/interrupted-chunk`. All 8 files pass (144 tests).

## Chunks

Each chunk is one commit with its own tests. Chunks 1 to 3 are in `src/agency/`. Chunk 4 adds a tool, and chunk 5 changes which folder separate LAX processes use.

1. **Split the welded check.**
   - `reapAppOwnWorktrees` always deletes merged agent branches.
   - Instead of the whole-repo `git worktree prune`, it drops the git record of each registered worktree under `WORKTREE_BASE` whose folder is gone: that one record, never a sibling's.
   - Test: in a repo with a worktree outside the base, the merged `agent/*` branches go, and the outside worktree stays registered and intact.
2. **The sweep decides every item from facts, and never keeps silently.** For an item with no matching record:
   - Its `.git` points at a repo that no longer exists: there's nothing to recover. Unlink the links inside it, then delete it.
   - It's clean, and HEAD is contained in a branch of its repo (detached included): disposable.
   - It's dirty, or has commits no branch holds: keep it, and report it once as a notice listing the path, the reason and the size, with keep and delete actions. A kept item is reported again only if it changes.
   - A plain file in the base: delete it, because the base belongs to LAX.

   `recoverable` and `live` don't change. Tests: one per fact, plus "a kept item is reported once".
3. **The merge gate's base checkout gets an owner record.** `onBase` registers a detached-checkout record tied to the process, so after a crash its owner reads as dead and chunk 2 disposes of it (clean, at a commit in the repo). Test: kill the gate between add and remove, then the next sweep removes it.
4. **The agent gets a door instead of the shell.** Options:
   - **(recommended)** A `checkout` tool: a throwaway checkout of a ref (detached or on a new branch), with dependencies linked the way worktrees already link them (`worktree-deps.ts`), owned by the chat's run, and removed when the run ends unless the agent keeps it on purpose. `git worktree add` from `bash` / `process_start` is refused with a note naming the tool.
   - Only refuse the shell command and point the agent at `agent_spawn`.

   Either way the refusal sits in the tool layer, so it holds for every provider. Full tool-registration checklist (policy row, tags, audience, docs).
5. **Each LAX process gets its own worktree folder.**
   - When `LAX_DATA_DIR` isn't the default, `WORKTREE_BASE` defaults to a folder inside it. An isolated server's checkouts then live and die with its data dir and never mix with the live app's.
   - `LAX_WORKTREE_BASE` still overrides it.
   - Test: an isolated data dir gives a base inside it; the default gives `%TEMP%\lax-worktrees`.

## How it is checked end to end

- Run an isolated server on its own data dir: spawn two workers, kill the server mid-run, start it again. The sweep must keep the dirty worktree and report it once, dispose of the clean one, and delete the merged branches.
- Run the live boot on this machine. Its log must no longer say "skipping repo-global prune/branch cleanup", and nothing may be "ambiguous" without a notice.
- Run the full suite (in the dev checkout, which has `node_modules`), then the build and the boot check.

## As built

- **Chunk 2:** a kept leftover is reported as an informational inbox notice (`inboxWorktreeKept`, keyed by the folder), without keep and delete buttons: the inbox has no actions outside approvals. The notice says how to drop it. Plain files in the base (logs a shell wrote) are deleted by the leftover sweep.
- **Chunk 3:** no durable record for the merge gate's base checkout. A crashed one is clean and detached at a commit a branch holds, so chunk 2 already removes it. What it lacked was "in use right now". That is an in-process mark (`markCheckoutInUse`) both sweeps respect, which is enough once chunk 5 stops two processes sharing a base.
- **Chunk 4:** the tool is `scratch_checkout`, not `checkout`, which collides with `git checkout`. It is main-chat only: a worker already works in a worktree of its own. It runs `npm ci` from the lockfile, never a link. Removing refuses while it would lose work, by the same rule the sweep uses (`whatRemovingLoses`). The shell's `git worktree add` is refused by rule `git-worktree-add`.
- **Chunk 5:** `<data dir>/worktrees` is classed "data" in `lax-data-catalog.ts`. A worker's worktree was already written without a card in `%TEMP%`, so this moves the folder without widening what the agent may write.

