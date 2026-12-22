/**
 * Single source of truth for per-provider metadata.
 *
 * Adding a provider should require editing ONE file (this one) for the
 * backend. resolve-provider, settings/providers, openai-compat, and the
 * UI registry endpoint all read from PROVIDERS.
 *
 * Anthropic is special: it speaks its own Messages API, not the OpenAI
 * Chat Completions shape every other cloud provider does. The discriminated
 * union on `transport` encodes the split as a first-class shape so it can't
 * be accidentally collapsed back into an `if (provider === "anthropic")`
 * branch. Two entries share that runtime — `anthropic` (the subscription
 * sign-in) and `anthropic-api` (a key saved in LAX) — because the picker
 * decides the credential, and what the user picked is what runs, is billed
 * and is sized.
 */
import type { ProviderId } from "./provider-ids.js";
import { AUTH_PROVIDERS, type AuthProvider } from "../auth/auth-provider.js";

export type CapabilitySupport = boolean | "target-dependent";

/** Provider capability flags. Used to gate reasoning_effort, tools, etc. */
export interface ProviderCapabilities {
  /** Whether every target accepts `tools`, or the exact target must prove it. */
  tools: CapabilitySupport;
  /** Whether every target accepts image input, or the exact target must prove it. */
  vision: CapabilitySupport;
  /** Whether every target streams, or the exact target must prove it. */
  streaming: CapabilitySupport;
  /** Whether the transport can consume local files without an image upload. */
  localFiles: boolean;
  /**
   * Whether to opt-in to `reasoning_effort` on the OpenAI Chat
   * Completions request. Matched per-model against the regex from
   * openai-http.ts (grok-4 family + grok-code-fast + grok-3-mini,
   * o1/o3/o4, gpt-5, gemini 2.5+, deepseek-r1, qwen reasoning). Lives
   * on the entry so we don't have one global regex pretending to be
   * provider-agnostic.
   */
  reasoning: RegExp | false;
  /**
   * Whether the provider's OpenAI-compat endpoint honors wire-level
   * `response_format: json_schema` structured output. Unset/false means
   * "don't count on it" — the param is best-effort everywhere (the adapter
   * self-heals a rejection by dropping it), so this flag is a routing hint,
   * not a hard gate.
   */
  structuredOutput?: CapabilitySupport;
}

/** HTTP transport — OpenAI Chat Completions wire format. */
export interface ProviderMetaHttp {
  transport: "http";
  id: ProviderId;
  label: string;
  /** Static model list. Some providers (local, ollama-cloud) populate
   *  models dynamically at runtime; their static list may be empty. */
  models: string[];
  /**
   * Models that are real for routing/background work but must NOT be offered
   * as a chat selection — e.g. a heavy tier served over a deferred completion
   * flow the streaming chat adapter can't drive. The settings picker is
   * generated from `models` minus this; everything else still sees them.
   */
  chatExcludedModels?: readonly string[];
  defaultModel: string;
  /**
   * Cheap/fast model for non-load-bearing background work (memory dream,
   * etc.) when the user hasn't pinned an explicit model. Prefer a
   * non-reasoning model: background jobs don't need chain-of-thought, and
   * reasoning models either burn cost/latency or — on providers that hide
   * reasoning server-side (OpenAI o-series) — stall the idle watchdog with
   * no stream to keep it alive. Unset → caller falls back to the resolved
   * default model. See backgroundModelFor().
   */
  backgroundModel?: string;
  /**
   * The model a spoken voice turn talks on when the user hasn't pinned one:
   * fast enough to answer out loud in about a second, while depth goes to a
   * background worker on the chat model (server/voice-model.ts). Declared
   * only where it was measured on real voice turns; unset → backgroundModel.
   */
  talkerModel?: string;
  /**
   * Resolved baseURL for the OpenAI client. Functions cover providers
   * whose URL is runtime-configurable (local Ollama, custom). Returning
   * null means "config missing — caller should bail."
   */
  baseURL: string | ((ctx: BaseURLContext) => string | null);
  /** Secret name in SecretsStore. Empty when no key is required (local). */
  envKey: string;
  capabilities: ProviderCapabilities;
  /** Credential resolution adapter — the auth seam. */
  auth: AuthProvider;
}

/** Anthropic transport — the native Messages API (anthropic-client/), not the
 *  OpenAI-compat shape; resolveBaseURL is null for it by design. */
