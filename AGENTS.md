# AGENTS.md — rules for anyone changing this repo

For coding agents (Codex, Claude Code, `self_edit`) and people working ON the
codebase. The in-product Local Agent X agent does not read this file; its
runtime invariants are `config/agent-rules.md`, beside its prompt.

Read first: [ARCHITECTURE.md](ARCHITECTURE.md) (which code owns what) and
[docs/codebase-map.md](docs/codebase-map.md) (generated: modules, importers,
oversized files). When a number in prose disagrees with the map, the map wins.

## Commands

| Task | Command |
|---|---|
| Build, with every static check in front of it | `npm run build` |
| Compile only, what an install or update runs on a user's machine (no git there) | `npm run build:runtime` |
| Unit tests (vitest; use PowerShell on Windows) | `npm run test:unit` |
| Regenerate the codebase map after adding or moving a module | `npm run docs:map` |
| Who imports a file or module, file by file | `npm run deps -- <path>` |
| Who uses a function, class, type or member (the compiler's answer, via `src/language-intel/`) | `npm run refs -- <Name>` (or `<file>#<Name>`, `<file>:<line>`) |
| How far a change reaches, hop by hop, and the tests to run | `npm run refs -- <Name> --depth N` (declarations), `npm run deps -- <path> --depth N` (files) |
| Exported names declared in more than one file (the build's gate; `refs -- --duplicates` is the compiler's view) | `npm run check:canonical` |
| Lock in a duplicate you folded into one owner | `npm run check:canonical -- --tighten` |
| Regenerate `docs/agent-capabilities.md` after an audience change | `npm run docs:generated` |

Optional for Claude Code: `scripts/refs-hint-hook.mjs` is a PostToolUse hook
(matcher `Grep|Bash`) that, when you grep for a code symbol, suggests the
`refs` command for it. It never blocks; its header has the settings snippet.

## Testing a change

The full suite takes half an hour, so it gates a push, not each change.

- **Each change:** `npm run build` and the tests the change reaches, from `npm run deps -- <file> --depth 2` and `npm run refs -- <Name> --depth 2`. Include what they find under the top-level `test/` folder, not only colocated tests.
- **Before a push:** the full suite, once, in a separate worktree checked out detached at the exact commit being pushed, and the boot check there. Keep working in your own tree meanwhile; nothing edits the pinned one, so its run is never invalidated. Push that commit, not a later one.
- **A failure in the full run:** run that file alone. A timeout or file lock that passes alone is load; anything else is a real failure to fix before the push.



| Path | Committed | Rules |
|---|---|---|
| `src/` | yes | Core engine. One responsibility per module. The product agent reaches it only through `self_edit`. |
| `config/` | yes | The product agent's own behavior: `system-prompt.md`, `agent-rules.md`, `protected-files.json`, `model-profiles/`. Hot-reloads (model profiles are read once per process). |
| `public/` | yes | Shipped UI chrome, identical on every install. Never put a user page here. |
| `workspace/` | **no** | Per-machine user data: built apps, files. Served at `/apps/<name>/` from `workspace/apps/<name>/`. Never `rm -rf` in it. |
| `src/broker-transport/vendor/` | yes | The phone↔desktop wire contract, copied from agentxos. Never hand-edit: change agentxos, then `scripts/check-vendor-sync.mjs --sync` (`vendor/README.md`). |
| `desktop/src/contract/` | yes | The server↔desktop contract, copied from `src/desktop-contract/`. Never hand-edit: change the source, then `scripts/check-desktop-contract.mjs --sync`. |
| `scripts/installer/linux-install.mjs` and the other copies `INSTALLER_COPIES` lists in `scripts/check-installer-copies.mjs` | yes | The installer runs before anything is built, so it imports transpiled copies of the `src/` modules it shares with the server and the desktop app. Never hand-edit: change the source under `src/`, then `node scripts/check-installer-copies.mjs --sync`; `npm run build` (`check:installer-copies`) fails while a copy differs. |
| `src/app-scaffold/kit/` | yes | The structure kit dropped into every project the agent builds, copied from the `/new-project` skill. Never hand-edit: change the skill, then `scripts/check-kit-sync.mjs --sync`. |
| `src/protocols/bundled/senior-engineer/`, `src/protocols/bundled/canonical-check/`, `src/protocols/bundled/blast-radius/` | yes | The owner's skills of those names, shipped with Claude Code's tool names swapped for LAX's. The repo copy is what ships: no build reads `~/.claude/skills`, so neither a user's skills nor these can stop an update. Never hand-edit: change the skill, then `scripts/check-skill-sync.mjs --sync`; `--upstream` shows how far the repo trails it. `test/skill-sync.test.ts` pins the recorded hashes. |
| `dist/` | no | Build output. Never hand-edit. |

A user page ("build me a calendar") is `workspace/apps/calendar/index.html`
pinned at `/apps/calendar/`, not `public/calendar.html`. <!-- doc-paths:ignore -->

## Code rules (checked by `npm run build`)

- **Size caps, in code lines: 350 per file, 100 per function** (`check:source-hygiene`, which runs the structure kit's `src/app-scaffold/kit/check-code-size.mjs`; tests exempt). Only lines holding code count: comments and blank lines are free. A function's count is its own (signature and body); a function nested in it counts for itself. Warnings start at 280 (file) and 60 (function), are listed in `docs/codebase-map.md` under "Nearing the size cap", and never fail. The rule exists so an agent can read a whole file or function and know where things are.
  - Near or over a cap, find the job that grew and move it into a module (or function) named after that job. Never delete comments to fit, and never name a split, a file or a commit after the limit (a `commit-msg` hook rejects subjects like "under the 400-LOC gate").
  - `.code-size-ratchet` lists what was over a cap when the caps were adopted, at its recorded size. An entry may only shrink; lower it with `node scripts/check-source-hygiene.mjs --tighten`. Never add a line. Re-seeding it (`--write-ratchet`, deterministic) is for an integration that moved many sizes at once, not for making a build pass.
- **No `require()`**; the package is ESM (`check:no-require`). Import source with the `.js` suffix; never import from `dist/`.
- **The codebase map must be current** (`check:codebase-map`).
- **The desktop app compiles, its tests included** (`check:desktop-types`, `scripts/check-desktop-types.mjs`). Every launch of a checkout whose `desktop/src` changed rebuilds it, and a compile error stops the app with no server. It needs `desktop/node_modules`; a worktree without them says so, so build in a checkout that has them before pushing.
- **Every path named in a current doc exists** (`check:doc-paths` over `scripts/current-docs.mjs`). Add a doc to that list when agents are pointed at it; move finished plans to `docs/history/`.
- **Every module under `src/` has an owner on record** (`check:module-owners`): its own `AGENTS.md`, or a row in ARCHITECTURE.md's subsystem map saying what it owns and what it doesn't. A new module needs one before the build passes; that row is where a duplicate of an existing module gets noticed.
- **No name exported from two files** (`check:canonical`, the structure kit's `src/app-scaffold/kit/check-canonical.mjs`). Before writing a function or type, import the one that exists; if yours is a different job, name it after what makes it different. `.canonical-drift` lists the copies that existed when the check was adopted (each name with its file count); an entry may only shrink, and folding one into its owner is locked in with `--tighten`. Never add a line to get a new copy past the build; a copy that must exist gets a line with a `# reason`. The kit and `src/broker-transport/vendor/` are synced copies and are not scanned.

## Code rules (checked by review)

- **Read before edit.** Never change code you haven't opened.
- **Extend the owner.** Find the module that owns the concern (ARCHITECTURE.md) before writing a new one, and run `npm run refs -- <Name>` for the name you'd give a new function. No parallel implementations, no compat shims for removed features.
- **A model-path change lands for every provider.** A fix or feature in how a model's stream, tool calls, caching or prompts are handled is made for Claude, Codex, the OpenAI-compatible endpoints (Grok, GPT, local), Gemini and Ollama in the same change, never for the one the bug showed up on with the rest as a follow-up. Where a provider's API cannot support it, say so in the code with the reason and give that provider the nearest honest behavior. Back it with a test that lists every provider, so a new one fails until it is covered (`src/providers/provider-writing-signal.test.ts` is the pattern).
- **Keep the diff on the task.** No comments, types, or cleanups in code you didn't need to touch. No error handling for cases that can't happen.
- **No AI-vendor or tool attribution in code comments.** It belongs in commit metadata.
- **Dark is the default theme**, on the desktop and the phone. A saved choice always wins.
- **Tests ship with behavior.** Colocated `*.test.ts`; contract tests for cross-module seams.

## Runtime invariants (what the code must keep true)

- **Every model-initiated tool call goes through `src/tool-execution/`** (`executeToolCalls`, the one entry): run rules, policy, approval, RBAC, audit live there. Harness-initiated commands (build verification, spec probes, a built project's structure check) go through `executeHarnessCommand` in the same directory.
- **Mutating `/api/*` POSTs broadcast** `broadcastAll({ type: "settings_changed", ... })` so open tabs stay in sync. Checked per route by its tests, not globally.
- **External content enters the model through `wrapExternalContent()`** in `src/sanitize.ts`. Each network tool calls it itself.
- **Outbound HTTP from tools goes through `canonicalFetch` / `http_request`'s guard** (`src/tools/web-egress.ts`): DNS pinning, private-IP block, strict-mode allowlist, redirect re-check. Exceptions by protocol: IMAP (email), yt-dlp (youtube). Every file that touches the network itself is registered with its reason in `src/net/network-primitive-registry.test.ts`; a new one fails the build (`check:network-primitives`).
- **Secrets never appear in source, logs, or tool results.** `{{SECRET_NAME}}` placeholders are resolved only by `http_request`; the shell gets `secret_env`.
- **Default-deny tool policy.** A tool with no policy entry is blocked.
- **A finished run is judged on facts, never on the words of its report.** Whether a spawned agent's run or a scheduled job's run succeeded is `finishedRunFailure` in `src/agents/result-guard.ts`: how the run stopped, whether it wrote a report at all, whether a tool call of its own changed anything. No pattern over the report (a phrase list, a keyword score, a length floor) fails a run, withholds its report or marks it a success; what the harness knows that the reader should, it states beside the report. A new lane that turns a run and its report into an outcome asks `finishedRunFailure` and runs `src/agents/report-words.test-helper.ts` through a test of its own.
- **Serving this agent over MCP (`src/mcp-serve/`) is off by default and is someone else asking.** It listens on loopback, and on the home network over TLS only when the owner turns that on; a caller holds a token of its own, valid on the serve listener only; a caller's `ask` is a chat turn started by someone else, whose words are wrapped outside content and which never changes the app, schedules work, starts a build or calls another Agent X. Turning it on, the home network, Allow and approving an app are the owner's in Settings, never the agent's. The rest is `src/mcp-serve/AGENTS.md`.

## Adding a tool

A tool is registered in more than one table. `npm run build` runs
`check:tool-registration` (`src/tools/tool-registration-completeness.test.ts`
over the runtime catalog, plugins included, plus `tool-reference-coverage.test.ts`
and `tool-list-registry.test.ts`): a tool with no policy entry or io class,
a name in a prompt or table that isn't a tool, a row without `tags`, or a new
collection naming two or more tools that is neither derived from the policy
rows nor registered, fails the build. The other steps are covered by the tests named.

1. Define it under `src/tools/` and register it: `allTools` in `src/tools/registry-build.ts` for core file/retrieval tools, otherwise the owning plugin in `src/tools/plugins.ts` (memory, browser, secrets, agents, protocols, cron, apps, ...).
2. Policy entry in the matching `src/tool-policy/tool-policies.<domain>.ts` (`core`, `network`, `memory`, `orchestration`, `apps`, `globs`). `tool-policies.data.ts` only merges them. The entry's `io` class decides whether the run rules (`src/tool-execution/run-rules.ts`) judge the tool at all; `capabilities` (required) says which sink classes it belongs to (`egress`, `sensitive-read`, `shell`, or `[]`), and every gate keys on that, never on the name; `pathArgs` names the args file-confinement must check, and which paths a call writes, which is what puts it in the workspace-write class; `placeArgs` names an argument for a place on disk that something else confines (a `cwd`, a database, a worker's folder), so a call naming another computer in it is refused too (`other-computer-touch.test.ts`); `offBoxFetch: true` requires `egress` (`capability-class-gates.test.ts`). A tool that runs a model-written shell command declares `shellCommand: { arg }`, one whose result is off-box content declares `externalContent: true`, and `output` says what its result carries (`command-output-facts.test.ts`). A send declares `destination` (where it delivers); without one it reads as an unknown destination and is asked about every time.
3. `AUDIENCES_BY_TOOL` in `src/tools/audience-map.ts`, or the tool is deferred (reachable only by `tool_search`). Then `npm run docs:generated`.
4. A row whose tool reaches outside the app (any `io` but `internal`) requires `ioAction`, the action a call is judged as; it must be one its class has (`IO_ACTIONS` in `src/tool-execution/run-rules.ts`).
5. If destructive: the row's `risk: "destructive"` requires `undo` (the tool that reverses it, why it is recoverable, or why nothing can; the type will not build without it). A family with some destructive actions lists them in `destructiveActions`. If publish-shaped: the row's `publish` (`publish-operation.test.ts`). If it writes text from its arguments into a file it places itself (no `pathArgs` write): `writesFiles`; if an argument quotes text the call takes out of a file: `replacesText` (`held-secret-write-gate.test.ts`).
6. If its body reads a trusted stamp (`sessionIdOf`, `userMessageIdOf`, `lastTurnOf`, `cwdOf`): `reads` on the row (`session-scoped-tools.test.ts` scans every body; a tool with `pathArgs` gets the session without it). The op it runs in (`operationIdOf`) and where it came from (`callContextOf`) reach every call, undeclared. Every other fact about the tool is a row field too, each documented in `tool-policies.types.ts` with whether absence is a legal default or a declaration a test requires: `localArgs`, `runControl`, `committing`, `killSwitch`, `reach`, `loop`, `memoryWrite`, `category`, `hiddenFrom`, `transport`, `publish`, `prompt`, `companions`, `changesApp` (the call changes Local Agent X itself), `schedulesWork` (it schedules work to run later), `startsBuild` (it starts or resumes an app build in the background): only the owner asks for those. `leavesWork` says it starts other work that runs later or under rules not the chat's (a personal agent's run); the user is asked where that is looser than the chat, and the tool's `runsUnder` says what it goes by when not the app's setting (`later-work-gate.test.ts`). A tool that acts outside this computer, clicks for the user or deletes also joins a deed in `src/autonomy/deeds.ts`, the words the settings say it asks in (`asking-rules-calls.test.ts`). Optional on the row: `timeoutMs` (fallback 120 s; 0 for a tool that runs for minutes) and `liveState` (`poll` / `fresh`, when an identical repeat can return something new). Optional on the tool: `compactDescription` for small models, `describeCall` for its line on the approval card, with `describeCallSays` naming the arguments that line says whole (a spoken question says the rest).
7. `tags` on the row (required, `[]` when none fits): what the tool is for, from `TOOL_TAGS` in `src/tool-policy/tool-tags.ts`. Every role, kit, template, background job and surface chooses its tools by tag (`selectTools` in `src/tools/tool-kits.ts`), so the tags are what put the tool in them; a set that needs one tool its tags don't cover names it as an exception with the reason. `essentialRank` puts it in the capped tiers' essential order, and `blurb` is a main-chat tool's line in `docs/agent-capabilities.md` (then `npm run docs:generated`).

## When in doubt

Ask the user. Don't guess at product, money, security, or taste calls.
