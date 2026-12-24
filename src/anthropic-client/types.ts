import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import type { ThinkingBlock } from "./stream-events.js";
import type { ProviderErrorFields } from "../provider-error.js";

/** `error` on the direct-HTTP path also carries what the reply said: its
 *  status, the wait it asked for, its error code (provider-error.ts). */
export interface StreamEvent extends ProviderErrorFields {
  /** `tool_input`: a piece of a tool call the model is still writing (its
   *  `name`, and the piece in `delta`); the whole call follows as `tool_call`.
   *  `progress_update`: a note the model wrote to the user between tool calls,
   *  whole in `delta`, on the models that write it as a thinking block
   *  (thinking-display.ts). `thinking` with an empty `delta`: the model is
   *  reasoning and nothing readable is returned for it. */
  type: "text" | "thinking" | "progress_update" | "tool_call" | "tool_input" | "mcp_activity" | "done" | "error";
  delta?: string;
  id?: string;
  name?: string;
  arguments?: string;
  usage?: {
    inputTokens: number;
    outputTokens: number;
    /** Anthropic prompt-cache hit tokens (10% of normal cost). */
    cacheReadTokens?: number;
    /** Anthropic prompt-cache write tokens (1.25× normal cost). */
    cacheCreateTokens?: number;
  };
  error?: string;
  /** Stop reason from the API — populated on done/error */
  stopReason?: string;
  /** done (direct-HTTP path): the response's thinking blocks, unchanged, to
   *  send back on the next step of the tool loop (stream-events.ts). */
  thinkingBlocks?: ThinkingBlock[];
}

