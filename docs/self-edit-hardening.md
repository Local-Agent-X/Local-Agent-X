# self_edit hardening — plan + status

Goal: a `self_edit` (the in-app agent rewriting LAX's own source) must never be
able to brick the running app. The sandbox isolates *source* but historically
leaked through *dependencies*, *probe state*, *shallow gates*, and
*un-revalidated merges*. This tracks the full hardening pass.

Origin: an 11-issue audit of the self_edit path. Issue #1 in that audit (the
junction-teardown traversal fix) shipped before this pass. The remaining 10 are
tracked below as two passes.

> **✅ RESOLVED (2026-05-31):** the bind-gate failure ("did not bind within 60s")
> was a self-inflicted regression — the Pass 2 #11 orphan sweep unlinked the
> probe's own worktree `node_modules` mid-boot. Fixed in `524dbcd6`; bind+smoke
> verified green. Full write-up in the **"RESOLVED: bind gate"** section at the
> bottom.

## Gate order (current, after Pass 2 + tiering)

```
tier-gate(developer_mode required; no exemption)
  → fingerprint-parent-deps → spawnClaude[scrubbed env] → verify-parent-deps(restore+abort if mutated)
  → deps → build → bind → smoke → security-scope(HOLD if security/auth/policy touched)
  → exfil-scan(HOLD if secret-shaped content staged in diff)
  → refute(HOLD if a strict majority of independent LLM skeptics reject the merge diff; fail-open on classifier outage)
  → merge → re-gate(rebuild merged main) → record(boot-pending)
  → [next boot] confirmMergeBoot on bind / revertPendingMergeIfCrashed on crash
```

**Tier gate (2026-06-11):** `self_edit` is developer-mode-only. Default
installs route customization to extension surfaces — connector manifests in
`<data dir>/connectors/` (served by `src/routes/connector-proxy.ts`),
workspace apps, settings — which survive platform updates untouched. The
`developer_mode` setting is `protected` (user-owned; the agent can't flip it),
and turning it on means the install carries local commits that platform
updates must merge with.

**No exemptions (2026-10-02):** the `_unsafe` emergency-rescue hatch, which
skipped the tier gate and every sandbox gate and wrote straight into the live
repo, is removed along with its pre-edit snapshot (`recordUnsafeEdit`) and the
lock force-steal it used. Nothing in the product set it, and the dispatcher
never stopped a model from sending it: `resolve-tool.ts` now drops every
`_`-prefixed argument a model supplies before the server stamps its own.
`autopilot_start` (tool and `POST /api/autopilot/start`) is developer-mode-only
too, since its rounds edit and build this install's source.

**Turning developer_mode off stops autopilot (2026-10-02):** the setting is
not only checked at start. The loop (`src/autopilot/loop.ts`) re-reads it
before each round, when the round's agent returns (nothing from that round is
validated or committed) and before committing a round that passed validation.
Both paths that write the setting (the Settings route and the `setting` tool)
call `haltAutopilotsIfDeveloperModeOff()` right after the write, which cancels
the round in flight through its canonical op's abort signal, so the agent stops
editing the worktree then rather than when the round would have ended. The run
ends in state `developer-mode-off` (op cancelled, no end-of-shift boot proof,
which would boot the branch's code); rounds already committed stay on the
autopilot branch, which never auto-merges.

**CLI app builds need developer_mode (2026-10-02):** `build_app`'s
`cli-subprocess` strategy hands the build to the codex or claude CLI on the
host with its approvals bypassed and shell enabled, outside the cage: the same
reach over the machine self_edit has. The app-builder template picks the
strategy, and a template is a file the agent can change, so the template alone
never unlocks it. `cliBuildDeveloperModeRefusal` (`src/tools/build-app-cli-gate.ts`)
refuses the build while developer_mode is off, in `build_app` before any model
call and again in the app-build adapter right before it spawns the CLI, since a
build queued while the setting was on can be leased after it was turned off (a
queue wait, a retry, a restore after restart). It refuses rather than quietly
building in-canonical: the template says CLI, so the user decides. Builds on
the default in-canonical strategy run inside LAX's own tool pipeline and need
no developer_mode.

**Updates ride the same gates (2026-06-11):** `src/update-pipeline.ts` runs
platform updates (git fetch+merge in a worktree, or the OTA extracted tarball)
through the same deps/build/bind/smoke gates and the same `recordMerge`
boot-crash auto-revert before anything lands on the live install. One
validation contract for every mutation of the source tree; the old raw
`git pull --ff-only` and blind tarball copy are gone.

The subprocess is spawned with a **scrubbed env** (Pass 4) so it can't inherit
the user's credentials — and the gates that later EXECUTE its output (`gateBuild`,
the `gateBind` probe) run scrubbed too, so it can't exfil via written code
either. Its output is secret-redacted before it reaches chat/logs.

