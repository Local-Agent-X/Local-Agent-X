/**
 * What a subscription sign-in does beyond its own flow (src/auth/), the same
 * from every route that runs one: Settings → AI & Models (the routes beside this
 * file) and the paired phone (routes/ai-connections.ts). A finished one closes
 * the "signed out" notice and has open pages read again. Signing out is one function too (signOutOf).
 */
import { CODEX_BASE_URL } from "../../../codex-client/types.js";
import { noteSignInHealthy, type SignInProvider } from "../../../auth/sign-in-notice.js";
import type { SignInStartOptions, StartedSignIn } from "../../../auth/sign-in-flow.js";
import { createLogger } from "../../../logger.js";
import type { ServerContext } from "../../../server-context.js";
import { safeErrorMessage } from "../../../server-utils.js";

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

/** The user signs out of `provider`, from whatever button. Throws as signOut does (auth/sign-out.ts). */
export async function signOutOf(ctx: Pick<SignInCtx, "broadcastAll">, provider: SignInProvider): Promise<void> {
  const { signOut } = await import("../../../auth/sign-out.js");
  try { await signOut(provider); } finally { aiConnectionsChanged(ctx); }
}

/** What a Disconnect in this computer's Settings is answered, and its card shows as it is: what still
 *  holds a sign-in is said whole (safeErrorMessage would cut the sentence short). */
export async function signOutAnswer(ctx: Pick<SignInCtx, "broadcastAll">, provider: SignInProvider): Promise<{ status: number; body: { ok: true } | { error: string } }> {
  const { StillConnectedError } = await import("../../../auth/sign-out.js");
  try {
    await signOutOf(ctx, provider);
    return { status: 200, body: { ok: true } };
  } catch (e) {
    if (e instanceof StillConnectedError) return { status: 409, body: { error: e.message } };
    logger.warn(`${provider} could not be signed out: ${safeErrorMessage(e)}`);
    return { status: 500, body: { error: `It couldn't be disconnected: ${safeErrorMessage(e)}` } };
  }
}

/** Claude: ends on a code its page shows, given to finishClaudeSignIn. */
export async function startClaudeSignIn(opts?: SignInStartOptions): Promise<StartedSignIn> {
  const { startAnthropicCliOAuth } = await import("../../../auth/anthropic-login.js");
  return startAnthropicCliOAuth(opts);
}

export async function finishClaudeSignIn(ctx: SignInCtx, pasted: string, flow?: string): Promise<void> {
  const { completeAnthropicCliOAuth } = await import("../../../auth/anthropic-login.js");
  await completeAnthropicCliOAuth(pasted, flow);
  signedIn(ctx, "anthropic");
}

/** ChatGPT: ends by itself when this computer's browser comes back, or with the
 *  address another one ended on (pasteOAuthRedirect); either way the rest is done
 *  here. `ready` rejects when the port the redirect names is taken. */
export async function startChatGptSignIn(ctx: SignInCtx, opts: SignInStartOptions & { timeoutMs?: number } = {}): Promise<StartedSignIn & { ready: Promise<unknown> }> {
  const { initiateOAuthLogin } = await import("../../../auth/index.js");
  const { authUrl, flow, promise, ready } = initiateOAuthLogin(opts);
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
  return { authUrl, flow, ready };
}

/** Grok: ends like ChatGPT's, or with what the user pasted (finishXaiSignIn).
 *  Opens no browser: whose browser it is, the caller knows. */
export async function startXaiSignIn(ctx: SignInCtx, opts?: SignInStartOptions): Promise<StartedSignIn> {
  const { initiateXaiLogin } = await import("../../../auth/xai-login.js");
  const { authUrl, flow, promise } = await initiateXaiLogin(opts);
  // It also ends here when a pasted code finished it: the listener is let go then.
  promise.then(() => signedIn(ctx, "xai")).catch((e) => logger.warn("xAI login did not end in this computer's browser:", e.message));
  return { authUrl, flow };
}

export async function finishXaiSignIn(ctx: SignInCtx, pasted: string, flow?: string): Promise<void> {
  const { exchangeXaiCodeManually } = await import("../../../auth/xai-login.js");
  await exchangeXaiCodeManually(pasted, flow);
  signedIn(ctx, "xai");
}
