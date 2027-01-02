import { randomBytes } from "node:crypto";
import { getAuthPath } from "../config.js";
import type { OAuthTokens } from "../types.js";
import { codexBuildMirrorActive, isCodexEagerMirrorEnabled, mirrorImpl } from "./codex-mirror.js";
import { BORROWED_SIGN_IN_MESSAGE, borrowsSignIn, readProviderCredentials, writeProviderCredentials } from "./storage.js";
import { isLocalOnlyMode, LOCAL_ONLY_BLOCK_MESSAGE } from "../local-only-policy.js";
import { forgetProviderUsage } from "../providers/usage-windows.js";
import { generatePkce } from "./pkce.js";
import { renewalFailed, renewalStarts, renewalWasRefused, renewing } from "./renewal-outcome.js";
import { assertMayStore, exchangeSignIn, REPLACED_SIGN_IN, SIGNED_OUT_MEANWHILE, SignInEndedError, takePlaceOf, watchSignOut, type SignInStartOptions, type StartedSignIn } from "./sign-in-flow.js";
import { startLoopbackCallback, type CallbackResponse, type InvalidCallback, type LoopbackCallback } from "./loopback-callback.js";

import { createLogger } from "../logger.js";
import { readErrorBody, RefreshRefusedError } from "../provider-error.js";
const logger = createLogger("auth");

// OpenAI Codex OAuth endpoints (shared public client ID for CLI tools)
const AUTH_URL = "https://auth.openai.com/oauth/authorize";
const TOKEN_URL = "https://auth.openai.com/oauth/token";
const CALLBACK_PORT = 1455;
const CALLBACK_PATH = "/auth/callback";
const CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";

// ── Token Storage ──

export function loadTokens(): OAuthTokens | null {
  const authPath = getAuthPath();
  let data: unknown;
  try {
    data = readProviderCredentials(authPath, "core");
  } catch (e) {
    logger.error(`[auth] FAILED to load ${authPath}: ${(e as Error).message} — treating as no-auth. Re-login if this persists.`);
    return null;
  }
  if (data === null) return null;

  const tokens = data as Partial<OAuthTokens>;
  if (!tokens.accessToken || !tokens.refreshToken || !tokens.expiresAt) {
    // File exists, parsed, but missing required fields — treat as
    // corrupted-by-shape. Loud-log so future "I signed in but chat says
    // not authenticated" reports have a debuggable signal.
    logger.error(`[auth] ${authPath} parsed OK but missing required fields (accessToken/refreshToken/expiresAt) — treating as no-auth`);
    return null;
  }

  return tokens as OAuthTokens;
}

// Exported for tests. Real callers are inside this module (login + refresh);
// the gate test in auth.test.ts drives it directly to verify the env-var
// controls whether the Codex mirror runs.
export function saveTokens(tokens: OAuthTokens): void {
  const authPath = getAuthPath();
  writeProviderCredentials(authPath, "core", tokens);
  // Bridge to the Codex CLI's own credential store. By default we do NOT
  // eagerly mirror tokens to ~/.codex/auth.json on every login/refresh —
  // build_app preserves an existing CLI-native store, or writes and removes
  // a just-in-time mirror when none exists (see prepareCodexAuthForBuild).
  // Opt into the always-on persistent mirror (for running the Codex CLI
  // directly outside build_app) with LAX_MIRROR_CODEX_AUTH=1. While a build's
  // temporary mirror is up, a renewal goes there too: the Codex CLI would
  // otherwise hold a refresh token this renewal just spent.
  if (isCodexEagerMirrorEnabled() || codexBuildMirrorActive()) {
    mirrorImpl.fn(tokens);
  }
}

// ── Token Refresh ──

// Coalesce concurrent refresh attempts into a single in-flight promise.
// Without this, two near-simultaneous getApiKey() callers (e.g. two chat
// turns landing within the 5min refresh window, or the proactive timer
// firing while a lazy call is also in progress) each call refresh —
// the second call carries a now-rotated refresh_token and OpenAI rejects
// it with 401. Symptom: one chat works, another fails with cryptic
// "Token refresh failed (401)" — pure timing race, painful to debug.
// All callers go through this public `refreshTokens`; coalescing is
// internal so the call sites don't need to learn the pattern.
let inflightRefresh: Promise<OAuthTokens> | null = null;