export interface ProviderMetaAnthropic {
  transport: "anthropic";
  id: ProviderId;
  label: string;
  models: string[];
  /** See ProviderMetaHttp.chatExcludedModels. */
  chatExcludedModels?: readonly string[];
  defaultModel: string;
  /** Cheap/fast background model — see ProviderMetaHttp.backgroundModel. */
  backgroundModel?: string;
  /** Voice talker — see ProviderMetaHttp.talkerModel. */
  talkerModel?: string;
  /** Secret name in SecretsStore; empty for the subscription entry. */
  envKey: string;
  capabilities: ProviderCapabilities;
  /** Credential resolution adapter — the auth seam. */
  auth: AuthProvider;
}

export type ProviderMeta = ProviderMetaHttp | ProviderMetaAnthropic;

const ANTHROPIC_MODELS = [
  "claude-opus-5-6", "claude-opus-5-5", "claude-opus-5", "claude-mythos-5-2", "claude-mythos-5-1", "claude-mythos-5", "claude-fable-5-2", "claude-fable-5-1", "claude-fable-5",
  "claude-sonnet-5-6", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-sonnet-5", "claude-opus-4-8", "claude-opus-4-7", "claude-sonnet-4-6", "claude-opus-4-6", "claude-haiku-4-5",
  "claude-opus-4-5",
];
const ANTHROPIC_CAPABILITIES: ProviderCapabilities = { tools: true, vision: true, streaming: true, localFiles: true, reasoning: false };

/** Runtime context passed to baseURL resolvers. */
export interface BaseURLContext {
  ollamaUrl: string;
  customBaseURL?: string;
}

const REASONING_OPENAI_FAMILY = /^o[134]|gpt-[56]/i;
// xAI models that accept the `reasoning_effort` request param: the grok-4
// family (grok-4.7 … 4.3, grok-4.20-*reasoning, grok-4.20-multi-agent). The
// explicit `-non-reasoning` variant (grok-4.20-0309-non-reasoning) is excluded —
// sending reasoning_effort to it is ignored or rejected. grok-code-fast is also
// excluded: it reasons internally but does NOT accept the param, and sending it
// 400s the whole request ("does not support parameter reasoningEffort"). Without
// reasoning_effort set, the grok-4 family leaks chain-of-thought into
// `delta.content` instead of the separate `delta.reasoning_content` field, so we
// keep it set for them; grok-code-fast streams reasoning in the separate field
// regardless, handled by the adapter's thinking-delta path.
const REASONING_GROK = /^grok-4(?!.*-non-reasoning)/i;
// Every Gemini line from 2.5 on thinks; a new major (gemini-4-argon) must match
// without an edit here.
const REASONING_GEMINI = /gemini-(2\.5|[3-9]|\d{2})/i;
const REASONING_OSS = /deepseek-r1|qwen.*reasoning|gpt-oss/i;

