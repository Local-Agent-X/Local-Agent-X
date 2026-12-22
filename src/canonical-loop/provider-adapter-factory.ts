import { createHash } from "node:crypto";
import type { CredentialSource } from "../auth/auth-provider.js";
import type {
  DelegatedProviderRuntime,
  DelegatedRuntimeTarget,
  ExactDelegatedRuntimeDescriptor,
} from "../ops/types.js";
import { isAnthropicProvider, type ProviderId } from "../providers/provider-ids.js";
import { isReasoningModel } from "../providers/registry.js";
import {
  assertSurface, isCredentialSource, isFingerprint, isProviderId, isRuntime,
  isTarget, sameTargetKind,
} from "./runtime-identity-guards.js";
import type { LocalModelCapabilityProfile } from "../local-runtimes/index.js";
import type { AdapterFactory } from "./runtime.js";
import { API_BASE as ANTHROPIC_API_BASE } from "../anthropic-client/request.js";
import { anthropicEffortLevels, type AnthropicEffort } from "../anthropic-models.js";
import { effortForAnthropic, normalizeReasoningEffort, type ReasoningEffort } from "../providers/reasoning-effort.js";
import { getSetting } from "../settings.js";
import { CODEX_URL } from "../codex-client/types.js";
import { GEMINI_BASE } from "./adapters/gemini-native-transport.js";
import {
  assertPersistedTargetCapabilitySnapshot,
  captureTargetCapabilitySnapshot,
} from "./target-capability-snapshot.js";
import { validatedHostGateway } from "./container-connectivity.js";
export { captureTargetCapabilitySnapshot } from "./target-capability-snapshot.js";

interface ProviderRuntimeOptions {
  apiKey: string;
  authSource: CredentialSource;
  customBaseURL?: string;
}

interface ProviderAdapterOptions extends ProviderRuntimeOptions {
  systemPrompt?: string;
  temperature?: number;
  maxTokens?: number;
  sessionId?: string;
  preferAnthropicDirectHttp?: boolean;
  requireToolOnFirstTurn?: boolean;
  /** Short-path profile (voice / classifier lanes): skip silent reasoning
   *  before the reply. Mapped per-runtime — Anthropic omits the thinking
   *  config, Codex/OpenAI-compat force reasoning effort "low", Gemini turns
   *  its thinking flag off. */
  disableThinking?: boolean;
  /** Reasoning-depth dial. Anthropic sends it as `output_config.effort`;
   *  runtimes with no effort field treat "low" as the same short path
   *  disableThinking selects (see shortPath below). */
  effort?: AnthropicEffort;
  /** Anthropic-only prompt-cache knobs — see AnthropicAdapterOptions. Other
   *  runtimes ignore them (their caching is automatic/server-side; the
   *  stable-prefix-first prompt ordering helps those on its own). */
  systemStablePrefixLen?: number;
  cacheConversation?: boolean;
  systemTailInMessages?: boolean;
  /** The reply is read aloud (voice). Claude's notes between tool calls then
   *  stay with its reasoning (AnthropicAdapterOptions.spokenReply); the other
   *  runtimes have no such notes, their words to the user are reply text. */
  spokenReply?: boolean;
  /** The user's reasoning setting, as a typed chat turn sends it (the short
   *  path above still wins). Absent, the saved setting is read. */
  reasoningEffort?: ReasoningEffort;
  /** The tool the turn's first request is pinned to, as chat pins it. */
  forcedToolChoice?: { type: "tool"; name: string };
}

/**
 * Runtimes other than Anthropic have no `output_config.effort` — they have one
 * short-path switch each (Codex/OpenAI-compat: reasoning_effort "low"; Gemini:
 * a thinking boolean). A caller asking for LOW effort is asking for exactly
 * what `disableThinking` asks for there: minimal reasoning before the reply.
 * Mapping both onto one predicate is what lets the voice lane move from the
 * boolean to low effort — needed because Anthropic's disabled-thinking mode
 * can strand a tool call in visible text — without silently restoring full
 * reasoning latency on Codex/Gemini/OpenAI voice turns. Levels above "low"
 * leave those runtimes on their own defaults: `medium`/`xhigh`/`max` have no
 * faithful equivalent there, and inventing one would be a silent re-tune.
 */