export async function refreshTokens(tokens: OAuthTokens): Promise<OAuthTokens> {
  if (isLocalOnlyMode()) throw new Error(LOCAL_ONLY_BLOCK_MESSAGE);
  if (borrowsSignIn(getAuthPath())) throw new Error(BORROWED_SIGN_IN_MESSAGE);
  if (inflightRefresh) return inflightRefresh;
  inflightRefresh = renewing("codex", tokens.refreshToken, async () => {
    const isSignedOut = watchSignOut("codex");
    const res = await fetch(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: CLIENT_ID,
        refresh_token: tokens.refreshToken,
      }),
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    });

    if (!res.ok) {
      const body = await readErrorBody(res);
      throw new RefreshRefusedError(`Token refresh failed (${res.status}): ${body.text}`, body);
    }

    const data = (await res.json()) as {
      access_token: string;
      refresh_token: string;
      expires_in: number;
      id_token?: string;
    };

    // Preserve idToken/accountId across refreshes: prefer the value the
    // refresh response just returned (fresh id_token), fall back to
    // the previous in-disk values so a refresh that doesn't return
    // id_token doesn't blank out the Codex bridge.
    const newIdToken = data.id_token ?? tokens.idToken;
    const newTokens: OAuthTokens = {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      expiresAt: Date.now() + data.expires_in * 1000,
      ...(newIdToken ? { idToken: newIdToken } : {}),
      ...(tokens.accountId ? { accountId: tokens.accountId } : {}),
    };

    if (isSignedOut()) throw new SignInEndedError(SIGNED_OUT_MEANWHILE);
    saveTokens(newTokens);
    return newTokens;
  }).finally(() => { inflightRefresh = null; });
  return inflightRefresh;
}

// ── Get Valid API Key ──

export async function getApiKey(configApiKey?: string): Promise<string> {
  // Direct API key takes priority
  if (configApiKey) return configApiKey;
  renewalStarts("codex");

  // Try OAuth tokens
  let tokens = loadTokens();
  if (!tokens) {
    throw new Error(
      "No API key or OAuth tokens found. Set OPENAI_API_KEY or run the OAuth login flow."
    );
  }

  // Refresh if expiring within 5 minutes. Concurrent calls are coalesced
  // inside refreshTokens — see the inflightRefresh promise cache there.
  const REFRESH_MARGIN_MS = 5 * 60 * 1000;
  if (Date.now() > tokens.expiresAt - REFRESH_MARGIN_MS) {
    logger.info("[auth] Refreshing OAuth tokens...");
    try { tokens = await refreshTokens(tokens); }
    catch (e) {
      // Renewed early: until it runs out it still works.
      if (!(e instanceof SignInEndedError) && !renewalWasRefused(e) && Date.now() < tokens.expiresAt) return tokens.accessToken;
      renewalFailed("codex", e);
      throw e;
    }
  }

  return tokens.accessToken;
}

// ── OAuth Login Flow ──

// OpenAI registered this exact redirect for the shared CLI client, so the
// listener cannot fall back to another port.
const REDIRECT_URI = `http://localhost:${CALLBACK_PORT}${CALLBACK_PATH}`;

const SUCCESS_PAGE = `
          <html><body style="background:#0a0a0f;color:#c8d0e0;font-family:'Cascadia Code','Fira Code','Consolas',monospace;display:flex;align-items:center;justify-content:center;height:100vh;margin:0">
            <div style="text-align:center;background:linear-gradient(165deg,#131325,#0f0f18);border:1px solid #1a1a2e;border-radius:16px;padding:32px 48px;box-shadow:0 8px 60px rgba(0,0,0,.55),0 0 0 1px #30cccc88">
              <h1 style="color:#40f0f0;letter-spacing:2px;text-shadow:0 0 12px #30cccc88;margin:0 0 8px">Local Agent X</h1>
              <p style="margin:0">Authentication successful. <span style="color:#666680">You can close this tab.</span></p>
            </div>
          </body></html>
        `;

// Plain-text answers with no Content-Type, as this sign-in has always given.
// A failed exchange names no reason: the error holds the token endpoint's reply.
function openaiInvalidCallbackPage(why: InvalidCallback): CallbackResponse {
  if (why.replaced) return { status: 400, body: REPLACED_SIGN_IN };
  return why.stateMismatch && !why.missingCode
    ? { status: 400, body: "This page isn't from the sign-in that is waiting. Go back to Local Agent X and sign in from there." }
    : { status: 400, body: "Missing authorization code" };
}
const EXCHANGE_FAILED: CallbackResponse = { status: 500, body: "Token exchange failed" };

