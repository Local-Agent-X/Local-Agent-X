export const PROVIDER_IDS = [
  "codex",
  "xai",
  "openai",
  "anthropic",
  "anthropic-api",
  "local",
  "ollama-cloud",
  "gemini",
  "custom",
] as const;

export type ProviderId = typeof PROVIDER_IDS[number];

/**
 * A stored provider id as LAX names it today. "ollama" is an old name for
 * `local`: the settings schema offered it to the agent as a chat provider from
 * 2026-05-19 to 2026-12-26, so a settings file or a job may still hold it.
 * Read a stored id through here before deciding on it; the file is left as it is.
 */
export function canonicalProviderId<T extends string | undefined>(id: T): T | "local" {
  return id === "ollama" ? "local" : id;
}

/**
 * Why a stored provider choice cannot run, for the user, when its id is not a
 * provider LAX has: one it stopped supporting, or a hand-edited settings file.
 * Null when it is one (or nothing was chosen). Nothing stands in for it: a turn
 * on a provider the user did not pick is never the answer to a stale choice.
 */
export function unavailableProviderMessage(id: string | undefined): string | null {
  if (!id || (PROVIDER_IDS as readonly string[]).includes(canonicalProviderId(id))) return null;
  return `The AI provider "${id}" is not available in Local Agent X. Nothing was sent to another provider in its place. Pick another provider and try again.`;
}

/**
 * The two Anthropic picker entries share one runtime (the native Messages
 * API adapter) and differ only in the credential: "anthropic" is the Claude
 * subscription sign-in, "anthropic-api" a pay-as-you-go key saved in LAX's
 * secrets store. Every routing decision keyed on the runtime uses this; every
 * decision keyed on the credential (billing, window sizing, which token the
 * transport carries) must NOT — the two ids are distinct there on purpose.
 */
export function isAnthropicProvider(p: string): p is "anthropic" | "anthropic-api" {
  return p === "anthropic" || p === "anthropic-api";
}

// Providers whose models support function-calling but chronically UNDER-call
// tools — they answer from their own knowledge instead of reaching for a tool
// the task needs (Grok/SuperGrok is trained chat-first). For these we force
// known-recall tools the model would otherwise skip. Distinct from
// hasNoToolSupport() in providers/types.ts, which means the endpoint can't do
// tools at all.
const TOOL_SHY_PROVIDERS = new Set<ProviderId>(["xai"]);

export function providerUndercallsTools(p: string): boolean {
  return (TOOL_SHY_PROVIDERS as Set<string>).has(p);
}
