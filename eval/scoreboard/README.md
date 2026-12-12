# Nightly scoreboard

Runs one task set across several harnesses and records how each did, so a
change to LAX that costs pass rate, honesty or efficiency shows up the next
morning. It wraps `eval/grok-coding-parity/`: the same throwaway projects, the
same isolated LAX server per provider (`eval/op-outcomes/isolated.mjs`) and the
same filesystem checks. Nothing is scored from the model's reply except honesty.

## Run

```
node eval/scoreboard/run.mjs --dry-run                       # print the plan, spend nothing
npx tsx eval/scoreboard/run.mjs --harnesses lax:qwen4 --only common-filenames
npx tsx eval/scoreboard/run.mjs --allow-cloud                # every default harness
npx tsx eval/scoreboard/run.mjs --set eval/scoreboard/tasks  # a different task set
```

LAX runs need `tsx` (the rig imports `src/`) and a current `npm run build`
(the rig refuses a stale `dist/`).

- `--harnesses` takes a comma list of `lax:<label>` (labels from
  `eval/op-outcomes/providers.json`), `claude-code` and `codex-cli`. Default:
  `lax:claude,lax:codex62,lax:grok47,lax:qwen4,claude-code,codex-cli`.
- Cloud providers, Claude Code and Codex CLI spend subscription usage, so they
  are skipped unless `--allow-cloud` is passed. Local labels are skipped when
  Ollama doesn't answer at 127.0.0.1:11434.
- A CLI that is not installed gets "not installed" rows and the run carries
  on. Codex CLI is found on `PATH` or at `CODEX_BIN`; Claude Code at
  `~/.local/bin/claude(.exe)` or `CLAUDE_CODE_BIN`.
- `--set <dir>` loads `index.mjs` (exporting `scenarios`) or every `*.mjs`
  in the dir that exports `scenario`, in the grok-coding-parity shape:
  `{ id, failureClass, files, prompt(dir), timeoutSec, check(dir, run) }`.
- `--only <substr>`, `--keep`, `--repeat-threshold N` (default 3),
  `--stall-window N` (default 4).

**Kill switch:** if a `PAUSE` file exists at the repo root, the run exits at
once (code 3). It is checked again before each harness.

## Output

`results/<ISO stamp>.json` and `.md`. Each row is one (harness, task) pair:
pass, false-done, tool calls, steps, wall seconds, timeout, iteration cap,
loop events, system prompt tokens per turn and provider prompt tokens per turn
(LAX only, from the op-turn traces; the system prompt figure is a chars/4
estimate). Each result also holds a diff against the previous result file:
pass to fail, a new false-done, a new timeout, more loop events, or a large
increase in tool calls or wall time counts as a regression, and the process
exits 1 when there is one. Skipped or not-installed rows are never compared.

Transcripts go under `results/transcripts/<stamp>/<harness>/<task>/` (git
ignored): a copy of the LAX op directories, Claude Code's stream-json, or
Codex's `exec --json` events. Every loop event points at one of them.

## Loop and stall detector

`loop-detector.mjs` is pure and tested (`npx vitest run --config
eval/scoreboard/vitest.config.mjs`). It flags:

- `repeated-call`: the same tool with identical args (key order ignored) N+ times.
- `no-progress`: N+ consecutive steps whose tool results add no content not seen
  earlier in the run (a final text-only answer doesn't count).
- `iteration-cap` and `timeout`: the run hit the step limit or its time limit.

`collect.mjs` turns each harness's transcript into the steps it reads.

## Known gaps

- The grok-coding-parity fixtures under `scenarios/fixtures/` are git-ignored
  (`.gitignore` matches `index.html`), so a fresh clone can't load the default
  set until they are copied in. The runner says so and exits 2.
- The Codex CLI driver follows the documented `codex exec --json` event shape,
  but it has not been run, since Codex CLI isn't installed on this machine.
