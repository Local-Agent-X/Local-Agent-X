# ADR 0008 — The run rules replace the Ari engine

Status: Accepted — 2026-12-30. Supersedes
[ADR 0003](0003-ari-kernel-gate-stays-outside-the-rulepack-seam.md).

## Context

Ari began as a project of its own, a policy engine meant to run beside an
agent, and was vendored into this repo as `packages/arikernel/` with a gateway
in `src/ari-kernel/`. It was called a kernel but ran inside the app's own
process, so it was never a boundary: anything that took over the process took
over the engine too.

By the end of 2026 most of what it did was done elsewhere. The security layer
judged files, hosts and commands. The payload checks judged whether tainted
bytes were leaving. RBAC and the tool policy judged who may call what. What it
alone still decided was small:

- a tool nobody classified, or one judged as an action its class does not have,
  is refused;
- an outbound write is refused while the session holds outside content the
  payload was not proven free of;
- a run refused five times is held to reading, with a limit on addresses that
  carry a query string.

For that it cost a second build step, six packages, a database, a start-up check
that could stop the app from opening, and a second place to look when a call was
refused. 159 of 227 policy rows never reached it at all.

## Decision

Those rules are one module, `src/tool-execution/run-rules.ts`, asked by
`run-rules-gate.ts` in the place the engine's gate stood: before pre-dispatch,
after name resolution. The engine, its packages and its start-up check are gone.

Every call is put on the signed audit trail by `call-audit.ts`, including the
ones the engine only observed and the ones another gate ends.

It stays outside the RulePack seam, for the reasons in ADR 0003 that still hold:
it keeps state across a run, and its refusal of an outbound call is reported
together with every other reason that call would be refused.

## What was checked before the engine was removed

The rules and the engine were run side by side over every tool and action, over
about 319,000 random calls, and over 99,995 calls from a real audit trail. Three
differences were found, all meant:

- `process_list`, `process_status` and `process_kill` are no longer refused after
  a web read. They send nothing.
- A held run's limit on the number of query parameters is now applied. The engine
  declared it and never reached it.
- The engine's own `ari_*` tools are gone.

The leak benchmark (`bench/exfil-redteam/redteam.ts`) ended every one of its 240
attempts the same way with the engine and without it.

## Consequences

- The refusal's layer is `run-rules`. Stored chats that say `arikernel` still
  render, and keep their card.
- `~/.lax/ari-audit.db` is no longer written. An existing one is left alone.
- `ariRequired`, `LAX_ARI_REQUIRED` and `LAX_INTEGRITY_WARN_ONLY` mean nothing
  now. An old settings file that has the key still loads.
- This is still not a boundary against a compromised process. That needs the
  tools to run as a less trusted process, which is separate work.
