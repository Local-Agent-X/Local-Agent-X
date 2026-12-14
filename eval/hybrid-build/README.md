# Hybrid build eval

The same project, plan and held-out scenarios built once per model
configuration (`configs.json`):

| id | boss (judgments) | workers (code) |
|---|---|---|
| `cloud` | Opus | Opus |
| `hybrid` | Opus | qwen4 on this machine |
| `local` | qwen4 on this machine | qwen4 on this machine |

```
npx tsx eval/hybrid-build/run.mjs --config hybrid
```

Each run boots its own isolated server (`eval/op-outcomes/isolated.mjs`):
a fresh data dir and workspace. The chat turn starts the build with
`run_build_plan` and the configuration's `boss_model` and `worker_model`.
The runner approves that one card and declines any other. It waits for the
build's record (`.lax-build-run.json`) to say complete, halted, paused or
abandoned, then scores the built app against the scenarios with one judge
for every configuration (`--judge`, default `claude`, a label in
`eval/op-outcomes/providers.json`), never the build's own boss.

A result names the outcome, the chunks landed, the wall minutes, the
tokens of the build's turns by model, and each scenario's verdict. It goes
to `~/.lax-eval-private/hybrid-build/results/`.

The fixture lives in the private eval folder, not here:
`~/.lax-eval-private/hybrid-build/fixtures/<name>/` holds the project
folder (its spec and plan in its `spec` folder) and the scenarios folder. The repo is public, and
a suite anyone can read is one a build can be tuned to. Set
`LAX_EVAL_PRIVATE_DIR` to read another folder.

A run spends real model time: hours of GPU for a local worker, cloud tokens
for a cloud boss or worker. Run it when asked.
