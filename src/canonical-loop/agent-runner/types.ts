import type { ContextPack, OpLane, TaskDelegation } from "../../ops/types.js";
import type { AgentOptions } from "../../providers/types.js";
import type { CallContext } from "../../tool-execution/context.js";
import type { RenderedPromptSection } from "../../context/system-prompt-builder.js";
import type { LocalModelCapabilityProfile } from "../../local-runtimes/index.js";
import type { AnthropicEffort } from "../../anthropic-models.js";
import type { ReasoningEffort } from "../../providers/reasoning-effort.js";
import type { ForcedToolChoice } from "../../agent-request/types.js";

export interface CanonicalAgentOptions extends AgentOptions {
  /** Caller-declared exact provider/model pin, distinct from a resolved default. */
  targetPin?: ContextPack["routing"]["targetPin"];
  /** Exact ordered model-visible prompt plan. Every caller must classify its
   * content explicitly so local degradation never guesses from telemetry. */
  renderedPromptSections: RenderedPromptSection[];
  /** Filled from the exact resolved local endpoint during preflight. */
  localModelCapabilityProfile?: LocalModelCapabilityProfile | null;
  /** Interactive surfaces such as voice may use Anthropic's direct HTTP OAuth
   * transport, matching chat. Background agents omit this and stay on the CLI. */
  preferAnthropicDirectHttp?: boolean;
  /** Voice/classifier short path: skip silent reasoning before the reply —
   *  dead air in a spoken turn; deep reasoning belongs to delegated workers.
   *  Provider-mapped in provider-adapter-factory.ts: Anthropic omits the
   *  thinking config, Codex/OpenAI-compat force reasoning effort "low",
   *  Gemini disables its thinking flag. */
  disableThinking?: boolean;
  /** Reasoning-depth dial for the turn. On Anthropic it becomes
   *  `output_config.effort`; other runtimes have no such field, so "low" maps
   *  to the same short path disableThinking takes there (see
   *  provider-adapter-factory.ts). The voice lane uses `low` INSTEAD of
   *  disableThinking: voice sends tools, and a disabled-thinking Opus 5 can
   *  write a tool call into visible text where it never executes. */
  effort?: AnthropicEffort;
  /** The user's reasoning setting for Codex and OpenAI-compatible runtimes, as
   *  a typed chat turn sends it (prepared.reasoningEffort). */
  reasoningEffort?: ReasoningEffort;
  /** The tool the first request is pinned to (prepared.toolChoice), as chat pins it. */
  forcedToolChoice?: ForcedToolChoice;
  /** Turn 0 must call some tool when none is pinned. On unless false: a
   *  delegated agent must act, but a chat turn (voice) may simply answer. */
  requireToolOnFirstTurn?: boolean;
  /** Byte length of the stable prefix of systemPrompt (section-boundary
   *  aligned). Enables the two-block system prompt-cache split on the
   *  Anthropic direct-HTTP path. */
  systemStablePrefixLen?: number;
  /** Anthropic conversation-history caching. On unless false (see
   *  AnthropicAdapterOptions.cacheConversation): pass false only for a caller
   *  whose system prompt changes turn to turn. */
  cacheConversation?: boolean;
  /** The system prompt's per-turn tail (from systemStablePrefixLen on) goes at the
   *  end of the conversation on the Anthropic direct-HTTP path, so a caller whose
   *  every turn is a new request with a new tail (voice) still reads its history
   *  from cache (AnthropicAdapterOptions.systemTailInMessages). */
  systemTailInMessages?: boolean;
  /** The turn is saved into a chat thread whose next request replays it
   *  (voice). On a local wire its prompt is then split as chat's is
   *  (chat-runner/local-prompt-split.ts): the session-stable sections are the
   *  system message, and the per-message ones a recall row seeded after the
   *  user's message, which the caller saves with the turn. So the next
   *  request starts with this one, and a local runtime re-reads only what is
   *  new instead of the whole prompt. */
  savedToChat?: boolean;
  /** Trusted dispatch origin. Omitted non-chat callers default to API. */
  callContext?: CallContext;
  /** Op-level wall-clock ceiling. Replaces caller-side setTimeout-driven
   *  AbortControllers — when this fires, the runner calls opCancel so
   *  canonical's state machine sees a clean running → cancelling → cancelled
   *  transition. Defaults to 15 min if omitted. */
  wallClockMs?: number;
  /** The folder the agent's writes are confined to (a worktree or work root).
   *  Stamped on the op so the worker's check-in can fingerprint it. */
  workRoot?: string;
  /** Canonical op type tag (drives retry policy + soak metrics buckets).
   *  Defaults to "agent_turn". Bucket-specific values: "autopilot_round",
   *  "scheduled_mission", "memory_consolidation". */
  opType?: string;
  /** Canonical lane. Defaults to "background" — non-chat callers don't
   *  share the `interactive` cap with live chat turns. */
  lane?: OpLane;
  /** FieldAgent run id from invokeDefinition. Threaded through to the
   *  tool-execution context so per-run activity traces correlate with the
   *  AgentRunStore record. Absent for callers that aren't an agent spawn
   *  (e.g. cron missions, memory consolidation). */
  runId?: string;
  /** True when the userMessage is harness-composed, not user-typed (auto-build
   *  chunk workers). Stamped as op.taskProvenance="harness" so the
   *  instruction-ledger middleware never extracts constraints from it. */
  harnessAuthoredTask?: boolean;
  /** A build's chunk worker that builds (not a reviewer): it may load any
   *  tool its build's lead chat could, less what a delegated worker never
   *  holds (ops/tools/delegated-toolset.ts). Every other spawned agent's
   *  tool list is its whole surface. */
  buildWorker?: boolean;
  /** A build's skeptic or break-it agent (ops/types.ts routing.buildReviewer). */
  buildReviewer?: boolean;
  /** What the run may load mid-run beyond its tools (ops/types.ts routing.toolReach). */
  toolReach?: readonly string[];
  /** Set when another agent wrote the userMessage (agent_spawn). Stamped as
   *  op.taskProvenance="agent" with the delegating op's bans inherited. */
  delegation?: TaskDelegation;
}

export const DEFAULT_WALL_CLOCK_MS = 15 * 60 * 1000;