function shortPath(options: ProviderAdapterOptions): boolean {
  return options.disableThinking === true || options.effort === "low";
}

export class RuntimeIdentityMismatchError extends Error {
  constructor(public readonly code: string, message = `delegated runtime identity mismatch: ${code}`) {
    super(message);
    this.name = "RuntimeIdentityMismatchError";
  }
}

function identityMismatch(code: string): never {
  throw new RuntimeIdentityMismatchError(code);
}

type RuntimeIdentity = Omit<ExactDelegatedRuntimeDescriptor, "kind" | "adapter" | "sessionId" | "parentSessionId" | "surface" | "integrity">;

/** The session an op's record binds to (`canonical.sessionId`): the submitting
 *  conversation when the descriptor names one, else the worker's own runtime
 *  session. Recovery and backend eligibility compare against THIS, so a worker
 *  whose tool runtime runs under its op id still matches its parent-bound record. */
export function descriptorOwnerSessionId(descriptor: Pick<ExactDelegatedRuntimeDescriptor, "sessionId" | "parentSessionId">): string | undefined {
  return descriptor.parentSessionId ?? descriptor.sessionId;
}

export interface ResolvedProviderRuntime {
  identity: RuntimeIdentity;
  apiKey: string;
  baseURL?: string;
  localModelCapabilityProfile: LocalModelCapabilityProfile | null;
}

export async function resolveProviderRuntime(
  provider: ProviderId,
  model: string,
  options: ProviderRuntimeOptions,
): Promise<ResolvedProviderRuntime> {
  if (!model.trim()) throw new Error(`provider ${provider} resolved an empty model`);
  if (isAnthropicProvider(provider)) return directIdentity(provider, model, "anthropic", options);
  if (provider === "codex") return directIdentity(provider, model, "codex", options);
  if (provider === "gemini") return directIdentity(provider, model, "gemini-native", options);

  const target = await resolveOpenAITarget(provider, model, options);
  if (!target) throw new Error(`provider ${provider} has no usable OpenAI-compat target`);
  const credentialProvider = provider === "local" && target.cloud ? "ollama-cloud" : provider;
  const runtimeIdentity = {
    provider,
    credentialProvider,
    authSource: options.authSource,
    model,
    runtime: "openai-compat" as const,
    target: target.identity,
  };
  return {
    identity: {
      ...runtimeIdentity,
      capabilitySnapshot: captureTargetCapabilitySnapshot(runtimeIdentity, target.modelProfile ?? null),
    },
    apiKey: target.apiKey,
    baseURL: target.baseURL,
    localModelCapabilityProfile: provider === "local" ? target.modelProfile ?? null : null,
  };
}

function directIdentity(
  provider: ProviderId,
  model: string,
  runtime: DelegatedProviderRuntime,
  options: ProviderRuntimeOptions,
): ResolvedProviderRuntime {
  const target: DelegatedRuntimeTarget = {
    kind: "provider-registry",
    endpointFingerprint: endpointFingerprint(providerRegistryEndpoint(provider)),
  };
  const runtimeIdentity = {
    provider,
    credentialProvider: provider,
    authSource: options.authSource,
    model,
    runtime,
    target,
  };
  return {
    identity: {
      ...runtimeIdentity,
      capabilitySnapshot: captureTargetCapabilitySnapshot(runtimeIdentity, null),
    },
    apiKey: options.apiKey,
    localModelCapabilityProfile: null,
  };
}

