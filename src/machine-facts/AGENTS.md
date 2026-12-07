# machine-facts

**Owns:** What on this computer would trip a plan (Smart App Control, no git identity, a bare `python` that is a venv or store alias, the Android SDK without Gradle), checked at startup and daily; the record of every way it has stopped a command; and the short "## This machine" text code sessions and every spawned agent read, so a project does not relearn them.
**Does not own:** The habit of checking what an approach depends on and re-planning on a block → `config/agent-rules.md`, the execution rules in `src/server/handler-events.ts`, the build lead's rules in `src/auto-build/advisor/lead-role.ts`; recognising a refusal in a command's output → `src/tools/caged-failure-notice.ts` (`MACHINE_REFUSALS`, `noteMachineRefusal`, which records here); the sandbox's own refusals → `src/sandbox/denial-hints.ts`; per-build lessons → the build's `spec/build-state.md`.
**Entry:** `index.ts` (`machineFactsText`, `refreshMachineFacts`, `recordMachineRefusal`). Run by the `machine-facts` job (`src/server/background-jobs/machine-facts-job.ts`); read by `src/context/system-prompt-builder.ts` (code sessions only, frozen per session; what is learned after that reaches the open session in the per-message `machine-facts-since` section, `machineFactsSinceText`) and `src/server/handler-events.ts` (each spawned agent).

## Invariants
- Only what would trip a plan is rendered, each with what to do instead. A clean machine renders nothing: every prompt that carries the section pays for it. No installed-tools inventory; the model checks what its approach needs itself.
- Probes read presence and versions only. No user name, email or file content is stored or rendered; paths under the home folder are written with `~`.
- Probes run outside the sandbox: a fact about the sandbox user (its git identity) is worded so the advice holds for both.
- Nothing here runs at boot on the critical path: the first probe waits a minute (`startupDelayMs`).

## Tests
`npx vitest run src/machine-facts` (PowerShell on Windows)
