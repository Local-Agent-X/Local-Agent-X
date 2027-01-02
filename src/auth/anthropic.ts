import { readFileSync, existsSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getLaxDir } from "../lax-data-dir.js";
import { renewalFailed, renewalStarts, renewing } from "./renewal-outcome.js";
import { BORROWED_SIGN_IN_MESSAGE, borrowsSignIn, readProviderCredentials, writeProviderCredentials } from "./storage.js";

import { isAnthropicCliTransportEnabled } from "../anthropic-client/cli-transport.js";
import { createLogger } from "../logger.js";
import { isLocalOnlyMode, LOCAL_ONLY_BLOCK_MESSAGE } from "../local-only-policy.js";
import { providerErrorFieldsOf, readErrorBody, RefreshRefusedError } from "../provider-error.js";
import { forgetProviderUsage } from "../providers/usage-windows.js";
import { SIGNED_OUT_MEANWHILE, SignInEndedError, watchSignOut } from "./sign-in-flow.js";
const logger = createLogger("auth-anthropic");

/**
 * Anthropic auth — Claude subscription access.
 *
 * Two supported paths. Both now reach Anthropic over direct HTTPS wearing
 * Claude Code's identity (anthropic-client/oauth-direct.ts) — same credential,
 * same plan billing, NO `claude` subprocess. The CLI transport is hidden behind
 * anthropic-client/cli-transport.ts; nothing here should assume it exists.
 *   1. Subscription sign-in — the in-app paste-the-code OAuth flow. We run the
 *      same PKCE authorize the `claude` CLI uses (client_id, scopes, code=true),
 *      the user authorizes in the browser, copies the code the page shows, and
 *      pastes it back. No binary is involved at any point: the exchange is a
 *      plain fetch and the grant lands in ~/.lax/anthropic-auth.json, which LAX
 *      owns and can refresh.
 *   2. Setup-token (`claude setup-token`) — pasted in, saved here as a
 *      method:"token" bearer in ~/.lax/anthropic-auth.json.
 *
 * Why the grant lives in LAX's own store: it is a SEPARATE authorization from
 * any standalone CLI login, so refreshing it can't rotate a real Claude Code
 * install's refresh token out from under it. ~/.claude/.credentials.json is
 * still READ (source 3 in getAnthropicDirectToken) for users who signed in
 * before this change, and is only WRITTEN when the hidden CLI transport is
 * explicitly re-enabled.
 */

export const AUTH_URL = "https://claude.ai/oauth/authorize";
export const TOKEN_URL = "https://platform.claude.com/v1/oauth/token";
export const CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
// Manual-paste redirect: the OAuth server shows the code on this page instead of
// redirecting to a localhost port, so the user can copy it back into the app.
// Matches what the `claude` CLI itself requests (verified from its printed URL).
export const CODE_REDIRECT_URI = "https://platform.claude.com/oauth/code/callback";
export const SCOPES = "org:create_api_key user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload";

export interface AnthropicTokens {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  method?: "oauth" | "token";
  provider: "anthropic";
}

function getAuthPath(): string {
  return join(getLaxDir(), "anthropic-auth.json");
}

// ── Token Storage ──

export function loadAnthropicTokens(): AnthropicTokens | null {
  const authPath = getAuthPath();
  try {
    const data = readProviderCredentials(authPath, "anthropic");
    if (data === null) return null;
    if (typeof data === "object" && typeof (data as Partial<AnthropicTokens>).accessToken === "string") {
      const tokens = data as AnthropicTokens;
      const method = tokens.method || (tokens.refreshToken ? "oauth" : "token");
      return { ...tokens, provider: "anthropic", method };
    }
    logger.error(`[auth-anthropic] ${authPath} parsed OK but missing accessToken — treating as no-auth`);
  } catch (e) {
    // Loud — previous silent catch hid corrupt-file failures from the user.
    logger.error(`[auth-anthropic] FAILED to load ${authPath}: ${(e as Error).message} — treating as no-auth. Re-login if this persists.`);
  }
  return null;
}

export function saveAnthropicTokens(tokens: AnthropicTokens): void {
  writeProviderCredentials(getAuthPath(), "anthropic", tokens);
}