export async function createProviderAdapterFactory(
  identity: Omit<ExactDelegatedRuntimeDescriptor, "kind" | "adapter">,
  options: ProviderAdapterOptions,
): Promise<AdapterFactory> {
  assertRuntimeMatchesProvider(identity.provider, identity.runtime, identity.target);
  if (identity.target.kind === "provider-registry" && identity.runtime !== "openai-compat") {
    assertFingerprint(providerRegistryEndpoint(identity.provider), identity.target.endpointFingerprint);
  }
  if (identity.authSource !== options.authSource) identityMismatch("auth_source_changed");
  // The think level when the caller gives none: the owner's setting, the one a
  // typed chat turn uses (chat-runner/register-adapter.ts). Background runs
  // (agent_spawn workers, cron, reviewers, resumed ops) gave none, so Claude ran
  // at the vendor default, high on Fable: steps of 40k+ hidden reasoning tokens
  // and workers that took hours under a "medium" setting (2026-12-13).
  const thinkLevel = options.reasoningEffort ?? normalizeReasoningEffort(getSetting("reasoningEffort"));
  if (identity.runtime === "anthropic") {
    if (!options.apiKey) throw new Error("persisted Anthropic credential is unavailable");
    const [{ createAnthropicAdapter }, { defaultAnthropicTransport }] = await Promise.all([
      import("./adapters/anthropic.js"),
      import("./adapters/anthropic-transport.js"),
    ]);
    const transport = defaultAnthropicTransport({ credential: options.apiKey, source: identity.authSource });
    return () => createAnthropicAdapter({
      model: identity.model,
      systemPrompt: options.systemPrompt,
      sessionId: options.sessionId ?? identity.sessionId,
      maxTokens: options.maxTokens,
      preferDirectHttp: options.preferAnthropicDirectHttp,
      disableThinking: options.disableThinking,
      effort: options.effort ?? (options.disableThinking ? undefined : effortForAnthropic(thinkLevel, anthropicEffortLevels(identity.model))),
      systemStablePrefixLen: options.systemStablePrefixLen,
      cacheConversation: options.cacheConversation,
      systemTailInMessages: options.systemTailInMessages,
      spokenReply: options.spokenReply,
      forcedToolChoice: options.forcedToolChoice,
      transport,
    });
  }
  if (identity.runtime === "codex") {
    if (!options.apiKey) throw new Error("persisted Codex credential is unavailable");
    const [{ createCodexAdapter }, { defaultCodexTransport }] = await Promise.all([
      import("./adapters/codex.js"),
      import("./adapters/codex-transport.js"),
    ]);
    const transport = defaultCodexTransport({ credential: options.apiKey, source: identity.authSource });
    return () => createCodexAdapter({
      model: identity.model,
      systemPrompt: options.systemPrompt,
      sessionId: options.sessionId ?? identity.sessionId,
      // Short path, cross-provider: Codex has no thinking on/off switch — the
      // equivalent is forcing low reasoning effort ("low", not "minimal":
      // gpt-5.6 rejects minimal). Otherwise the caller's setting, or the
      // owner's when it gives none.
      reasoningEffort: shortPath(options) ? "low" : thinkLevel,
      forcedToolChoice: options.forcedToolChoice,
      transport,
    });
  }
  if (identity.runtime === "gemini-native") {
    if (!options.apiKey) throw new Error("persisted Gemini provider credential is unavailable");
    const { createGeminiNativeAdapter } = await import("./adapters/gemini-native.js");
    return () => createGeminiNativeAdapter({
      model: identity.model,
      apiKey: options.apiKey,
      systemPrompt: options.systemPrompt,
      temperature: options.temperature,
      // Short path, cross-provider: Gemini's knob is this boolean; it has no
      // effort level, so the think level above does not reach it.
      thinking: !shortPath(options) && isReasoningModel("gemini", identity.model),
      sessionId: options.sessionId ?? identity.sessionId,
      forcedToolChoice: options.forcedToolChoice,
    });
  }

  const baseURL = await resolvePersistedTarget(identity, options);
  if (!options.apiKey && identity.credentialProvider !== "local") {
    throw new Error(`persisted provider ${identity.provider} credential is unavailable`);
  }
  const { createOpenAICompatAdapter } = await import("./adapters/openai-compat.js");
  return () => createOpenAICompatAdapter({
    model: identity.model,
    baseURL,
    apiKey: options.apiKey || "ollama",
    systemPrompt: options.systemPrompt,
    temperature: options.temperature,
    maxTokens: options.maxTokens,
    sessionId: options.sessionId ?? identity.sessionId,
    requireToolOnFirstTurn: options.requireToolOnFirstTurn,
    // Short path, cross-provider: forwarded as reasoning_effort "low" on the
    // wire; the HTTP adapter capability-gates it away for models that 400 on
    // the parameter, so local/older models are unaffected.
    reasoningEffort: shortPath(options) ? "low" : thinkLevel,
    forcedToolChoice: options.forcedToolChoice,
  });
}

