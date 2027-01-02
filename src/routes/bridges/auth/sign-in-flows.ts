/**
 * What a subscription sign-in does beyond its own flow (src/auth/), the same
 * from every route that runs one: Settings → Account (the routes beside this
 * file) and the paired phone (routes/ai-connections.ts). A finished one closes
 * the "signed out" notice and has open pages read again.
 */
import { CODEX_BASE_URL } from "../../../codex-client/types.js";
import { noteSignInHealthy, type SignInProvider } from "../../../auth/sign-in-notice.js";
import { createLogger } from "../../../logger.js";
import type { ServerContext } from "../../../server-context.js";

const logger = createLogger("routes.bridges.auth");

export type SignInCtx = Pick<ServerContext, "security" | "broadcastAll">;

/** A provider was connected or disconnected: open pages re-read what is. */
export function aiConnectionsChanged(ctx: Pick<SignInCtx, "broadcastAll">): void {
  ctx.broadcastAll({ type: "settings_changed", settings: { aiConnections: true } });
}

/** The user signed in to `provider`, and its credential is stored. */
export function signedIn(ctx: Pick<SignInCtx, "broadcastAll">, provider: SignInProvider): void {
  logger.info(`${provider} sign-in completed`);
  noteSignInHealthy(provider);
  aiConnectionsChanged(ctx);
}

/** Claude: ends on a code its page shows, given to finishClaudeSignIn. */
export async function startClaudeSignIn(): Promise<{ authUrl: string }> {
  const { startAnthropicCliOAuth } = await import("../../../auth/anthropic-login.js");
  return startAnthropicCliOAuth();
}

export async function finishClaudeSignIn(ctx: SignInCtx, pasted: string): Promise<void> {
  const { completeAnthropicCliOAuth } = await import("../../../auth/anthropic-login.js");
  await completeAnthropicCliOAuth(pasted);
  signedIn(ctx, "anthropic");
}

/** ChatGPT: ends by itself when this computer's browser comes back, or with the
 *  address another one ended on (pasteOAuthRedirect); either way the rest is done
 *  here. `ready` rejects when the port the redirect names is taken. */
export async function startChatGptSignIn(ctx: SignInCtx, opts: { timeoutMs?: number } = {}): Promise<{ authUrl: string; ready: Promise<unknown> }> {
  const { initiateOAuthLogin } = await import("../../../auth/index.js");
  const { authUrl, promise, ready } = initiateOAuthLogin(opts);
  promise.then(() => {
    // Signing in with ChatGPT is the consent the web-access allowlist
    // records for the backend the subscription's tools call (images), as
    // connecting a built-in integration allows its API host: under strict
    // web access a run with nobody to click "Allow & retry" is otherwise
    // blocked at the first call. Chat itself is provider transport, not
    // gated by this list.
    ctx.security.egress.allow(new URL(CODEX_BASE_URL).hostname);
    ctx.broadcastAll({ type: "settings_changed", settings: { egress: ctx.security.egress.snapshot() } });
    signedIn(ctx, "codex");
  }).catch((e) => logger.warn("OAuth login failed:", e.message));
  return { authUrl, ready };
}

/** Grok: ends like ChatGPT's, or with what the user pasted (finishXaiSignIn).
 *  Opens no browser: whose browser it is, the caller knows. */
export async function startXaiSignIn(ctx: SignInCtx): Promise<{ authUrl: string }> {
  const { initiateXaiLogin } = await import("../../../auth/xai-login.js");
  const { authUrl, promise } = await initiateXaiLogin();
  promise.then(() => signedIn(ctx, "xai")).catch((e) => logger.warn("xAI login failed:", e.message));
  return { authUrl };
}

export async function finishXaiSignIn(ctx: SignInCtx, pasted: string): Promise<void> {
  const { exchangeXaiCodeManually } = await import("../../../auth/xai-login.js");
  await exchangeXaiCodeManually(pasted);
  signedIn(ctx, "xai");
}