// ── Token Refresh ──

// Concurrent refreshes share one request, as the Codex and xAI refreshes do.
// Two callers that find the token expired at once (the background timer and a
// turn's lazy refresh, right after the computer wakes) would otherwise each
// send the same refresh token; the provider rotates it on the first, and the
// second carries a token that is already spent.
let inflightRefresh: Promise<AnthropicTokens> | null = null;

export function refreshAnthropicTokens(tokens: AnthropicTokens): Promise<AnthropicTokens> {
  if (tokens.method === "token") return Promise.resolve(tokens);
  if (isLocalOnlyMode()) return Promise.reject(new Error(LOCAL_ONLY_BLOCK_MESSAGE));
  if (borrowsSignIn(getAuthPath())) return Promise.reject(new Error(BORROWED_SIGN_IN_MESSAGE));
  if (inflightRefresh) return inflightRefresh;
  inflightRefresh = renewing("anthropic", tokens.refreshToken, () => requestAnthropicRefresh(tokens)).finally(() => { inflightRefresh = null; });
  return inflightRefresh;
}

async function requestAnthropicRefresh(tokens: AnthropicTokens): Promise<AnthropicTokens> {
  const isSignedOut = watchSignOut("anthropic");
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      grant_type: "refresh_token",
      client_id: CLIENT_ID,
      refresh_token: tokens.refreshToken,
    }),
    redirect: "manual",
    signal: AbortSignal.timeout(15_000),
  });

  if (!res.ok) {
    const body = await readErrorBody(res);
    throw new RefreshRefusedError(`Anthropic token refresh failed (${res.status}): ${body.text}`, body);
  }

  const data = (await res.json()) as {
    access_token: string;
    refresh_token: string;
    expires_in: number;
  };

  const newTokens: AnthropicTokens = {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresAt: Date.now() + data.expires_in * 1000 - 5 * 60 * 1000, // 5 min buffer
    method: "oauth",
    provider: "anthropic",
  };

  if (isSignedOut()) throw new SignInEndedError(SIGNED_OUT_MEANWHILE);
  saveAnthropicTokens(newTokens);
  return newTokens;
}

// ── Get Valid Anthropic API Key ──

// The "anthropic" provider is the picker's "Anthropic Claude (subscription
// auth)", so this resolves SUBSCRIPTION credentials only. A pay-as-you-go
// ANTHROPIC_API_KEY — in the environment or the secrets store — is never used
// for it: what the user picked is what runs, and what it is billed as. With the
// environment key checked first (2026-09-24, a key `setx`-exported for another
// project), chats ran on the subscription while the op was booked as API spend
// and the $15 session budget stopped a session that cost nothing.
export async function getAnthropicApiKey(): Promise<string> {
  if (process.env.ANTHROPIC_OAUTH_TOKEN) return `oauth:${process.env.ANTHROPIC_OAUTH_TOKEN.trim()}`;

  // Saved setup-token → direct bearer auth.
  const tokens = loadAnthropicTokens();
  if (tokens?.method === "token") return `oauth:${tokens.accessToken}`;

  if (isAnthropicCliTransportEnabled()) {
    // Hidden legacy path, explicitly re-enabled: the subprocess authenticates
    // from its own credential store, so the sentinel carries no bearer.
    if (tokens) return "cli";
    const { cliVersionOutput } = await import("../anthropic-client/cli-path.js");
    if ((await cliVersionOutput("claude")) !== null) return "cli";
    // binary absent → fall through to the direct path below
  }

  // Default path. Every remaining subscription source — a legacy refreshable
  // `oauth` grant in LAX's store, or the CLI credential FILE (readable whether
  // or not the binary is installed) — resolves through the one direct-token
  // resolver. This used to return the "cli" sentinel, which routed into a
  // `claude` subprocess and hung forever when the binary was missing.
  let renewalFailure: unknown;
  const direct = await getAnthropicDirectToken({ onRenewalFailed: (e) => { renewalFailure = e; } });
  if (direct) return `oauth:${direct}`;

  // Signed in, but the token ran out while the sign-in server cannot be
  // reached: the connection's failure, not a sign-in to do again. The cause
  // carries it to the recovery ladder, which waits for the connection.
  if (providerErrorFieldsOf(renewalFailure).unreachable) {
    throw new Error("The Claude sign-in could not be renewed: the sign-in server could not be reached.", { cause: renewalFailure });
  }

  throw new Error("Not signed in to a Claude subscription. Sign in via Settings → AI & Models.");
}