export function assertExactDelegatedRuntime(value: unknown): asserts value is ExactDelegatedRuntimeDescriptor {
  const d = value as Partial<ExactDelegatedRuntimeDescriptor> & { baseURL?: unknown } | null;
  if (!d || d.kind !== "delegated-op" || d.adapter !== "provider-exact") throw new Error("legacy or missing delegated runtime identity");
  if ("baseURL" in d) throw new Error("persisted delegated runtime must not carry an executable URL");
  if (!isProviderId(d.provider) || !isProviderId(d.credentialProvider) || typeof d.model !== "string" || !d.model.trim()) throw new Error("invalid delegated provider/model identity");
  if (!isCredentialSource(d.authSource) || !isRuntime(d.runtime)) throw new Error("invalid delegated credential/runtime identity");
  if (d.sessionId !== undefined && typeof d.sessionId !== "string") throw new Error("invalid delegated session identity");
  if (d.parentSessionId !== undefined && typeof d.parentSessionId !== "string") throw new Error("invalid delegated parent session identity");
  if (d.integrity?.scheme !== "hmac-sha256-v1" || !isFingerprint(d.integrity.mac)) throw new Error("invalid delegated runtime integrity metadata");
  if (d.surface !== undefined) assertSurface(d.surface);
  if (!isTarget(d.target)) throw new Error("invalid delegated runtime target");
  assertRuntimeMatchesProvider(d.provider, d.runtime, d.target);
  if (d.capabilitySnapshot !== undefined) {
    assertPersistedTargetCapabilitySnapshot(d.capabilitySnapshot, {
      provider: d.provider,
      model: d.model,
      target: d.target,
    });
  }
  const credentialMatches = d.credentialProvider === d.provider
    || (d.provider === "local" && d.credentialProvider === "ollama-cloud");
  if (!credentialMatches) throw new Error("persisted credential provider does not match provider runtime");
  if (d.credentialProvider === "local" && d.authSource !== "sentinel") throw new Error("local runtime must use sentinel authentication");
}

async function resolvePersistedTarget(
  identity: Omit<ExactDelegatedRuntimeDescriptor, "kind" | "adapter">,
  options: ProviderRuntimeOptions,
): Promise<string> {
  if (identity.target.kind === "ollama-cloud") {
    const { getRuntimeConfig } = await import("../config.js");
    const configured = `${getRuntimeConfig().ollamaCloudUrl.replace(/\/+$/, "")}/v1`;
    assertFingerprint(configured, identity.target.endpointFingerprint);
    return configured;
  }
  if (identity.target.kind === "local-runtime") {
    const local = await import("../local-runtimes/index.js");
    let runtime = local.getLocalRuntimeById(identity.target.runtimeId);
    if (!runtime) {
      await local.refreshLocalRuntimes();
      runtime = local.getLocalRuntimeById(identity.target.runtimeId);
    }
    if (!runtime || !runtime.models.some(candidate => candidate.id === identity.model)) {
      throw new Error("persisted local runtime/model is no longer admitted");
    }
    assertFingerprint(runtime.chatBaseUrl, identity.target.endpointFingerprint);
    return rewriteVerifiedLocalEndpointForContainer(runtime.chatBaseUrl);
  }
  const target = await resolveOpenAITarget(identity.provider, identity.model, options);
  if (!target || !sameTargetKind(identity.target, target.identity)) {
    identityMismatch("target_kind_changed");
  }
  if ("endpointFingerprint" in identity.target) assertFingerprint(target.baseURL, identity.target.endpointFingerprint);
  return identity.provider === "local"
    ? rewriteVerifiedLocalEndpointForContainer(target.baseURL)
    : target.baseURL;
}