Both the sandbox path and the autopilot bypass path acquire the same
machine-wide global lock before touching the shared tree (Pass 2, #9); the lock
is atomic (Pass 3, #4) and nothing can steal a live owner's claim.

Key files:
- `src/self-edit/sandbox.ts` — orchestrates the gate flow + merge + re-gate
- `src/self-edit/sandbox-gates.ts` — gateDeps / gateBuild / gateBind / gateSmoke
- `src/self-edit/smoke-suite.ts` — broad endpoint assertions for the smoke gate
- `src/self-edit/rollback.ts` — merge record + revertLastMerge + boot notice
- `src/self-edit/refute-merge.ts` — refutation gate: independent LLM skeptics vote on the merge diff before merge
- `src/self-edit/global-lock.ts` — machine-wide PID-file lock shared by sandbox + bypass (#9)
- `src/agency/worktree.ts` — junctions, isolateNodeModules, security-scope matcher, orphan sweep, git/build primitives
- `src/self-edit/tool.ts` — entrypoint; tier gate (developer_mode); sandbox vs autopilot bypass (_cwd) routing; bypass lock
- `src/update-pipeline.ts` — platform updates through the same gates (git worktree merge + OTA extract validation)
- `src/self-edit/bypass-runner.ts` — autopilot bypass path (no gates)
- `src/self-edit/child-env.ts` — confidentiality scrub of the `claude -p` child env (Pass 4, M1)
- `src/self-edit/exfil-scan.ts` — staged-secret tripwire on the produced diff (Pass 4, M4)
- `src/desktop-contract/child-env-policy.ts` — shared child-env policy data (allowlist + credential-deny tables); canonical for env scrubbing across MCP + self_edit
- `src/autopilot/validate.ts` + `loop.ts` — autopilot's own per-round validation
- `src/autopilot/boot-proof.ts` — end-of-shift bind+smoke boot proof for the run summary (#3)
- `src/startup-integrity.ts` — boot integrity check + warn-only probe mode

## Pass 1 — SHIPPED (issues #1-dep, #2, #4, #5, #6, #8, partial #7)

- **Deps isolation (lazy hybrid)** — `gateDeps` (gate 0). If the worktree diff
  touches `package.json`/`package-lock.json`, drop the shared `node_modules`
  junction (`isolateNodeModules`) and run a real isolated `npm ci`; a failing
  install blocks the merge. No dep change → junction stays (fast path). The
  subprocess is instructed (in `prompt.ts`) NOT to run installs itself.
- **Probe hardening** — `gateBind` boots the probe against a disposable
  `LAX_DATA_DIR` (mkdtemp) with the parent token via `LAX_AUTH_TOKEN`; real
  SQLite/memory/secrets untouched. Integrity downgraded from full skip
  (`LAX_SKIP_INTEGRITY`) to logged warning (`LAX_INTEGRITY_WARN_ONLY`). Temp
  dir removed in the sandbox `finally`.
- **Smoke depth** — the chat ping passes only when the scripted model's reply
  comes back through the chat route; after it, `runSmokeAssertions` requires
  `/api/health`, `/api/tools/stats`, `/api/sessions` to each return 200.
- **Merge re-gate + rollback** — capture pre-merge base SHA, rebuild the merged
  main tree, auto-revert the merge if that build fails. Persist
  `{preSha,postSha,baseBranch,repoRoot,files,ts}` to
  `~/.lax/last-self-edit-merge.json`; `revertLastMerge()` is the manual hatch;
  `surfaceUnacknowledgedMerge()` logs a one-time boot notice.

Tests: `test/worktree-deps.test.ts`, `test/self-edit-rollback.test.ts`.
Verified: `npm run build` clean; both new suites green.

## Pass 2 — SHIPPED (issues #9, #3, #10, #11)

- **Chunk 5 — Bypass safety (#9 + #3).**
  - *#9 shared-deps race:* extracted the machine-wide PID-file lock out of
    `self-edit/sandbox.ts` into `src/self-edit/global-lock.ts` (one source of
    truth). The bypass path (`tool.ts`) now acquires it too, so an autopilot
    (`_cwd`) self_edit and a chat `_unsafe` self_edit can no longer build into
    the shared `node_modules` concurrently.
  - *#3 autopilot boot proof:* `src/autopilot/boot-proof.ts` runs a bind+smoke
    pass once at end-of-shift (reusing `gateBind`/`gateSmoke`) when the run
    ended naturally and ≥1 round committed; the verdict is threaded into the
    run summary (`summary.ts` renders a `Boot proof:` line). Autopilot still
    never auto-merges to main — this is a human-merge signal. `_unsafe` stays
    gateless but now logs loudly + snapshots the pre-edit SHA (`recordUnsafeEdit`).
- **Chunk 6 — Security diff-scope gate (#10).** `securitySensitiveChangedFiles`
  (worktree.ts) + a hold in `self-edit/sandbox.ts` before `mergeWorktree`: if
  the worktree merge delta touches any path in `config/protected-files.json`
  (the engine-core + safety-layer manifest the `edit`/`write` tools also
  refuse — security, tool-policy, auth, the self-edit/worktree pipeline
  itself, config, secrets, and the rest of the boot-critical core), the merge
  is HELD (`heldForReview`), the branch preserved, and the result prints the
  exact `git diff`/`git merge` commands for a human. A merge delta that
  changes this repo's own checks (`src/agency/loosened-checks.ts`: a lint,
  type-check, test or CI config, a suppressing comment, a raised ratchet
  entry) is held the same way.
- **Chunk 7 — Orphan junction boot sweep (#11).** `sweepOrphanWorktreeJunctions`
  (worktree.ts) unlinks junctions in every `%TEMP%/lax-worktrees/*` orphan,
  removes the now-safe dir, then `git worktree prune` — wired into
  `src/index.ts`, deferred ~5s after `startServer` (guarded by
  `LAX_SELF_EDIT_PROBE`) so its FS walk never blocks port-binding.

Tests: `test/worktree-deps.test.ts` (+4 for `securitySensitiveChangedFiles`),
`test/self-edit-rollback.test.ts`. Verified: `npm run build` clean; both
suites green (12 tests). Shipped on branch `chore/self-edit-hardening-pass2`.

## Pass 3 — SHIPPED (the deferred residuals + sweep/lock hardening)

- **#1 — Broken-boot auto-revert (the runtime half).** The post-merge re-gate
  only proved the merged tree builds, not boots. Added a boot-success marker:
  `recordMerge` starts boot-pending; the server `listen` callback calls
  `confirmMergeBoot()` on bind; at boot `revertPendingMergeIfCrashed()` (in
  `index.ts`, before `startServer`) auto-reverts + rebuilds a merge that a prior
  boot loaded but never confirmed. Good merges cost 0 extra boots; a broken
  merge self-heals after one failed boot. Limit: import-time crashes can still
  precede the guard — the re-gate build is the first defense.
- **#2 — Mid-run parent corruption.** `src/self-edit/parent-deps-guard.ts`
  fingerprints the parent `node_modules` (count + .package-lock.json/typescript/
  @arikernel/@esbuild sentinels) before the subprocess and after; on mismatch it
  restores via `npm ci` and aborts. Enforces "parent node_modules unchanged
  across the run."
- **#3 — Orphan sweep robustness.** `sweepOrphanWorktreeJunctions` now unlinks
  EVERY shallow reparse point (`scanReparsePoints` + `unlinkReparsePoint`), not
  just hardcoded node_modules, and refuses the recursive delete if any remains.
- **#4 — Global lock.** Atomic exclusive create (`wx`) closes the check-then-
  write race; `_unsafe` rescue can force-steal a live lock; release is
  ownership-aware.

Tests: `self-edit-rollback` (+ boot-marker), `self-edit-global-lock`,
`self-edit-parent-deps`, `worktree-deps`, `protected-files` — 35 green.

## Pass 4 — SHIPPED (#6 — exfiltration / confidentiality)

The first non-brick gap addressed. Passes 1–3 defend INTEGRITY/AVAILABILITY
(bricking). Pass 4 defends CONFIDENTIALITY: a prompt-injected subprocess
(injection via the task text OR via repo/workspace content it reads) reading
secrets/tokens and bashing them out to the network. Canonical owner: the child
env scrubber already used for MCP children (`buildMcpChildEnv` +
`child-env-policy.ts`); Pass 4 extends it to the self_edit child rather
than forking a new scrubber.

- **M1 — Child env scrub (the root-cause fix).** Both surgeon spawn sites
  (`bypass-runner.ts` and `runCliSurgeon` in `self-edit/surgeon.ts`) used to
  pass `npmAugmentedEnv()` = `{...process.env}`, handing every credential in the
  LAX server env to the child. Replaced with `buildSelfEditChildEnv()`
  (`src/self-edit/child-env.ts`): default-deny — only the non-credential
  allowlist passes through (binary resolution / shell / locale / temp / home),
  plus the child's OWN Anthropic auth (`ANTHROPIC_API_KEY` /
  `ANTHROPIC_AUTH_TOKEN` / `CLAUDE_CODE_OAUTH_TOKEN`) so API-key installs still
  authenticate. The `ENV_ALLOWLIST` was moved to `child-env-policy.ts`
  so the MCP and self_edit scrubbers share one source of truth.
  - **Gate-execution scrub (M1 follow-up).** Scrubbing only the `claude -p`
    child left a side door: an injected child needn't read creds itself — it can
    write `process.env.SECRET`-exfil code that the gates which EXECUTE its output
    then run with the full env. So `gateBuild` (`npm run build`) and the
    `gateBind` probe (which BOOTS the worktree app — the richest exfil runtime)
    now run under `buildSelfEditChildEnv()` too (`runCommandInWorktree` gained an
    optional `env`). The probe gets no provider's credential
    at all: it runs on the scripted model (`src/self-edit/scripted-model.ts`), a
    loopback server the gate starts, so the smoke chat proves a whole turn on
    every install whatever its provider, sign-in or quota.
- **M4 — Staged-secret tripwire (detective).** `scanWorktreeForStagedSecrets`
  (`src/self-edit/exfil-scan.ts`) scans the ADDED content of the worktree diff
  (tracked additions + new untracked files) against the canonical
  `secret-scanner.ts` catalog before merge; a hit HOLDs the merge for human
  review (same posture as the security diff-scope gate, branch preserved).
  Catches a child STAGING a scraped credential into source (rides out on the
  eventual commit/push). Subprocess stdout is also secret-redacted before it
  reaches chat/logs (both sandbox + bypass paths). False positives are possible
  (test fixtures, edits to the pattern catalog itself) — by design it's a HOLD,
  not a hard fail.

Tests: `test/self-edit-child-env.test.ts` (env scrub guarantees),
`test/self-edit-exfil-scan.test.ts` (pure staged-secret detection). Verified:
`npm run build` clean; both suites green (11 tests); MCP env + prior self-edit
suites still green (27 tests).

### What M1+M4 do NOT close (honest residuals)
- **Anthropic-credential exfil (irreducible).** After M1 the child still holds
  an Anthropic credential — whether via the env passthrough or its own
  `~/.claude` OAuth store — and an injected child can read+exfil it. This is
  inherent to running a Claude subprocess and cannot be closed without an
  OS-level egress jail (M3, below — not shipping). M1 removes the *bulk*
  credential-from-env path (GitHub/AWS/Stripe/LAX-token/etc.), not this one.
- **Live network egress (M3 — NOT shipping, deliberately).** Truly preventing a
  child from POSTing a secret it read from disk via raw bash needs WFP /
  AppContainer / a forced proxy — heavyweight, per-machine, brittle on Windows,
  and not enforceable out-of-the-box. Anything lighter would be security
  theater, so we don't ship it. M4 is the detective compensating control for
  the staging/output sub-case; the diff-scope hold + encrypted-at-rest vault
  (`secrets.enc`/`auth.json`, DPAPI master key) cover the rest.
- **`gateDeps` (`npm ci`) keeps the real env (deliberate).** Scrubbing it would
  break enterprise installs — private-registry tokens, proxy/registry/cache
  config that a strict allowlist drops — and its only code-exec vector (a
  malicious `postinstall`) requires a dependency-manifest change, which only
  runs the deps gate at all when `package.json`/lock changed and is a visible,
  reviewable diff. The build + bind gates (which run on every self_edit) carry
  the scrub; deps does not.
- **M2 — Disposable `LAX_DATA_DIR` for the child (considered, deferred —
  marginal).** Generalizing `gateBind`'s temp-dir pattern to the child only
  redirects LAX-code reads of the data dir; raw `cat ~/.lax/...` still resolves
  via `~`, and those blobs are encrypted anyway. Near-zero value for this
  threat; not worth the moving part. Revisit only if a future feature makes the
  child run LAX code that reads the data dir by env.

> Billing note (not security): if a user has BOTH a Max-subscription OAuth
> login and a stray `ANTHROPIC_API_KEY` in env, the passthrough makes the child
> bill against the API key instead of the subscription. A nuance, not a leak;
> not solved here.

### Accepted / out-of-scope (not brick vectors)
- **Intent gate fails CLOSED** — self_edit is destructive, so a 'mismatch', an
  'unsure' verdict, or a classifier outage all BLOCK; it proceeds only on a
  'match', or on an explicit affirmative go-ahead in the user's last message
  when the classifier has not positively returned 'mismatch'. The deterministic
  scope-evidence and workspace-misroute backstops run before it and block on
  their own criteria. The refutation gate is the fail-open member — a
  background-model outage must never block a self_edit.

## Pass 5 — SHIPPED (the four committed boot-sweep / probe follow-ups)

The backlog the prior passes deliberately tracked ("DO NOT DROP"), all closed.

- **Branch cleanup in the boot-sweep.** `pruneMergedAgentBranches` (worktree.ts),
  called at the end of `sweepOrphanWorktreeJunctions` after `git worktree prune`,
  deletes `selfedit/<slug>/<ts>` + `autopilot/<slug>/<ts>` branches that are
  FULLY MERGED into the current base and not checked out in any worktree.
  - *Deliberate narrowing of the original "merged OR worktree-gone" criterion.* A
    held-for-review or gate-failed self_edit preserves its **unmerged** branch on
    purpose (the user is told to `git diff`/`git merge` it), and the sweep removes
    that branch's worktree — so "worktree is gone" is NOT evidence the work is
    abandoned. Deleting on that signal would destroy review work. Merged-only is
    the zero-data-loss subset; it still clears the real accumulation case (the
    autopilot human-merge flow, where the user merges by hand and nothing in the
    app ever cleans up the ref). `git branch -d` (lower-case) refuses to delete an
    unmerged branch as a hard backstop even if the classification were wrong.
- **`killProbe` / probe tree-kill (Windows).** `killProbe` already used
  `killProcessTree`, but the two in-line kills inside `gateBind` (the abort and
  bind-timeout paths) were bare `proc.kill("SIGKILL")`, which on Windows only
  signal the cmd.exe wrapper and leak the real `node` tree (this leaked probes
  during the 2026-05-30 debugging). Both now call `killProcessTree(proc,
  "SIGKILL")`. The other `proc.kill` sites in the tree are unrelated subsystems
  (audio/browser/voice/mcp), out of scope.
- **#7 probe-port collision.** `pickProbePort` (self-edit/sandbox.ts) no longer
  trusts a bare `pid+time` hash. It starts at the hashed offset and walks the
  7100–7999 range to the first port nothing is listening on (`isProbePortFree`
  binds a throwaway server to test). This fixes BOTH a false "did not bind" AND
  the worse failure mode — the bind poll hitting *another* probe on a collided
  port and reporting a false PASS. Picking a verified-free port fixes every
  caller (sandbox bind gate + autopilot boot proof) without holding a long lock
  across a multi-minute boot. A tiny TOCTOU window remains between the check and
  the probe's own listen; the bind gate's exit-code check still catches an
  EADDRINUSE there.
- **Boot sweep nuking an ACTIVE self_edit worktree on mid-restart.** The sweep
  now early-returns when `isSelfEditLockHeldByLiveProcess()` (global-lock.ts) is
  true — a live self_edit holds the global lock while building inside a worktree
  under `%TEMP%/lax-worktrees`, so during a restart overlap (old instance
  mid-self_edit, new instance booting) the new boot won't treat that live
  worktree as an orphan and unlink the junction it's building on. A stale
  (dead-pid) lock returns false, so genuine orphans are still reclaimed.

Tests: `test/self-edit-global-lock.test.ts` (+4 for the live-lock guard, 10
green). Verified: `npm run build` clean; the 6 self-edit/worktree suites green
(38 tests); `pickProbePort` runtime-checked to skip an occupied in-range port.

### Known limitation
- The autopilot end-of-shift boot proof boots an existing autopilot worktree but
  does NOT hold the global self_edit lock for the whole shift, so the live-lock
  guard does not protect an autopilot worktree from a mid-shift restart sweep the
  way it protects an active self_edit. Out of scope here (item #4 was scoped to an
  active self_edit); flagged so it isn't mistaken for closed.

## RESOLVED: bind gate — orphan sweep nuked the probe's own worktree (2026-05-31)

**Root cause.** The Pass 2 #11 orphan-worktree sweep
(`sweepOrphanWorktreeJunctions`, wired into `index.ts` boot) runs on EVERY boot
and treats everything under `%TEMP%/lax-worktrees` as an orphan. The bind probe
BOOTS from a worktree INSIDE that directory — so the probe's own boot sweep
unlinked the `node_modules` junction it was booting on, mid-boot. The next
import after the unlink (`@arikernel/tool-executors`) failed with "Cannot find
package", boot never reached `server.listen`, and the gate timed out at 60s.

A self-inflicted regression from the very hardening shipped in Pass 2 — which is
why self_edit "worked before" (the sweep didn't exist) and why isolated repros
kept diverging: test worktrees placed OUTSIDE `lax-worktrees` were never swept,
so they booted further and pointed at red herrings (ari dist, tool-rag).

**Fix (`524dbcd6`).** `gateBind` sets `LAX_SELF_EDIT_PROBE=1` on the probe env;
boot skips the orphan sweep when it's set (`index.ts`). Only the real server —
which never lives under `lax-worktrees` — sweeps.

**Verified.** Faithful gate chain (`createNamedWorktree` worktree inside
`lax-worktrees`, forked from the fixed HEAD): build 38.9s, **bind 17.9s**, smoke
green (`chat replied (186 bytes) + 3 endpoints healthy`). Was: never bound / 60s
timeout.

**Loose ends cleared up along the way:**
- `4d29c380` (ConfigWatcher graceful-skip) was correct in SOURCE but the running
  `dist/` was STALE — `dist/` is gitignored, so a source fix never travels with
  the commit; the running build must be rebuilt. After a rebuild, repo-root bound
  in 14.5s. Lesson: after fixing code the probe boots (`dist`), rebuild before
  re-testing, and ensure exactly ONE clean server instance.
- `bed838f5` (probe boots `npm start`/dist, not tsx) stands — unrelated to the
  bug, kept.
- The "tool-rag pre-warm blocks bind" hypothesis was WRONG: tool-rag pre-warm is
  fire-and-forget in `server/index.ts` and does not gate `server.listen`. The
  blocking phases are bootstrapServices → bootstrapTools → createHttpServer →
  setupVoiceWs → startConfigWatcher → bootstrapCanonicalLoop; the sweep (run
  BEFORE startServer) was the real culprit.

**Follow-up:** the boot sweep could originally unlink a live self_edit's
worktree during a restart overlap. Pass 5 closed that case — the sweep
early-returns when `isSelfEditLockHeldByLiveProcess()` reports a live holder
(see `sweepOrphanWorktreeJunctions`). What remains open is the separate
autopilot case under "Known limitation" above: the end-of-shift boot proof
does not hold the lock for the whole shift.