export const PROVIDERS: Record<ProviderId, ProviderMeta> = {
  xai: {
    transport: "http",
    id: "xai",
    label: "xAI Grok",
    models: [
      "grok-4.7",
      "grok-4.6",
      "grok-4.5",
      "grok-4.3",
      "grok-4.20-0309-reasoning",
      "grok-4.20-0309-non-reasoning",
      "grok-4.20-multi-agent-0309",
      // No coding specialist: grok-build-0.1 (grok-code-fast-1 before it) was
      // retired by xAI on 2026-11-19 (LiteLLM deprecation_date).
    ],
    // Multi-agent/heavy tier: served via a deferred (async) completion flow,
    // not the streaming /chat/completions path the chat adapter drives, so it
    // errors if picked for chat. Stays in `models` for background/routing.
    chatExcludedModels: ["grok-4.20-multi-agent-0309"],
    // docs.x.ai (read 2026-09-27) calls grok-4.7 the flagship.
    defaultModel: "grok-4.7",
    // Non-reasoning variant: no chain-of-thought to burn time on, and it
    // sidesteps the reasoning-stream watchdog interaction entirely.
    backgroundModel: "grok-4.20-0309-non-reasoning",
    baseURL: "https://api.x.ai/v1",
    envKey: "XAI_API_KEY",
    capabilities: { tools: true, vision: false, streaming: true, localFiles: false, reasoning: REASONING_GROK, structuredOutput: true },
    auth: AUTH_PROVIDERS.xai,
  },
  openai: {
    transport: "http",
    id: "openai",
    label: "OpenAI API",
    // Chat Completions models only: the `-pro` tiers (gpt-5.4-pro, gpt-5.2-pro,
    // gpt-5.5-pro) are Responses-API-only per their model pages, so
    // they are priced but not offered — the chat adapter cannot drive them.
    models: [
      "gpt-6.3-astra", "gpt-6.3-astra-law", "gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.2-astra-law", "gpt-6-astra-law", "gpt-6-rosalind",
      "gpt-6.1-sol", "gpt-6-astra", "gpt-6-sol", "gpt-6-luna", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna",
      "gpt-5.4-nano", "gpt-5.2", "gpt-5.1", "gpt-4o", "gpt-4o-mini",
    ],
    // The newest Sol, as on the subscription lane (2026-11-23).
    defaultModel: "gpt-6.2-sol",
    // Non-reasoning: the reasoning defaults hide their think server-side, so a
    // long think streams nothing and the idle watchdog can't tell it from a
    // hang. gpt-4o-mini has no hidden think to stall on.
    backgroundModel: "gpt-4o-mini",
    baseURL: "https://api.openai.com/v1",
    envKey: "OPENAI_API_KEY",
    capabilities: { tools: true, vision: true, streaming: true, localFiles: false, reasoning: REASONING_OPENAI_FAMILY, structuredOutput: true },
    auth: AUTH_PROVIDERS.openai,
  },
  codex: {
    transport: "http",
    id: "codex",
    label: "OpenAI Codex",
    // What a ChatGPT plan serves, as its /models lists it (2026-10-26; the
    // gpt-6.2 pair and the -law / rosalind variants added 2026-11-23 from
    // OpenAI's pricing page, which lists them for ChatGPT too; gpt-6.3-astra
    // added 2026-12-13, released 2026-12-11 to ChatGPT, Codex and the API); the
    // runtime catalog (model-catalog.ts) tracks changes between releases.
    // gpt-5.5, gpt-5.4 and gpt-5.4-mini are refused on a plan ("not supported
    // when using Codex with a ChatGPT account").
    models: [
      "gpt-6.3-astra", "gpt-6.3-astra-law", "gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.2-astra-law", "gpt-6-astra-law", "gpt-6-rosalind",
      "gpt-6.1-sol", "gpt-6-astra", "gpt-6-sol", "gpt-6-luna", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna",
    ],
    defaultModel: "gpt-6.2-sol",
    backgroundModel: "gpt-6-luna",
    // Codex uses ChatGPT OAuth via getApiKey(); chat-runner routes it
    // through its own adapter, not openai-compat. baseURL here is the
    // direct OpenAI endpoint as a fallback for any HTTP path that does
    // touch it.
    baseURL: "https://api.openai.com/v1",
    envKey: "",
    capabilities: { tools: true, vision: true, streaming: true, localFiles: false, reasoning: REASONING_OPENAI_FAMILY },
    auth: AUTH_PROVIDERS.codex,
  },
  anthropic: {
    transport: "anthropic",
    id: "anthropic",
    label: "Anthropic Claude",
    models: [...ANTHROPIC_MODELS],
    defaultModel: "claude-opus-5-6",
    backgroundModel: "claude-haiku-4-5",
    // Measured 2026-12-16 replaying real voice turns: first word in 0.6-1.5 s
    // where Opus 5.5 took 3-10 s, at either effort; Haiku was no faster on
    // conversation and weaker.
    talkerModel: "claude-sonnet-5-5",
    envKey: "",
    capabilities: ANTHROPIC_CAPABILITIES,
    auth: AUTH_PROVIDERS.anthropic,
  },
  // The same models over a pay-as-you-go key the user saved in LAX. Its own
  // entry, not a fallback of the one above: the picker decides the credential,
  // and this one is billed (secrets-store → billable) and sized at the nominal
  // window (the api lane) where the subscription is neither.
  "anthropic-api": {
    transport: "anthropic",
    id: "anthropic-api",
    label: "Anthropic API",
    models: [...ANTHROPIC_MODELS],
    defaultModel: "claude-opus-5-6",
    backgroundModel: "claude-haiku-4-5",
    // Measured 2026-12-16 replaying real voice turns: first word in 0.6-1.5 s
    // where Opus 5.5 took 3-10 s, at either effort; Haiku was no faster on
    // conversation and weaker.
    talkerModel: "claude-sonnet-5-5",
    envKey: "ANTHROPIC_API_KEY",
    capabilities: ANTHROPIC_CAPABILITIES,
    auth: AUTH_PROVIDERS["anthropic-api"],
  },
  gemini: {
    transport: "http",
    id: "gemini",
    label: "Google Gemini",
    // GA aliases, not dated -preview-MM-DD snapshots (those get retired → 404).
    // Flash models are offered: the 2026-06-11 empty-STOP failure (2.5-flash on
    // LAX's full prompt) was the endpoint's active-tool ceiling, now capped for
    // every Gemini model in tools/tier-tool-set.ts, and the provider's own
    // catalog was already surfacing the 3.x flash line in the picker.
    // ai.google.dev (read 2026-09-27): 3.8 Flash is the current recommendation,
    // 3.1 Pro the only Pro; the 2.5 line is "limited access, not for new
    // projects"; gemini-3-pro-preview and gemini-2.0-flash are shut down.
    // gemini-2.5-pro and gemini-2.5-flash shut down 2026-12-01 (their calls
    // reroute to 3.8 Flash and 3.5 Flash-Lite); 2.5 Flash-Lite is not deprecated.
    // gemini-4-argon shut down 2026-12-15 (calls reroute to gemini-4-carbon).
    models: [
      "gemini-4-neon",
      "gemini-4-carbon",
      "gemini-4-hydrogen",
      "gemini-3.1-pro-preview",
      "gemini-3.8-flash",
      "gemini-3.7-flash",
      "gemini-3.6-flash",
      "gemini-3.5-flash",
      "gemini-3.5-flash-lite",
      "gemini-3.1-flash-lite",
      "gemini-3-flash-preview",
      "gemini-2.5-flash-lite",
    ],
    // The 2.5 line is "not for new projects": the current Pro and cheapest Flash.
    defaultModel: "gemini-3.1-pro-preview",
    backgroundModel: "gemini-3.5-flash-lite",
    baseURL: "https://generativelanguage.googleapis.com/v1beta/openai/",
    envKey: "GEMINI_API_KEY",
    capabilities: { tools: true, vision: true, streaming: true, localFiles: false, reasoning: REASONING_GEMINI },
    auth: AUTH_PROVIDERS.gemini,
  },
  cerebras: {
    transport: "http",
    id: "cerebras",
    label: "Cerebras",
    // inference-docs.cerebras.ai/models/overview, read 2026-09-27: the shared
    // catalog is these two; zai-glm-4.7 is no longer served.
    models: ["gpt-oss-120b", "qwen-3.8-27b"],
    defaultModel: "gpt-oss-120b",
    baseURL: "https://api.cerebras.ai/v1",
    envKey: "CEREBRAS_API_KEY",
    capabilities: { tools: true, vision: false, streaming: true, localFiles: false, reasoning: REASONING_OSS, structuredOutput: true },
    auth: AUTH_PROVIDERS.cerebras,
  },
  local: {
    transport: "http",
    id: "local",
    // The id stays "local" (settings.json on disk references it) but it no
    // longer means Ollama-only: models come from the src/local-runtimes/
    // discovery sweep (Ollama, LM Studio, vLLM, llama.cpp, manual adds).
    // baseURL here is the Ollama back-compat fallback; per-model runtime
    // resolution happens in the openai-compat adapter's resolve-target.
    label: "Local Models",
    models: [],
    defaultModel: "qwen2:7b",
    baseURL: (ctx) => `${ctx.ollamaUrl}/v1`,
    envKey: "",
    capabilities: { tools: "target-dependent", vision: "target-dependent", streaming: true, localFiles: false, reasoning: REASONING_OSS, structuredOutput: "target-dependent" },
    auth: AUTH_PROVIDERS.local,
  },
  "ollama-cloud": {
    transport: "http",
    id: "ollama-cloud",
    label: "Ollama Turbo (cloud)",
    models: [],
    defaultModel: "",
    // Resolved via getCloudOllamaCallTarget() in openai-compat.ts —
    // its return value already pairs baseURL with the cloud apiKey and
    // returns null when the cache is cold. baseURL here would lie
    // about that, so we mark it null-by-context.
    baseURL: () => null,
    envKey: "OLLAMA_CLOUD_API_KEY",
    capabilities: { tools: true, vision: "target-dependent", streaming: true, localFiles: false, reasoning: REASONING_OSS, structuredOutput: "target-dependent" },
    auth: AUTH_PROVIDERS["ollama-cloud"],
  },
  custom: {
    transport: "http",
    id: "custom",
    label: "Custom Provider",
    models: ["custom-model"],
    defaultModel: "custom-model",
    baseURL: (ctx) => ctx.customBaseURL || null,
    envKey: "CUSTOM_API_KEY",
    capabilities: { tools: "target-dependent", vision: "target-dependent", streaming: "target-dependent", localFiles: false, reasoning: false, structuredOutput: "target-dependent" },
    auth: AUTH_PROVIDERS.custom,
  },
};