export function rewriteVerifiedLocalEndpointForContainer(raw: string): string {
  let gateway: string | null;
  try { gateway = validatedHostGateway(); }
  catch { throw new RuntimeIdentityMismatchError("container_gateway_invalid"); }
  if (!gateway) return raw;
  const url = new URL(raw);
  if (!["localhost", "127.0.0.1", "[::1]", "::1"].includes(url.hostname.toLowerCase())) {
    throw new RuntimeIdentityMismatchError("container_gateway_non_loopback");
  }
  url.hostname = gateway;
  return url.href.replace(/\/$/, raw.endsWith("/") ? "/" : "");
}

async function resolveOpenAITarget(
  provider: ProviderId,
  model: string,
  options: Pick<ProviderRuntimeOptions, "apiKey" | "customBaseURL">,
): Promise<{ baseURL: string; apiKey: string; modelProfile?: LocalModelCapabilityProfile; identity: DelegatedRuntimeTarget; cloud: boolean } | null> {
  const { resolveOpenAICompatTarget } = await import("./adapters/openai-compat.js");
  const target = await resolveOpenAICompatTarget(provider, options, model);
  if (!target) return null;
  const fingerprint = endpointFingerprint(target.baseURL);
  if (provider === "custom") {
    const { isLoopbackOrPrivateUrl } = await import("../local-only-policy.js");
    return {
      ...target,
      identity: {
        kind: "custom-config",
        endpointFingerprint: fingerprint,
        locality: isLoopbackOrPrivateUrl(target.baseURL) ? "local" : "remote",
      },
      cloud: false,
    };
  }
  if (provider === "ollama-cloud") return { ...target, identity: { kind: "ollama-cloud", endpointFingerprint: fingerprint }, cloud: true };
  if (provider === "local") {
    const { isCloudModel } = await import("../ollama-cloud.js");
    if (isCloudModel(model)) return { ...target, identity: { kind: "ollama-cloud", endpointFingerprint: fingerprint }, cloud: true };
    const runtimeId = target.modelProfile?.runtimeId;
    const identity: DelegatedRuntimeTarget = runtimeId
      ? { kind: "local-runtime", runtimeId, endpointFingerprint: fingerprint }
      : { kind: "local-config", endpointFingerprint: fingerprint };
    return { ...target, identity, cloud: false };
  }
  return {
    ...target,
    identity: { kind: "provider-registry", endpointFingerprint: fingerprint },
    cloud: false,
  };
}

function assertRuntimeMatchesProvider(provider: ProviderId, runtime: DelegatedProviderRuntime, target: unknown): void {
  const expected: DelegatedProviderRuntime = isAnthropicProvider(provider) ? "anthropic"
    : provider === "codex" ? "codex"
      : provider === "gemini" ? "gemini-native" : "openai-compat";
  if (runtime !== expected) identityMismatch("provider_runtime_changed");
  if (!isTarget(target)) identityMismatch("target_invalid");
  if (runtime !== "openai-compat" && target.kind !== "provider-registry") identityMismatch("direct_target_changed");
  if (provider === "custom" && target.kind !== "custom-config") identityMismatch("custom_target_changed");
  if (provider === "ollama-cloud" && target.kind !== "ollama-cloud") identityMismatch("ollama_cloud_target_changed");
  if (provider === "local" && !["local-runtime", "local-config", "ollama-cloud"].includes(target.kind)) identityMismatch("local_target_changed");
}

function endpointFingerprint(raw: string): string {
  let url: URL;
  try { url = new URL(raw); } catch { identityMismatch("endpoint_invalid"); }
  if (url.protocol !== "http:" && url.protocol !== "https:") identityMismatch("endpoint_protocol_changed");
  if (url.username || url.password || url.search || url.hash) identityMismatch("endpoint_shape_changed");
  return createHash("sha256").update(url.href).digest("hex");
}

function assertFingerprint(raw: string, expected: string): void {
  if (endpointFingerprint(raw) !== expected) {
    throw new RuntimeIdentityMismatchError(
      "endpoint_fingerprint_changed",
      "canonical provider endpoint changed since submission",
    );
  }
}

function providerRegistryEndpoint(provider: ProviderId): string {
  if (isAnthropicProvider(provider)) return ANTHROPIC_API_BASE;
  if (provider === "codex") return CODEX_URL;
  if (provider === "gemini") return GEMINI_BASE;
  throw new Error(`provider ${provider} has no direct endpoint identity`);
}
