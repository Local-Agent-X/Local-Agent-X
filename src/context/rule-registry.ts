/**
 * Rule registry — the one id space for behavioural rules we actually deliver.
 *
 * WHY THIS EXISTS. A behavioural rule reaches the model through one of five
 * unrelated shapes: prose inside a `## ` part of config/system-prompt.md, a
 * tool description, a tool error message, a turn-loop nudge, or a provider /
 * chat rider. Those shapes share no id space, so nothing could answer "is rule
 * X actually delivered to this model on this turn?". Since commit a52b7aa2 the
 * base prompt is split into priced parts and the allocator SHEDS them on small
 * local windows (context/prompt-degradation.ts) — the "How to work" part alone
 * is about 5k tokens and is dropped on every 65k local model. A rule whose only
 * home is a shed part silently stops being delivered and no test notices.
 *
 * WHAT THIS IS. A plain exported const: the rules that actually bit us, each
 * with the channels that carry it, every channel verified against real code
 * (file:line cited per entry). It is a description of what EXISTS — not a
 * framework. No registration, no discovery, no plugins. `rule-coverage.test.ts`
 * reads it and fails when a rule's only channel is shed for a profile.
 *
 * ADDING A RULE: point at the delivery first. If you cannot cite the file and
 * line that puts the words in front of the model, the rule does not belong here.
 */

import { WIRE_FORMAT_NUDGE_ID } from "../canonical-loop/public/nudge-ids.js";
import { CHAT_RIDER_IDS } from "../routes/chat/system-prompt-augmentations.js";
import type { RenderedPromptSection } from "./system-prompt-builder.js";

/**
 * The part ids a rendered prompt actually carries — "was part X included?" in
 * one place. Feed it either `buildWithTelemetry().renderedSections` (everything
 * the builder produced) or the `sections` the capability allocator kept
 * (context/prompt-degradation.ts), which is the set that reached the model.
 *
 * It lives here, beside the rules whose delivery it answers for, rather than
 * on the builder; it reads the builder's own RenderedPromptSection.
 */
export function includedPartIds(sections: readonly RenderedPromptSection[]): Set<string> {
  return new Set(sections.map((section) => section.id));
}

/**
 * How a rule reaches the model.
 *
 * `prompt-part` is the ONLY shed-able kind — `part` is a rendered section id
 * (context/system-prompt-builder.ts), e.g. `core-identity/how-to-work` for a
 * `## ` heading of config/system-prompt.md, or a builder-owned id such as
 * `runtime-context`. Every other kind rides a channel the prompt allocator
 * never touches: tool schemas and tool errors are assembled per call, nudges
 * are appended as messages, riders are appended after allocation.
 */
export type RuleChannel =
  | { kind: "prompt-part"; part: string }
  | { kind: "tool-description"; tool: string }
  | { kind: "error-message"; source: string }
  | { kind: "nudge"; id: string }
  | { kind: "rider"; id: string };

export interface Rule {
  id: RuleId;
  /** One line, human — what the model is being told. */
  summary: string;
  channels: RuleChannel[];
}

export type RuleId =
  | "shell-posix-not-powershell"
  | "long-running-process-uses-process-start"
  | "terminal-work-is-never-a-handoff"
  | "never-act-on-your-own-offer"
  | "show-first-when-asked"
  | "search-defaults-to-project-root"
  | "edit-requires-exact-match"
  | "tool-call-must-be-structured-not-text"
  | "memory-search-when-unknown"
  | "read-before-you-change"
  | "unverified-claim-is-a-hypothesis"
  | "sequential-checklist-does-not-block-fanout"
  | "user-runs-their-own-life"
  | "second-read-when-the-check-did-not-run-the-change";

