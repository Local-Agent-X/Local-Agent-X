/**
 * resolveProviderContext — resolve the user's currently-selected provider and
 * its credential for lightweight, non-chat callers (LLM-as-classifier calls,
 * one-shot dispatches) that need the SAME provider/auth the chat path uses but
 * NOT the full canonical-loop turn machinery.
 *
 * This is the consolidation point the provider registry header tracks: the
 * "settings → credential" half of provider resolution used to be hand-rolled
 * in classifiers/classify-with-llm.ts as a 6-way `if/else` over resolveCredential.
 * The chat seam (agent-request/resolve-provider.ts) already reads provider
 * metadata + credentials through the registry + the auth seam; this helper
 * gives the classifier path the same single source of truth without dragging
 * the chat resolver's auto-detect / override / codex-side-key logic (which is
 * specific to full agent turns) into a throwaway classification call.
 *
 * Scope, deliberately narrow:
 *   - Resolves the provider the main work runs on: the pinned one of the chat
 *     being worked for (private-session.ts pinnedChatInScope), else the one
 *     selected in settings.json. One the user chose and that has no usable
 *     credential is never swapped for another: chat refuses the turn, and its
 *     side work gets null, with the user told once (waiting-work.ts). Only
 *     where nothing was ever chosen does the chat resolver's own pick apply
 *     (credential-reroute.ts), as it does for the chat.
 *   - Resolves the credential through the canonical `resolveCredential` auth
 *     seam, so OAuth / env / SecretsStore quirks live in one place.
 *   - Does NOT decide a default model. Model selection is caller policy:
 *     chat wants the capable registry default; classifiers want a cheaper
 *     floor, and `dispatch()` self-defaults the OpenAI-compat providers. The
 *     caller layers its own model choice on top of `model` (the user's
 *     configured model, or "" when unset).
 *
 * ADR-0001: this module intentionally has NO dependency on retry-context.ts /
 * retry-telemetry.ts — it is pure settings + auth resolution.
 */
import { loadSettings } from "../settings.js";
import { resolveCredential } from "../auth/resolve.js";
import { renewalFailureOf } from "../auth/renewal-outcome.js";
import { isLocalOnlyMode } from "../local-only-policy.js";
import { getSecretsStoreSingleton } from "../secrets.js";
import { createLogger } from "../logger.js";
import { PROVIDER_IDS, canonicalProviderId, unavailableProviderMessage, type ProviderId } from "./provider-ids.js";
import { PROVIDERS } from "./registry.js";
import { rerouteToCredentialedProvider } from "./credential-reroute.js";
import { tellWorkWaits } from "./waiting-work.js";
import { pinnedChatInScope, privateSessionInScope } from "../session/private-session.js";
import { pinnedRequestOverrides, sessionModelPins } from "../session/model-pin.js";

const logger = createLogger("providers.resolve-provider-context");

export interface ProviderContext {
  /** Lower-cased provider id from settings.json (e.g. "anthropic", "codex"). */
  provider: string;
  /** Resolved credential / token for the provider. Never empty — null is
   *  returned instead when no usable credential exists. */
  apiKey: string;
  /** The user's configured model from settings.json, or "" when unset.
   *  Callers apply their own default policy on top of this. */
  model: string;
}

const isProviderId = (s: string): s is ProviderId =>
  (PROVIDER_IDS as readonly string[]).includes(s);

/**
 * Resolve {provider, apiKey, model} for the user's currently-selected
 * provider. Returns null when no usable credential is configured — callers
 * treat that as "no provider available" and fall back (regex/heuristic for
 * classifiers). Re-reads settings on every call so a provider switch in the
 * UI takes effect on the next invocation. `chat`: resolve what that chat runs
 * on, its own pinned model where it has one (session/model-pin.ts); without it,
 * the chat whose work this is.
 */
export async function resolveProviderContext(chat: string | null = pinnedChatInScope()): Promise<ProviderContext | null> {
  let provider = "anthropic";
  let model = "";
  const s = loadSettings() as { provider?: string; model?: string };
  if (s.provider) provider = canonicalProviderId(String(s.provider).toLowerCase());
  if (s.model) model = String(s.model);
  const { providerOverride: pinned, modelOverride } = chat ? pinnedRequestOverrides(chat) : {};
  if (pinned) { provider = pinned; model = modelOverride ?? PROVIDERS[pinned].defaultModel; }
  // A private chat's side work runs on the chat's own model, and only when
  // that is on this machine: no fallback to a cloud one (session/private-session.ts).
  const privateId = privateSessionInScope();
  if (privateId) {
    const pin = sessionModelPins().get(privateId);
    if (pin) { provider = pin.provider; model = pin.model; }
    if (provider !== "local") return null;
  }
  // Chat refuses a provider LAX does not have (agent-request/resolve-provider.ts),
  // so there is no effective provider for this work to follow.
  if (unavailableProviderMessage(provider)) {
    logger.debug(`'${provider}' is not a provider LAX has: no side call runs`);
    return null;
  }

  let apiKey = "";
  try {
    if (provider === "local") {
      // Local Ollama needs no real credential — the OpenAI-compat client
      // only requires a non-empty placeholder. Matches the chat path's
      // treatment of local transports.
      apiKey = "ollama";
    } else if (isProviderId(provider)) {
      const r = await resolveCredential(provider);
      apiKey = r?.credential || "";
    }
  } catch {
    /* fall through to the no-credential return below */
  }

  if (apiKey) return { provider, apiKey, model };

  if (s.provider || pinned) {
    sayItWaits(provider);
    return null;
  }

  // Nothing was ever chosen: the provider the chat resolver would pick. Still
  // returns null when NO provider is credentialed.
  return resolveReroutedContext(provider);
}

async function resolveReroutedContext(selected: string): Promise<ProviderContext | null> {
  const store = getSecretsStoreSingleton();
  if (!store) return null; // can't probe credentials before the vault boots
  const requested: ProviderId | "" = isProviderId(selected) ? selected : "";
  const { provider: effective } = rerouteToCredentialedProvider(requested, (p) =>
    PROVIDERS[p].auth.hasCredential({ secretsStore: store }),
  );
  if (effective === selected) return null; // nothing new to try

  let apiKey = "";
  try {
    const r = await resolveCredential(effective);
    apiKey = r?.credential || "";
  } catch {
    /* fall through — no usable credential on the fallback either */
  }
  if (!apiKey) return null;
  logReroute(selected, effective);
  // The settings model belongs to the SELECTED provider — blank it so callers
  // apply the effective provider's own default (mirrors the chat reroute,
  // which drops the orphaned model the same way).
  return { provider: effective, apiKey, model: "" };
}

// Reroute logging: the chat path warns per resolve, but this seam fires on
// every classifier call — info ONCE per process per (from→to) pair, debug
// thereafter, so a dead settings provider doesn't spam the log.
const loggedReroutes = new Set<string>();
/** The chosen provider has no credential. Not news when the network is at fault, or when cloud
 *  providers are switched off. */
function sayItWaits(provider: string): void {
  logger.debug(`'${provider}' has no usable credential: this side call does not run, and is not moved to another provider`);
  if (renewalFailureOf(provider) !== "unreachable" && !isLocalOnlyMode()) tellWorkWaits(provider);
}
function logReroute(from: string, to: string): void {
  const key = `${from}→${to}`;
  const line =
    `provider switch: '${from}' unavailable (no usable credential) — ` +
    `classifier context rerouted to '${to}'.`;
  if (loggedReroutes.has(key)) {
    logger.debug(line);
    return;
  }
  loggedReroutes.add(key);
  logger.info(line);
}