/**
 * Models a user may pick for CHAT: the static list minus anything the provider
 * flagged as non-chat. Derived, never hand-maintained — the settings picker
 * used to keep its own copy of this list in public/js/settings-providers.js and
 * had drifted three models behind on Anthropic, missed gpt-6-astra on two
 * providers, and omitted OpenAI's own defaultModel (o3-pro) while offering four
 * models this registry does not list. That last one is not cosmetic:
 * resolveBuildModel swaps any model absent from `models` for defaultModel, so
 * the picker was offering builds that silently ran on something else.
 * The provider's default leads the list: `models` runs newest first, and a
 * pick of the top entry should land on the model the provider recommends
 * (gpt-6.3-astra topped OpenAI's list while gpt-6.2-sol is the default; owner
 * call 2026-12-14).
 */
export function chatModelsFor(id: ProviderId): string[] {
  const meta = PROVIDERS[id];
  const excluded = meta.chatExcludedModels;
  const chat = excluded ? meta.models.filter(m => !excluded.includes(m)) : [...meta.models];
  return chat.includes(meta.defaultModel) ? [meta.defaultModel, ...chat.filter(m => m !== meta.defaultModel)] : chat;
}

/**
 * The shape GET /api/providers/registry serves for one provider. Lives here so
 * the wire view and the data it projects can't drift apart in a route file.
 */