/**
 * Resolve a RAW bearer token for the direct-HTTP OAuth path (chat "Thinking"
 * block), or null if none is usable. Unlike getAnthropicApiKey — which returns
 * the "cli" sentinel for subscription auth so requests route through the CLI
 * subprocess — this returns the actual token so streamViaAPI can wear Claude
 * Code's identity and stream reasoning text (the CLI redacts it).
 *
 * Sources, in precedence order. NONE of them rotate a lineage the standalone
 * `claude` CLI depends on:
 *   1. ANTHROPIC_OAUTH_TOKEN env — used verbatim.
 *   2. LAX's own store (~/.lax/anthropic-auth.json): a `token` (setup-token) is
 *      long-lived and used as-is; an `oauth` token is refreshed by us when
 *      expired (LAX owns that lineage — its refresh token isn't shared with the
 *      CLI).
 *   3. The Claude CLI credential FILE (~/.claude/.credentials.json), but ONLY
 *      while its access token is unexpired. We deliberately never refresh this
 *      one: on macOS the CLI keeps its live token in the Keychain and this file
 *      is a stale artifact, and refreshing a shared lineage would rotate the
 *      CLI's refresh token out from under it. Expired file → null → the caller
 *      falls back to the CLI proxy (no thinking, but no breakage).
 *
 * Returns null (not throw) when nothing is available — the caller treats that
 * as "use the CLI path".
 */
/**
 * A Claude CLI credentials-file token the API rejected. The file is a stale
 * artifact whenever the CLI keeps its live token elsewhere (the macOS
 * Keychain), so a rejection means the file's expiry can no longer be
 * believed; trusting it again would send the same dead token on every turn.
 * Process-scoped: a new sign-in rewrites the file and restarts the trust.
 */
export function getClaudeCredentialsPath(): string {
  return join(homedir(), ".claude", ".credentials.json");
}

let rejectedCliFileToken: string | null = null;

/**
 * Call with `{ rejected }` after the API answered 401 for that token: an
 * `oauth` lineage LAX owns is refreshed regardless of its stored expiry (the
 * stored expiry was just proven wrong), and a Claude CLI file token is
 * distrusted for the process. Returns a DIFFERENT token or null — never the
 * one that was rejected, so a caller retrying once cannot loop.
 * `onRenewalFailed` hears why an expired token could not be renewed.
 */
export async function getAnthropicDirectToken(opts: { rejected?: string; onRenewalFailed?: (e: unknown) => void } = {}): Promise<string | null> {
  const rejected = opts.rejected;
  renewalStarts("anthropic");
  const envTok = process.env.ANTHROPIC_OAUTH_TOKEN?.trim();
  if (envTok) return envTok === rejected ? null : envTok;

  const tokens = loadAnthropicTokens();
  if (tokens?.method === "token" && tokens.accessToken) return tokens.accessToken === rejected ? null : tokens.accessToken;
  if (tokens?.method === "oauth" && tokens.refreshToken) {
    try {
      const mustRefresh = isAnthropicTokenExpired(tokens) || (!!rejected && tokens.accessToken === rejected);
      const fresh = mustRefresh ? await refreshAnthropicTokens(tokens) : tokens;
      if (fresh.accessToken && fresh.accessToken !== rejected) return fresh.accessToken;
    } catch (e) {
      renewalFailed("anthropic", e);
      opts.onRenewalFailed?.(e);
      logger.warn(`[auth-anthropic] direct-token refresh failed: ${(e as Error).message} — falling back to CLI path`);
    }
  }

  const inFile = cliFileToken();
  if (inFile && inFile.token === rejected && inFile.token !== rejectedCliFileToken) {
    rejectedCliFileToken = inFile.token;
    logger.warn("[auth-anthropic] the Claude CLI credentials file's token was rejected by the API — the file is stale; not trusting it again this process");
  }
  return inFile && canUse(inFile) ? inFile.token : null;
}

