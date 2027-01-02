// Background auth-refresh timer.
//
// The lazy `getApiKey()` / `getAnthropicApiKey()` / `getXaiApiKey()` callers
// only refresh when a request arrives and the token is already near expiry —
// meaning the *first* request after a long idle pays the refresh latency,
// and a transient refresh failure surfaces as a user-visible error.
//
// This timer proactively refreshes every model subscription's sign-in
// (ChatGPT/Codex, Anthropic, xAI) before it hits the danger zone, and tells
// the user (sign-in-notice.ts: the inbox, which rings the phone) when one is
// lost or about to end. Transient failures are logged and retried on the
// next tick (or caught by the lazy path). xAI was left out until 2026-12-03:
// its sign-in renewed only when something used Grok, so a Grok sign-in that
// sat idle had nothing keeping it alive and nothing to say it had died.

import { loadTokens, refreshTokens } from "./index.js";
import { anthropicCliSignIn, loadAnthropicTokens, refreshAnthropicTokens } from "./anthropic.js";
import { clearXaiTokensIfStill, loadXaiTokens, refreshXaiTokens } from "./xai.js";
import { ENDING_LIFETIME_MS, noteSignInEnding, noteSignInHealthy, noteSignInLost, type SignInProvider } from "./sign-in-notice.js";
import { signInLostNoticeIsOpen } from "../inbox/producers.js";
import { isLocalOnlyMode, registerLocalOnlyTeardown } from "../local-only-policy.js";
import { borrowsASignIn } from "./storage.js";

import { createLogger } from "../logger.js";
import { refreshFailureSays } from "../provider-error.js";
const logger = createLogger("auth-refresh");

const CHECK_INTERVAL_MS = 2 * 60 * 1000;     // Every 2 minutes
const REFRESH_WINDOW_MS = 10 * 60 * 1000;    // Refresh if expiring within 10 min

let timer: ReturnType<typeof setInterval> | null = null;

/**
 * A refresh failure that RETRYING WILL NEVER FIX — the refresh token itself is
 * expired, revoked, or otherwise rejected by the OAuth server (RFC 6749 §5.2).
 * The only cure is a fresh user login. Distinguishing these from transient
 * failures (network, 5xx, timeout) is the whole point: without it the 2-minute
 * timer hammers a permanently-dead credential forever, flooding the log
 * (live: a 12-day-expired legacy Anthropic token logged an error every 2 min).
 * The refresh fns throw a RefreshRefusedError, which answers from the raw body:
 * the message is masked, and a masked code would be retried forever.
 */
export function isUnrecoverableRefreshError(failure: unknown): boolean {
  return refreshFailureSays(failure, /\b(invalid_grant|invalid_client|unauthorized_client)\b/);
}

// Refresh tokens we've given up on: retrying them is pointless until the user
// re-logs-in, which writes a NEW refresh token that won't be in this set — so a
// fresh login automatically re-arms proactive refresh with no manual reset.
const abandonedRefreshTokens = new Set<string>();
// Providers whose loss the user was told about this process: a new refresh
// token on disk (they signed in again) closes the notice.
const lostProviders = new Set<SignInProvider>();

/** Test-only: clear the give-up memory so a suite can re-exercise the path. */
export function _resetAbandonedRefreshTokens(): void { abandonedRefreshTokens.clear(); lostProviders.clear(); }

/** One provider's sign-in, as the timer sees it. */
interface RefreshTarget<T> {
  provider: SignInProvider;
  load(): T | null;
  refreshTokenOf(tokens: T): string | undefined;
  expiresAtOf(tokens: T): number | undefined;
  refresh(tokens: T): Promise<T>;
  /** Normally issues access tokens for hours, so one under an hour is a sign
   *  the sign-in is near its end. Off where a short token is normal. */
  warnsEnding: boolean;
  /** After a refresh token is declared dead: provider-specific cleanup. */
  onDead?(deadRefreshToken: string): void;
}

/** Refresh one provider's sign-in if it is due, and say when it is lost or
 *  ending. A rejected refresh is checked against the store before the sign-in
 *  is declared lost: a sign-in, or the Codex CLI handing back what it renewed
 *  during a build, may have replaced the refresh token while this one was in
 *  flight, and the token that failed is then simply old. */
