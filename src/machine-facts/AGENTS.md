# machine-facts

**Owns:** What this computer allows and has installed (Smart App Control, elevation, global git identity, toolchains on PATH, the Android SDK), checked at startup and daily; the record of every way it has stopped a command; and the "## This machine" text chat and every spawned agent read, so a plan is made knowing them.
**Does not own:** Recognising a refusal in a command's output → `src/tools/caged-failure-notice.ts` (`MACHINE_REFUSALS`, `noteMachineRefusal`, which records here); the sandbox's own refusals and their per-failure notices → `src/sandbox/denial-hints.ts`; per-build lessons → the build's `spec/build-state.md`.
**Entry:** `index.ts` (`machineFactsText`, `refreshMachineFacts`, `recordMachineRefusal`). Run by the `machine-facts` job in `src/server/background-jobs/index.ts`; read by `src/context/system-prompt-builder.ts` (frozen per session) and `src/server/handler-events.ts` (each spawned agent).

## Invariants
- Probes read presence and versions only. No user name, email or file content is stored or rendered; paths under the home folder are written with `~`.
- Every fact is rendered with what it means for a plan. A bare label ("Application Control blocked a file") left the model asking for a way past it.
- Probes run outside the sandbox: a fact about the sandbox user (its git identity) is worded so the advice holds for both.
- Nothing here runs at boot on the critical path: the first probe waits a minute (`startupDelayMs`).

## Tests
`npx vitest run src/machine-facts` (PowerShell on Windows)