interface CliFileToken { token: string; expiresAt?: number }

/** The sign-in in the Claude CLI credential file; null without one, or when it cannot be read. */
function cliFileToken(): CliFileToken | null {
  try {
    const cred = JSON.parse(readFileSync(getClaudeCredentialsPath(), "utf-8")) as { claudeAiOauth?: { accessToken?: string; expiresAt?: number } } | null;
    const { accessToken: token, expiresAt } = cred?.claudeAiOauth ?? {};
    return token ? { token, expiresAt } : null;
  } catch { return null; }
}

/** Only while it is unexpired and the API took it: that file is never refreshed here (see above). */
function canUse({ token, expiresAt }: CliFileToken): boolean {
  return token !== rejectedCliFileToken && (!expiresAt || Date.now() < expiresAt);
}

export function isAnthropicTokenExpired(tokens: AnthropicTokens | null): boolean {
  if (!tokens) return false;
  if (tokens.method === "token") return false;
  return !!tokens.expiresAt && Date.now() > tokens.expiresAt;
}

/**
 * What the Claude CLI's own login is worth here: "usable" when a turn can run on
 * it now, "ended" when its token ran out or was refused (only a new sign-in, or
 * the CLI renewing it, helps), "none" without one. A turn takes the token from
 * the CLI's credential file (getAnthropicDirectToken); only the hidden subprocess
 * transport renews it itself, and can use an account config.json names. The auth
 * status route, the provider list and the phone's list all ask this, so none says
 * "Connected" of a login chat calls "Not signed in".
 */
export function anthropicCliSignIn(): "usable" | "ended" | "none" {
  if (isAnthropicCliTransportEnabled()) return cliSubprocessIsLoggedIn() ? "usable" : "none";
  const inFile = cliFileToken();
  if (!inFile) return "none";
  return canUse(inFile) ? "usable" : "ended";
}

export function isAnthropicCliAuthenticated(): boolean {
  return anthropicCliSignIn() === "usable";
}

/** ~/.claude/.credentials.json holds an OAuth token or a key, or config.json shows an account or key. */
function cliSubprocessIsLoggedIn(): boolean {
  try {
    const credPath = getClaudeCredentialsPath();
    if (existsSync(credPath)) {
      try {
        const cred = JSON.parse(readFileSync(credPath, "utf-8"));
        if (cred?.claudeAiOauth?.accessToken || cred?.primaryApiKey) return true;
      } catch { /* corrupt file → not authed */ }
    }
    const configPath = join(homedir(), ".claude", "config.json");
    if (existsSync(configPath)) {
      try {
        const cfg = JSON.parse(readFileSync(configPath, "utf-8"));
        if (cfg.oauthAccount || cfg.primaryApiKey || cfg.customApiKeyResponses) return true;
      } catch { /* corrupt file → not authed */ }
    }
  } catch { /* fs error → not authed */ }
  return false;
}

/** How a turn on the subscription reaches Claude: over HTTP, whose replies say
 *  how much of the plan is used, through the hidden CLI, which does not tell
 *  LAX, or not at all. Renews nothing and asks nobody. */
export function claudeSignInRoute(): "http" | "cli" | null {
  if (process.env.ANTHROPIC_OAUTH_TOKEN?.trim() || loadAnthropicTokens()) return "http";
  if (isAnthropicCliTransportEnabled()) return "cli";
  return isAnthropicCliAuthenticated() ? "http" : null;
}

export function saveAnthropicSetupToken(token: string): void {
  const trimmed = token.trim();
  if (!trimmed || trimmed.length < 20) {
    throw new Error("Anthropic setup-token looks invalid.");
  }
  saveAnthropicTokens({
    accessToken: trimmed,
    method: "token",
    provider: "anthropic",
  });
  forgetProviderUsage("anthropic"); // it may be another account
}

// ── Delete tokens (disconnect) ──

export function deleteAnthropicTokens(): void {
  const authPath = getAuthPath();
  if (existsSync(authPath)) unlinkSync(authPath);
  forgetProviderUsage("anthropic");
}