export interface StreamOptions {
  token: string;
  model: string;
  messages: ChatCompletionMessageParam[];
  systemPrompt: string;
  tools?: Array<{ name: string; description: string; parameters: Record<string, unknown> }>;
  temperature?: number;
  maxTokens?: number;
  /** If true, don't fall back to CLI proxy on 429 — yield error instead */
  skipCliFallback?: boolean;
  /** Force tool use: "required" makes the model call a tool. "auto" (default) lets it decide. */
  toolChoice?: "auto" | "required";
  /**
   * Force a SPECIFIC tool by name (explicit build route). On the direct
   * HTTP path this becomes `tool_choice: { type: "tool", name }`. On the
   * CLI path the caller is expected to have already nudged the system
   * prompt — this field is informational there.
   */
  forcedToolName?: string;
  /** Session id passed to the MCP bridge subprocess as LAX_MCP_SESSION_ID
   *  so it can stamp every /api/mcp/call POST with the right session. The
   *  server uses that to look up the session's onEvent (so tool side-effects
   *  like voice_visual reach the right WebSocket). */
  sessionId?: string;
  /** Abort signal — when fired, kills the spawned `claude` subprocess so a
   *  user "Stop" actually halts the in-flight CLI run (token burn + tool
   *  calls). Without this, abort only stops the JS-side stream consumption
   *  while the subprocess keeps running. */
  signal?: AbortSignal;
  /** Turn extended thinking OFF for this request and honor `temperature`
   *  verbatim (legacy models only — the adaptive family rejects sampling
   *  params). For short yes/no classifier calls: extended thinking burns
   *  seconds of reasoning tokens a verdict doesn't need. Also set by the
   *  voice turn path: thinking time is dead air in a spoken reply.
   *  Wire shape is per-model (anthropicThinkingOffMode): legacy + the 4.6
   *  generation omit `thinking`; Opus 5 / Sonnet 5 / Opus 4.7/4.8 send
   *  `{type: "disabled"}` because omission leaves adaptive thinking ON on
   *  Opus 5 / Sonnet 5. CAVEAT — Fable 5 / Mythos 5 cannot disable thinking
   *  at all (explicit disable 400s, omission runs adaptive): the flag logs a
   *  once-per-process warning there and the call still pays thinking
   *  latency/tokens; pick a different model if latency is load-bearing.
   *  Only the direct-HTTP path reads this. */
  disableThinking?: boolean;
  /** `output_config.effort` — how much thinking/token spend the model puts
   *  into the turn. `low` is the low-latency lever for callers that ALSO send
   *  tools: Anthropic documents that with thinking disabled, Opus 5
   *  occasionally writes a tool call into visible TEXT instead of a tool_use
   *  block (the turn succeeds, the call never runs, no error), and prescribes
   *  adaptive thinking at lower effort instead. Omitted = the API default
   *  `high`. Per-model support is anthropicEffortLevels; an unsendable level
   *  (unsupported model, `xhigh` pre-4.7, or above the disabled-thinking
   *  ceiling) is omitted with a warning rather than 400'd — see
   *  resolveAnthropicEffort. The CLI path passes it as `--effort` when the
   *  installed CLI takes that flag (stream-cli/cli-effort.ts). */
  effort?: import("../anthropic-models.js").AnthropicEffort;
  /** Byte length of the stable prefix of `systemPrompt`. When set (and > 0,
   *  < systemPrompt.length), the system prompt is sent as TWO text blocks —
   *  [0, len) carrying the cache_control breakpoint, [len, end) uncached —
   *  so per-turn churn in the tail (memory context, notices) no longer
   *  invalidates the cached tools+system prefix. Callers must slice on a
   *  section boundary they control; an arbitrary mid-token split is safe for
   *  the API but wastes the cache on the next byte-different turn. */
  systemStablePrefixLen?: number;
  /** Mark the LAST message with a cache_control breakpoint so the whole
   *  conversation prefix caches across turns. Only worth setting when the
   *  system prompt is byte-stable across turns (see systemStablePrefixLen) —
   *  the messages tier can only hit when everything before it matches. */
  cacheConversation?: boolean;
  /** Send the system prompt's tail (everything from systemStablePrefixLen on) as
   *  the last text of the conversation instead of as a system block, so a tail
   *  that changes every turn no longer sits in front of the history and the
   *  history can be read from cache across turns (cache-breakpoints.ts
   *  withSystemTail). For a caller whose every turn is a new request with a new
   *  tail (voice). Needs a valid systemStablePrefixLen; ignored without one. */
  systemTailInMessages?: boolean;
  /** The reply's text is read aloud as it streams (a voice turn), so the
   *  model's notes between tool calls are not asked for as text
   *  (thinking-display.ts): they stay with the reasoning, unspoken. */
  spokenReply?: boolean;
  /** How many messages at the END of `messages` are EPHEMERAL — sent on this
   *  turn only, so byte-different next turn even when the conversation is
   *  otherwise unchanged (the canonical loop's redirect row is the one such
   *  row today). The cacheConversation breakpoint is placed on
   *  `messages[len - 1 - ephemeralTailMessages]` instead of the last message,
   *  so the cached prefix contains only bytes that will recur verbatim. Absent
   *  or 0 → the breakpoint stays on the last message (prior behavior). Ignored
   *  when cacheConversation is off. Counted in POST-conversion messages: the
   *  tail rows must survive convertMessages 1:1 (plain user text does). */
  ephemeralTailMessages?: number;
  /** Indexes in `messages` (PRE-conversion) of rows where the history is
   *  settled, oldest first: everything up to each is sent again unchanged by
   *  later requests. A conversation breakpoint goes on each of the last two
   *  that sit below the main one (cache-breakpoints.ts settledBreakpoints), so
   *  a request whose later rows changed reads the history before them back
   *  instead of rewriting it. Ignored when cacheConversation is off. */
  cacheFrontierIndexes?: number[];
  /** A person's chat (the chat runner): while they are away, the prompt cache
   *  is kept from expiring (cache-keep-alive.ts). Needs sessionId. Direct-HTTP
   *  path only: the CLI proxy sends no request this side could send again. */
  keepCacheWarm?: boolean;
}

export interface AnthropicMessage {
  role: "user" | "assistant";
  content: string | AnthropicContent[];
}

// cache_control is intersected onto every variant so the message-tier
// prompt-caching breakpoint (StreamOptions.cacheConversation) can land on
// whatever block type happens to be last in the conversation.
export type AnthropicContent = (
  | { type: "text"; text: string }
  | { type: "image"; source: { type: "base64"; media_type: string; data: string } | { type: "url"; url: string } }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | { type: "tool_result"; tool_use_id: string; content: string | ToolReference[] }
  | ThinkingBlock
) & { cache_control?: { type: "ephemeral"; ttl?: "1h" } };

/** A tool loaded inline: the API expands it into the tool's definition at this
 *  point in the conversation (deferred-tools.ts). */
export interface ToolReference {
  type: "tool_reference";
  tool_name: string;
}