export const RULES: Record<RuleId, Rule> = {
  // The `bash` tool runs POSIX sh even on Windows. Delivered three ways, so a
  // shed prompt part cannot silence it.
  //   prompt-part: src/context/system-prompt-builder.ts — the `runtime-context`
  //     section ("Shell behind the `bash` tool: …", POSIX verbs on every
  //     platform). policy `required`, priority `safety` ⇒ never a shed
  //     candidate. Until 2026-09-25 this channel said "Use PowerShell verbs" on
  //     win32 — the OPPOSITE of the rule — while the tool ran Git Bash; the
  //     shell is now read from the same resolver the tool spawns with.
  //   tool-description: src/tools/shell-tool.ts — "Run a shell command
  //     (bash; Git Bash on Windows, else PowerShell — write POSIX sh)".
  //   error-message: src/tools/shell-translate.ts powershellCmdletHint —
  //     "'Get-ChildItem' is a PowerShell cmdlet, but the bash tool runs POSIX sh."
  "shell-posix-not-powershell": {
    id: "shell-posix-not-powershell",
    summary: "The bash tool runs POSIX sh — PowerShell cmdlets are not commands there.",
    channels: [
      { kind: "prompt-part", part: "runtime-context" },
      { kind: "tool-description", tool: "bash" },
      { kind: "error-message", source: "src/tools/shell-translate.ts powershellCmdletHint" },
    ],
  },

  // A server started with plain `bash` blocks the turn and times out.
  //   prompt-part: config/system-prompt.md ("Long-running process … call
  //     `process_start`") — inside `## How to work`, class `tuning`
  //     (src/config-loader.ts). The 32k window still sheds it; 65k keeps it
  //     since the principles rewrite (2026-09-16).
  //   error-message: src/tools/shell-tool.ts — the timeout recovery line
  //     "use process_start for long-running commands". This is what actually
  //     reaches a local model.
  //   prompt-part: config/system-prompt.md `## Code mode — how to work`
  //     ("anything that keeps running … with `process_start`"), a code
  //     session's part in place of `## How to work` (context/prompt-mode.ts).
  "long-running-process-uses-process-start": {
    id: "long-running-process-uses-process-start",
    summary: "Start long-running processes with process_start, never a blocking bash call.",
    channels: [
      { kind: "prompt-part", part: "core-identity/how-to-work" },
      { kind: "prompt-part", part: "core-identity/code-mode" },
      { kind: "error-message", source: "src/tools/shell-tool.ts bash timeout recovery" },
    ],
  },

  // prompt-part ONLY: config/system-prompt.md, inside `## How to work`, and in
  // a code session inside `## Code mode — how to work` ("Never hand back a
  // script … Terminal work is yours").
  // Searched src/canonical-loop, src/agent-request and src/routes/chat for a
  // hand-off detector — browser-handoff.ts covers the BROWSER case, nothing
  // covers "run this command yourself". No tool description or error says it.
  "terminal-work-is-never-a-handoff": {
    id: "terminal-work-is-never-a-handoff",
    summary: "Never tell the user to run a command — you have bash and process_start.",
    channels: [
      { kind: "prompt-part", part: "core-identity/how-to-work" },
      { kind: "prompt-part", part: "core-identity/code-mode" },
    ],
  },

  // prompt-part ONLY: config/system-prompt.md ("Never act on your own
  // offer"), inside `## How to work`, and in a code session inside `## Code
  // mode — how to work` ("A question ends the turn … Never act on your own
  // offer"). Grepped src/**/*.ts and config/*.md — those are its two places.
  "never-act-on-your-own-offer": {
    id: "never-act-on-your-own-offer",
    summary: "A question you ended your reply with ends the turn — wait for the answer.",
    channels: [
      { kind: "prompt-part", part: "core-identity/how-to-work" },
      { kind: "prompt-part", part: "core-identity/code-mode" },
    ],
  },

  // The owner's call (2026-12-28): presses in their own chats need no added
  // yes, as long as "let me see that before you post it" stops the agent.
  // prompt-part: config/system-prompt.md `## Workspace & security`, class
  // `safety` (src/config-loader.ts), so no window sheds it and code sessions
  // and personal agents carry it. The prompts beside it (runs, voice,
  // summaries, packs) are listed in test/show-first-rule.test.ts.
  "show-first-when-asked": {
    id: "show-first-when-asked",
    summary: "Asked to see or hear something before it goes out: show all of it, end the turn, wait for the yes.",
    channels: [{ kind: "prompt-part", part: "core-identity/workspace-security" }],
  },

  // Commit 7e80bec6 — glob/grep with no path used to search process.cwd().
  //   tool-description: src/tools/glob-tool.ts and
  //   src/tools/grep-tool.ts — "defaults to the workspace (the same
  //   root relative paths in read/bash resolve against)".
  "search-defaults-to-project-root": {
    id: "search-defaults-to-project-root",
    summary: "glob/grep with no path search your workspace, the same root read and bash use.",
    channels: [
      { kind: "tool-description", tool: "glob" },
      { kind: "tool-description", tool: "grep" },
    ],
  },

  //   tool-description: src/tools/edit-tools.ts — "Matching tolerates
  //     CRLF/indentation but the content must match exactly".
  //   error-message: src/tools/edit-tools.ts — "old_string not found. …
  //     Make sure it matches exactly." plus the nearby-lines recovery hint.
  "edit-requires-exact-match": {
    id: "edit-requires-exact-match",
    summary: "edit replaces an exact substring; a near-miss old_string fails rather than guesses.",
    channels: [
      { kind: "tool-description", tool: "edit" },
      { kind: "error-message", source: "src/tools/edit-tools.ts applyStringEdit failure" },
    ],
  },

  //   nudge: src/canonical-loop/turn-loop/nudges.ts WIRE_FORMAT_NUDGE, fired
  //     by the unresolved-tool-intent gate (turn-loop/tool-intent-gate.ts).
  //   rider: src/routes/chat/system-prompt-augmentations.ts — the
  //     TOOL-CALL REQUIRED block after a 3-turn prose streak.
  //   rider: src/agent-request/prepare-request/provider-riders.ts rule 1 of
  //     BASE_LOCAL_RIDER — appended on EVERY local turn, after allocation.
  "tool-call-must-be-structured-not-text": {
    id: "tool-call-must-be-structured-not-text",
    summary: "A tool call written as text runs nothing — emit the native structured call.",
    channels: [
      { kind: "nudge", id: WIRE_FORMAT_NUDGE_ID },
      { kind: "rider", id: CHAT_RIDER_IDS.toolCallRequired },
      { kind: "rider", id: "model-family-rider" },
    ],
  },

  //   prompt-part: src/context/system-prompt-builder.ts — the
  //     `recall-reflex` section ("Call `search_past_sessions` when it doesn't
  //     cover the reference"). policy `required`, priority `safety` ⇒ never shed.
  //   prompt-part: config/system-prompt.md `## Memory — relational`, class
  //     `navigation` (src/config-loader.ts) — shed-able, the backup copy.
  "memory-search-when-unknown": {
    id: "memory-search-when-unknown",
    summary: "Search past sessions before guessing at a project, brand or person you don't recognize.",
    channels: [
      { kind: "prompt-part", part: "recall-reflex" },
      { kind: "prompt-part", part: "core-identity/memory" },
    ],
  },

  //   prompt-part: config/system-prompt.md `## Coding discipline`, class
  //     `tuning` (src/config-loader.ts) — shed on the 32k profile.
  //   prompt-part: config/agent-rules.md "Open a file before you edit it",
  //     injected verbatim by the `agent-rules` builder section
  //     (context/agents-md-section.ts), policy `required` / priority `safety`
  //     ⇒ never shed. This is the copy that survives.
  "read-before-you-change": {
    id: "read-before-you-change",
    summary: "Never edit code you haven't opened — read the function and its call sites first.",
    channels: [
      { kind: "prompt-part", part: "core-identity/coding-discipline" },
      { kind: "prompt-part", part: "agent-rules" },
    ],
  },

  // Live failure 2026-09-13: a single-pass security audit reported findings
  // graded only by the agent that found them — no independent re-check before
  // they shipped. A comparison run on the same repo, same model, that DID
  // verify caught 3 real privilege-escalation bugs the unverified pass missed
  // entirely. Placed in `## Core rules` (config/system-prompt.md), class
  // `safety` (src/config-loader.ts) — deliberately NOT `## How to work` or
  // `## Coding discipline` (both `tuning`, shed on every local profile): this
  // rule matters MORE on a weaker model, which is exactly the profile that
  // would otherwise lose it, so it does not get a KNOWN_GAPS entry.
  "unverified-claim-is-a-hypothesis": {
    id: "unverified-claim-is-a-hypothesis",
    summary: "A code/system claim you haven't re-checked against the actual source is a hypothesis, not a finding.",
    channels: [{ kind: "prompt-part", part: "core-identity/core-rules" }],
  },

  // Same 2026-09-13 incident as unverified-claim-is-a-hypothesis, other half:
  // `## Delegation` (config/system-prompt.md) already told the model to
  // fan out independent pieces — the miss wasn't that the principle was
  // absent, it's that the specific protocol being followed laid its
  // workstreams out as a sequential task ledger (one step-list entry per
  // step), and that concrete instruction overrode the vaguer general one. A
  // generic "remember to fan out" reminder doesn't defeat that mechanism; this
  // rule names it directly. Placed in `## Core rules` (`safety`, never shed)
  // rather than duplicated into `## Delegation` (`tuning`, already shed on
  // both local profiles) — checked `AGENTS.md` as the read-before-you-change
  // pattern's second channel first: wrong fit, that file is codebase-editing
  // invariants for Codex/self-edit, not general task-execution behavior.
  "sequential-checklist-does-not-block-fanout": {
    id: "sequential-checklist-does-not-block-fanout",
    summary: "A numbered checklist is for tracking, not a command to work items one at a time — independent pieces can still run in parallel when that pays.",
    channels: [{ kind: "prompt-part", part: "core-identity/core-rules" }],
  },

  // Live failure 2026-12-06 (Codex gpt-6.2-sol): the owner said they'd mixed a
  // vial they have used for months and would dose tomorrow; the model told them
  // not to, repeated a generic FDA warning, apologized, then warned again.
  // Nothing in the prompt said whose decision that was, so each provider fell
  // back on its own caution. In config/agent-rules.md, which is `required`
  // and never shed, so every provider and every window gets it.
  "user-runs-their-own-life": {
    id: "user-runs-their-own-life",
    summary: "The user's choices about their own life are theirs: answer, don't persuade; a specific new risk is said once, then dropped.",
    channels: [{ kind: "prompt-part", part: "agent-rules" }],
  },

  // Live failure 2026-12-22 (a local 30b model): it tightened a site's
  // Content-Security-Policy in a deploy config, called it verified on valid
  // JSON and a build that never reads that file, and committed. The policy
  // would have blocked the site's own audio and off-site images. Handed a
  // review of the commit, the same model fixed every point: it could do the
  // work and could not see what its own check had not run. The reviewer was
  // already a worker kind it held (agents/worker-kinds.ts); nothing said when
  // to call one, and the owner wants that left to the agent's judgment, with
  // no step forced on every change.
  //   tool-description: `agent_spawn` (agents/worker-kinds.ts WHEN_TO_REVIEW), in the full
  //     text a strong model reads. Not in the compact one a medium or weak
  //     tier reads (tools/tier-tool-set.ts): there it changed nothing, and
  //     the harness reviews that tier's commit itself
  //     (tool-execution/commit-review-gate.ts). Where the tool is not held
  //     there is no reviewer to start.
  //   prompt-part: config/system-prompt.md `## Coding discipline`, "Verify at
  //     the level of the ask", one clause. Not a Core rule: the base prompt
  //     sat 43 tokens under a 65,536-token window's budget, and a rule of any
  //     length there sheds `## How to work` (rule-coverage.test.ts).
  "second-read-when-the-check-did-not-run-the-change": {
    id: "second-read-when-the-check-did-not-run-the-change",
    summary: "A change your own check did not run, or one hard to undo, is read by a reviewer you start before you commit or call it done.",
    channels: [
      { kind: "tool-description", tool: "agent_spawn" },
      { kind: "prompt-part", part: "core-identity/coding-discipline" },
    ],
  },
};

/** Every rule, in declaration order. */
export function allRules(): Rule[] {
  return Object.values(RULES);
}

/**
 * True when `channel` reaches the model given the prompt parts that survived
 * the allocator. Only `prompt-part` can be shed; every other kind is assembled
 * outside the prompt budget and always counts.
 */
export function channelIsDelivered(channel: RuleChannel, includedParts: ReadonlySet<string>): boolean {
  return channel.kind === "prompt-part" ? includedParts.has(channel.part) : true;
}

/** The channels of `rule` that survive for a profile whose prompt kept `includedParts`. */
export function deliveredChannels(rule: Rule, includedParts: ReadonlySet<string>): RuleChannel[] {
  return rule.channels.filter((channel) => channelIsDelivered(channel, includedParts));
}