async function tickTarget<T>(t: RefreshTarget<T>): Promise<void> {
  if (isLocalOnlyMode()) return;
  // A borrowed sign-in is its owner's to renew (storage.ts borrowsSignIn).
  if (borrowsASignIn()) return;
  const tokens = t.load();
  if (!tokens) return;
  const refreshToken = t.refreshTokenOf(tokens);
  const expiresAt = t.expiresAtOf(tokens);
  if (!refreshToken || !expiresAt) return;
  if (abandonedRefreshTokens.has(refreshToken)) return; // already gave up on this exact token
  if (lostProviders.delete(t.provider)) noteSignInHealthy(t.provider); // signed in again since
  if (Date.now() < expiresAt - REFRESH_WINDOW_MS) return;
  try {
    const fresh = await t.refresh(tokens);
    logger.info(`[auth-refresh] ${t.provider} tokens refreshed proactively`);
    const freshExpiry = t.expiresAtOf(fresh);
    if (t.warnsEnding && freshExpiry && freshExpiry - Date.now() < ENDING_LIFETIME_MS) noteSignInEnding(t.provider, freshExpiry);
    else noteSignInHealthy(t.provider);
  } catch (e) {
    const msg = (e as Error).message;
    if (!isUnrecoverableRefreshError(e)) {
      logger.warn(`[auth-refresh] ${t.provider} refresh failed (will retry next tick): ${msg}`);
      return;
    }
    const now = t.load();
    if (now && t.refreshTokenOf(now) !== refreshToken) {
      logger.info(`[auth-refresh] ${t.provider} refresh token was replaced while renewing; using the new one`);
      return;
    }
    abandonedRefreshTokens.add(refreshToken);
    lostProviders.add(t.provider);
    logger.error(`[auth-refresh] ${t.provider} refresh token is dead (${msg}) — giving up until you re-login (Settings → Account). Will not retry.`);
    t.onDead?.(refreshToken);
    noteSignInLost(t.provider, msg);
  }
}

const CODEX: RefreshTarget<NonNullable<ReturnType<typeof loadTokens>>> = {
  provider: "codex",
  load: loadTokens,
  refreshTokenOf: (t) => t.refreshToken,
  expiresAtOf: (t) => t.expiresAt,
  refresh: refreshTokens,
  // ChatGPT's access-token lifetime is not one this code has observed, so a
  // short one is not taken as a warning; a lost sign-in is still reported.
  warnsEnding: false,
};

const ANTHROPIC: RefreshTarget<NonNullable<ReturnType<typeof loadAnthropicTokens>>> = {
  provider: "anthropic",
  // Setup tokens (method "token") are long-lived and never refreshed.
  load: () => { const t = loadAnthropicTokens(); return t && t.method !== "token" ? t : null; },
  refreshTokenOf: (t) => t.refreshToken,
  expiresAtOf: (t) => t.expiresAt,
  refresh: refreshAnthropicTokens,
  warnsEnding: true, // hours-long tokens normally (2026-08-25 evidence: sign-in-notice.ts)
};

const XAI: RefreshTarget<NonNullable<ReturnType<typeof loadXaiTokens>>> = {
  provider: "xai",
  load: loadXaiTokens,
  refreshTokenOf: (t) => t.refreshToken,
  expiresAtOf: (t) => t.expiresAt,
  refresh: refreshXaiTokens,
  warnsEnding: true, // ~6 h access tokens (xai.ts)
  // Same as the lazy path: a dead xAI sign-in is cleared so its status reads
  // "not connected", but only while the store still holds the token that died.
  onDead: (dead) => clearXaiTokensIfStill(dead),
};

export async function tickCodex(): Promise<void> { await tickTarget(CODEX); }
export async function tickAnthropic(): Promise<void> { await tickTarget(ANTHROPIC); }
export async function tickXai(): Promise<void> { await tickTarget(XAI); }

/** Whether the sign-in on file can no longer be used or renewed: its refresh token was
 *  refused (known since this process asked), or it ran out and came without one. */
export function signInIsDead(provider: SignInProvider): boolean {
  const tokens = provider === "codex" ? loadTokens() : provider === "anthropic" ? loadAnthropicTokens() : loadXaiTokens();
  if (!tokens) return false;
  if (tokens.refreshToken) return abandonedRefreshTokens.has(tokens.refreshToken);
  return !!tokens.expiresAt && Date.now() > tokens.expiresAt;
}

/** Whether `provider` is one the user had signed in to, whose sign-in no longer works. A lost
 *  Grok one is deleted, so the notice remembers it. */
export function signInHasEnded(provider: string): boolean {
  if (provider !== "anthropic" && provider !== "codex" && provider !== "xai") return false;
  return signInIsDead(provider) || signInLostNoticeIsOpen(provider) || (provider === "anthropic" && anthropicCliSignIn() === "ended");
}

function tickAll(): void {
  void tickCodex();
  void tickAnthropic();
  void tickXai();
}

export function startAuthRefreshTimer(): void {
  if (isLocalOnlyMode()) return;
  if (timer) return;
  // Run immediately on startup so we don't wait 2 minutes for the first check
  tickAll();
  timer = setInterval(tickAll, CHECK_INTERVAL_MS);
  // Don't keep the process alive just for this timer
  if (typeof timer.unref === "function") timer.unref();
  logger.info(`[auth-refresh] Background token refresh armed (every ${CHECK_INTERVAL_MS / 1000}s)`);
}

export function stopAuthRefreshTimer(): void {
  if (!timer) return;
  clearInterval(timer);
  timer = null;
}

registerLocalOnlyTeardown("oauth-refresh", stopAuthRefreshTimer);