export function providerRegistryView(id: ProviderId) {
  return {
    id,
    label: PROVIDERS[id].label,
    models: PROVIDERS[id].models,
    chatModels: chatModelsFor(id),
    defaultModel: PROVIDERS[id].defaultModel,
    transport: PROVIDERS[id].transport,
  };
}

/** Type guard — narrows ProviderMeta to the http variant. */
export function isHttpProvider(
  meta: ProviderMeta,
): meta is ProviderMetaHttp {
  return meta.transport === "http";
}

/**
 * Resolve the OpenAI-compat baseURL for a provider at runtime.
 * Returns null when the provider speaks the Anthropic Messages API or when
 * required runtime config is missing (e.g., custom with no baseURL set).
 */
export function resolveBaseURL(
  id: ProviderId,
  ctx: BaseURLContext,
): string | null {
  const meta = PROVIDERS[id];
  if (!isHttpProvider(meta)) return null;
  return typeof meta.baseURL === "function" ? meta.baseURL(ctx) : meta.baseURL;
}

/** Whether the given model on the given provider opts into reasoning_effort. */
export function isReasoningModel(id: ProviderId, model: string): boolean {
  const re = PROVIDERS[id]?.capabilities.reasoning;
  return re ? re.test(model) : false;
}

/**
 * A provider's declared fast tier: its `backgroundModel` when set, else
 * `fallback`. Background work (classifiers, dream) no longer runs on it — it
 * runs on the chat model (providers/background-model.ts), because a declared
 * tier may not be served to the user's account (a ChatGPT plan refuses
 * gpt-5.4-mini, 2026-10-23). Text dispatch (llm-dispatch.ts) followed on
 * 2026-10-25. The spoken voice turn (server/voice-model.ts) is its one caller.
 */
export function backgroundModelFor(id: ProviderId, fallback: string): string {
  return PROVIDERS[id]?.backgroundModel || fallback;
}

/** The model a spoken turn talks on by default: the provider's `talkerModel`,
 *  else its fast tier (backgroundModelFor), else `fallback`. */
export function talkerModelFor(id: ProviderId, fallback: string): string {
  return PROVIDERS[id]?.talkerModel || backgroundModelFor(id, fallback);
}