// The sign-in whose callback is listening, so a second click replaces it.
let active: { callback: LoopbackCallback<OAuthTokens>; flow: string } | null = null;

async function exchangeCodeForTokens(code: string, verifier: string, beforeStoring: () => void): Promise<OAuthTokens> {
  const tokenRes = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: CLIENT_ID,
      code,
      redirect_uri: REDIRECT_URI,
      code_verifier: verifier,
    }),
    signal: AbortSignal.timeout(15_000),
  });

  if (!tokenRes.ok) {
    const { text: body } = await readErrorBody(tokenRes, [code, verifier]);
    throw new Error(`Token exchange failed (${tokenRes.status}): ${body}`);
  }

  const data = (await tokenRes.json()) as {
    access_token: string;
    refresh_token: string;
    expires_in: number;
    id_token?: string;
  };

  const tokens: OAuthTokens = {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresAt: Date.now() + data.expires_in * 1000,
    ...(data.id_token ? { idToken: data.id_token } : {}),
  };
  beforeStoring();
  saveTokens(tokens);
  forgetProviderUsage("codex"); // it may be another account
  return tokens;
}

/**
 * Initiate OAuth flow: generates PKCE, starts callback server, returns the auth URL.
 * Does NOT block — call this from an API endpoint and return the URL to the browser.
 * `ready` settles once the callback listens; it rejects when its port is taken.
 */
export function initiateOAuthLogin(opts: SignInStartOptions & { timeoutMs?: number } = {}): StartedSignIn & { promise: Promise<OAuthTokens>; ready: Promise<unknown> } {
  // Replace any prior pending login: it holds the one port the redirect names.
  takePlaceOf(active?.flow, "codex", opts);
  active?.callback.close();

  const { verifier, challenge } = generatePkce();
  const state = randomBytes(16).toString("hex");

  const authUrl = new URL(AUTH_URL);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", CLIENT_ID);
  authUrl.searchParams.set("redirect_uri", REDIRECT_URI);
  authUrl.searchParams.set("code_challenge", challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("state", state);
  authUrl.searchParams.set("scope", "openid profile email offline_access");
  authUrl.searchParams.set("codex_cli_simplified_flow", "true");

  // A callback with no code or a wrong state (a stale tab, a forged request)
  // is answered 400 and the real redirect is still awaited.
  const callback = startLoopbackCallback<OAuthTokens>({
    host: "127.0.0.1", port: CALLBACK_PORT, path: CALLBACK_PATH, redirectHost: "localhost", state,
    portFallback: false, onInvalid: "ignore", label: "OpenAI OAuth", successPage: SUCCESS_PAGE,
    invalidResponse: openaiInvalidCallbackPage, exchangeFailedResponse: () => EXCHANGE_FAILED,
    exchange: (code, _redirectUri, isWaiting) => exchangeSignIn("codex", () => exchangeCodeForTokens(code, verifier, () => assertMayStore(state, isWaiting(), opts.mayStore))),
    ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
  });

  const mine = { callback, flow: state };
  active = mine;
  const over = () => { if (active === mine) active = null; };
  callback.result.then(over, over);
  return { authUrl: authUrl.toString(), flow: state, promise: callback.result, ready: callback.redirectUri };
}

/** Give up the waiting sign-in, if there is one; with `flow`, only if it is that one. */
export function cancelOAuthLogin(flow?: string): void {
  if (flow === undefined || active?.flow === flow) active?.callback.close();
}

/** Finish the waiting sign-in with the address the browser ended on; with `flow`, only that one. */
export async function pasteOAuthRedirect(address: string, flow?: string): Promise<void> {
  if (flow !== undefined && active?.flow !== flow) throw new SignInEndedError();
  if (!active) throw new Error("No sign-in is waiting. Press Sign in first.");
  await active.callback.paste(address);
}

/**
 * Legacy blocking login (for CLI --login flag).
 */
export async function startOAuthLogin(): Promise<OAuthTokens> {
  const { authUrl, promise } = initiateOAuthLogin();

  logger.info(`\n[auth] Open this URL in your browser:\n\n  ${authUrl}\n`);

  const { execFile } = await import("node:child_process");
  const openCmd =
    process.platform === "win32"
      ? "start"
      : process.platform === "darwin"
        ? "open"
        : "xdg-open";
  if (process.platform === "win32") {
    // 'start' is a cmd builtin, needs shell — but URL is safe (built from constants + PKCE)
    execFile("cmd", ["/c", "start", "", authUrl]);
  } else {
    execFile(openCmd, [authUrl]);
  }

  return promise;
}
