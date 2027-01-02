/**
 * Which AI providers this computer is connected to, as the phone's Settings lists
 * them: each one's state, and whether the phone may sign in to it or out of it now. Whether a
 * credential is there is the provider's own adapter's answer (auth/auth-provider.ts);
 * what has become of a sign-in is auth/refresh.ts's and the inbox notice's.
 */
import type { AiConnection, AiConnectStep } from "../broker-transport/vendor/index.js";
import type { HasCredentialCtx } from "../auth/auth-provider.js";
import { anthropicCliSignIn, loadAnthropicTokens } from "../auth/anthropic.js";
import { signInIsDead } from "../auth/refresh.js";
import { signOutObstacle } from "../auth/sign-out.js";
import { onSignInLost, type SignInProvider } from "../auth/sign-in-notice.js";
import { loadXaiTokens } from "../auth/xai.js";
import { signInLostNoticeIsOpen } from "../inbox/producers.js";
import type { SecretsStore } from "../secrets.js";
import { getLocalRuntimes } from "../local-runtimes/index.js";
import type { ProviderId } from "./provider-ids.js";
import { PROVIDERS } from "./registry.js";

/** How each provider is connected. A subscription says what its sign-in ends on when the
 *  browser is the phone's, the likeliest first: Claude's page shows a code; ChatGPT's ends
 *  on an address of this computer's; Grok's does too, or shows the code when it sees that
 *  nothing answers there. */
type Kind =
  | { method: "subscription"; provider: SignInProvider; label: string; finish: AiConnectStep[] }
  | { method: "key" }
  | { method: "local" };

/** In the order the phone lists them. Typed by ProviderId, so a new provider says what it is. */
const KINDS: Record<ProviderId, Kind> = {
  anthropic: { method: "subscription", provider: "anthropic", label: "Claude", finish: ["paste_code"] },
  codex: { method: "subscription", provider: "codex", label: "ChatGPT", finish: ["paste_address"] },
  xai: { method: "subscription", provider: "xai", label: "Grok", finish: ["paste_address", "paste_code"] },
  "anthropic-api": { method: "key" },
  openai: { method: "key" },
  gemini: { method: "key" },
  "ollama-cloud": { method: "key" },
  custom: { method: "key" },
  local: { method: "local" },
};

/** The sign-in the phone may run for `id`, or null: not a provider, or one that needs a key. */
export function phoneSignInOf(id: string): { provider: SignInProvider; label: string; finish: AiConnectStep[] } | null {
  const kind = Object.hasOwn(KINDS, id) ? KINDS[id as ProviderId] : null;
  return kind?.method === "subscription" ? kind : null;
}

function connectionOf(id: ProviderId, ctx: HasCredentialCtx): AiConnection {
  const kind = KINDS[id];
  const base = { id, label: PROVIDERS[id].label, connect: [], disconnect: false };
  // Its adapter always has a "credential", so what was found running decides (as for the model picker).
  if (kind.method === "local") return { ...base, method: "local", state: getLocalRuntimes()?.length ? "connected" : "not_connected" };
  const has = PROVIDERS[id].auth.hasCredential(ctx);
  if (kind.method === "key") return { ...base, method: "key", state: has ? "connected" : "not_connected" };

  const { provider, label, finish } = kind;
  // Grok takes an API key too, which goes on working without a sign-in or beside a dead one.
  // Beside a dead Claude sign-in a turn runs on the Claude CLI's login, while that works.
  const cliLogin = id === "anthropic" ? anthropicCliSignIn() : "none";
  const isDead = signInIsDead(provider) && !(cliLogin === "usable" && loadAnthropicTokens()?.method === "oauth");
  if (id === "xai" && ctx.secretsStore.get("XAI_API_KEY") && (isDead || !loadXaiTokens())) return { ...base, label, method: "key", state: "connected" };
  if (has && !isDead) return { ...base, label, method: "subscription", state: "connected", disconnect: signOutObstacle(provider) === null };
  // A lost Grok sign-in is deleted, so only the notice remembers it.
  // A Claude CLI login that ran out is not one the user made here: it is left unsaid.
  const isLost = has || signInLostNoticeIsOpen(provider);
  return { ...base, label, method: "subscription", state: isLost ? "sign_in_again" : "not_connected", connect: finish, disconnect: isLost && signOutObstacle(provider) === null };
}

/** How the list shows `id` now. */
export const aiConnection = connectionOf;

export function aiConnections(ctx: HasCredentialCtx): AiConnection[] {
  return (Object.keys(KINDS) as ProviderId[]).map((id) => connectionOf(id, ctx));
}

/** Whether `id` is connected and works, as far as this computer knows. */
export function isAiConnected(id: ProviderId, ctx: HasCredentialCtx): boolean {
  return connectionOf(id, ctx).state === "connected";
}

/** Call `changed` when a provider's API key is saved or removed, wherever that was done, and
 *  when a sign-in is lost. Signing in and out say so themselves (sign-in-flows.ts). */
export function watchAiConnections(secretsStore: Pick<SecretsStore, "onAvailabilityChange">, changed: () => void): () => void {
  const keys = new Set(Object.values(PROVIDERS).map(({ envKey }) => envKey).filter(Boolean));
  const stops = [secretsStore.onAvailabilityChange(({ name }) => { if (keys.has(name)) changed(); }), onSignInLost(changed)];
  return () => { for (const stop of stops) stop(); };
}
