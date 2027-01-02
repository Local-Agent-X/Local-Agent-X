import { randomBytes } from "node:crypto";
import { createLogger } from "../logger.js";
import { generatePkce } from "./pkce.js";
import { pastedRedirectParams, REPLACED_ADDRESS, startLoopbackCallback, stateMatches, WrongPasteError, type CallbackResponse, type InvalidCallback } from "./loopback-callback.js";
import { assertMayStore, exchangeSignIn, REPLACED_SIGN_IN, SIGNED_OUT_MEANWHILE, SignInEndedError, takePlaceOf, wasReplaced, watchSignOut, type SignInStartOptions, type StartedSignIn } from "./sign-in-flow.js";
import { escapeHtml } from "../app-renderer/sanitize.js";
import {
  XAI_CLIENT_ID,
  SCOPE,
  fetchOidcDiscovery,
  saveXaiTokens,
  type XaiTokens,
  type OidcEndpoints,
} from "./xai.js";
import { forgetProviderUsage } from "../providers/usage-windows.js";
import { readErrorBody } from "../provider-error.js";

const logger = createLogger("auth-xai");

/**
 * xAI Grok OAuth — the interactive login flow: PKCE + a loopback callback server
 * against accounts.x.ai, plus a manual code-paste fallback for environments the
 * loopback can't reach. On success it hands tokens to saveXaiTokens (./xai.ts),
 * which owns the token lifecycle from there.
 *
 * xAI quirks: /authorize MUST include `plan=generic` (accounts.x.ai rejects
 * loopback OAuth from non-allowlisted clients otherwise), and token exchange
 * must ECHO `code_challenge` + `code_challenge_method` alongside the verifier —
 * xAI re-validates the challenge at the token endpoint, not just at /authorize.
 */

const CALLBACK_HOST = "127.0.0.1";
const CALLBACK_PORT = 56121;
const CALLBACK_PATH = "/callback";
const SUCCESS_PAGE = `<html><body style="font-family:system-ui;background:#0a0a0f;color:#00ff41;display:flex;align-items:center;justify-content:center;height:100vh;margin:0"><div style="text-align:center"><h2>Connected to xAI Grok!</h2><p>You can close this window and return to Agent X.</p></div></body></html>`;

/** The tab's answer to a refused callback: the provider's own `error` code
 *  (already in the tab's address bar), or a generic invalid-callback page. */
function xaiInvalidCallbackPage(why: InvalidCallback): CallbackResponse {
  if (why.replaced) return { status: 400, contentType: "text/html", body: `<html><body><h2>Another sign-in replaced this one</h2><p>${REPLACED_SIGN_IN}</p></body></html>` };
  if (why.error) {
    return { status: 200, contentType: "text/html", body: `<html><body><h2>Authentication failed</h2><p>${escapeHtml(why.error)}</p><p>You can close this window.</p></body></html>` };
  }
  return { status: 400, contentType: "text/html", body: "<html><body><h2>Invalid callback</h2><p>Missing code or state mismatch.</p></body></html>" };
}

/** The tab's answer to a failed exchange. The message is the token endpoint's
 *  error reply (RFC 6749 §5.2: an error code and description, no credential;
 *  no tokens exist when it fails), which this page has always shown. */
function xaiExchangeFailedPage(err: Error): CallbackResponse {
  return { status: 500, contentType: "text/html", body: `<html><body><h2>Token exchange failed</h2><p>${escapeHtml(err.message)}</p></body></html>` };
}

// ── In-flight login state ──
//
// Holds the PKCE verifier/challenge + state + chosen redirect URI between
// initiateXaiLogin() and either of:
//   (a) the loopback callback firing,
//   (b) the user manually pasting the code into the UI (fallback when the
//       browser can't reach our loopback — strict security extensions,
//       firewalled environments, or xAI's preflight "could not reach app"
//       page that hands the code over for manual exchange).
// One in-flight login at a time — a second initiate overwrites the first.
interface PendingXaiLogin {
  verifier: string;
  challenge: string;
  state: string;
  endpoints: OidcEndpoints;
  redirectUri: string;
  expiresAt: number;
  mayStore?: () => boolean;
  /** Stop listening for the browser. */
  close(): void;
}
const PENDING_LOGIN_TTL_MS = 10 * 60 * 1000;
let pendingXaiLogin: PendingXaiLogin | null = null;

// Shared token-exchange path used by both the loopback callback handler
// and the manual-paste endpoint. xAI re-validates code_challenge at the
// token step in addition to code_verifier — without it the server rejects
// with "code_challenge is required" despite a valid verifier.
async function performXaiTokenExchange(params: {
  code: string;
  endpoints: OidcEndpoints;
  redirectUri: string;
  verifier: string;
  challenge: string;
}): Promise<XaiTokens> {
  const tokenRes = await fetch(params.endpoints.tokenEndpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: XAI_CLIENT_ID,
      code: params.code,
      redirect_uri: params.redirectUri,
      code_verifier: params.verifier,
      code_challenge: params.challenge,
      code_challenge_method: "S256",
    }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!tokenRes.ok) {
    const { text: body } = await readErrorBody(tokenRes, [params.code, params.verifier]);
    throw new Error(`xAI token exchange failed (${tokenRes.status}): ${body}`);
  }
  const data = await tokenRes.json() as {
    access_token: string;
    refresh_token?: string;
    expires_in?: number;
  };
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresAt: data.expires_in ? Date.now() + data.expires_in * 1000 : undefined,
    authorizationEndpoint: params.endpoints.authorizationEndpoint,
    tokenEndpoint: params.endpoints.tokenEndpoint,
    provider: "xai",
  };
}

// Manual fallback: user pastes the code from xAI's "could not reach app"
// page directly. Uses the verifier/challenge from the in-flight login.
// Caller must have started login (initiateXaiLogin) before this — without
// the saved verifier the token endpoint will reject the code. With `flow`,
// only that login is finished.
export async function exchangeXaiCodeManually(code: string, flow?: string): Promise<void> {
  if (flow !== undefined && pendingXaiLogin?.state !== flow) throw new SignInEndedError();
  const trimmed = (code || "").trim();
  if (!trimmed) throw new WrongPasteError("Paste the code from xAI first.");
  const pending = pendingXaiLogin;
  if (!pending) throw new Error("No xAI login in progress — click Sign In with xAI first.");
  if (pending.expiresAt < Date.now()) {
    cancelXaiLogin();
    throw new Error("Login session expired — click Sign In with xAI again.");
  }
  // From another computer than this one, the browser ends on an address that
  // holds the code rather than on xAI's page that shows it.
  const params = pastedRedirectParams(trimmed);
  if (params && (!params.get("code") || !stateMatches(params.get("state"), pending.state))) {
    throw new WrongPasteError(wasReplaced(params.get("state")) ? REPLACED_ADDRESS : "That address isn't from this sign-in. Click Sign In with xAI again.");
  }
  const tokens = await exchangeSignIn("xai", () => performXaiTokenExchange({
    code: params ? params.get("code") ?? "" : trimmed,
    endpoints: pending.endpoints,
    redirectUri: pending.redirectUri,
    verifier: pending.verifier,
    challenge: pending.challenge,
  }));
  assertMayStore(pending.state, pendingXaiLogin === pending, pending.mayStore);
  saveXaiTokens(tokens);
  forgetProviderUsage("xai"); // it may be another account
  cancelXaiLogin();
  logger.info("[auth-xai] OAuth tokens saved (manual code paste)");
}

/** Give up the waiting sign-in, if there is one (with `flow`, only if it is that one):
 *  what is pasted next is refused, and the port is free. */
export function cancelXaiLogin(flow?: string): void {
  if (flow !== undefined && pendingXaiLogin?.state !== flow) return;
  pendingXaiLogin?.close();
  pendingXaiLogin = null;
}

// ── OAuth Login Flow ──

export async function initiateXaiLogin(opts: SignInStartOptions = {}): Promise<StartedSignIn & { promise: Promise<void> }> {
  const { verifier, challenge } = generatePkce();
  const state = randomBytes(16).toString("hex");
  const nonce = randomBytes(16).toString("hex");

  // Discovery first — the authorization_endpoint lives on accounts.x.ai,
  // not the auth.x.ai issuer host, so we can't guess it locally. If
  // discovery fails (offline, DNS/VPN blocked), surface the failure to the
  // caller before they ever see a "browser opening..." flash.
  const isSignedOut = watchSignOut("xai");
  const endpoints = await fetchOidcDiscovery();
  takePlaceOf(pendingXaiLogin?.state, "xai", opts);
  cancelXaiLogin(); // it holds the port this one asks for

  // Bind the callback server BEFORE building redirect_uri — the loopback redirect
  // must carry whatever port we actually got (the fixed port may be reserved,
  // so the listener falls back to an OS-assigned one). A callback with a wrong
  // state is ignored: the tab of a replaced sign-in comes back to this port.
  const callback = startLoopbackCallback<void>({
    host: CALLBACK_HOST, port: CALLBACK_PORT, path: CALLBACK_PATH, state,
    portFallback: true, onInvalid: "ignore", label: "xAI OAuth", successPage: SUCCESS_PAGE,
    invalidResponse: xaiInvalidCallbackPage, exchangeFailedResponse: xaiExchangeFailedPage,
    exchange: async (code, redirectUri, isWaiting) => {
      const tokens = await exchangeSignIn("xai", () => performXaiTokenExchange({ code, endpoints, redirectUri, verifier, challenge }));
      assertMayStore(state, isWaiting(), opts.mayStore);
      saveXaiTokens(tokens);
      forgetProviderUsage("xai"); // it may be another account
      // Clear pending state so a parallel manual paste doesn't double-exchange
      // (xAI invalidates auth codes on first use; the second call would 400).
      if (pendingXaiLogin?.state === state) pendingXaiLogin = null;
      logger.info("[auth-xai] OAuth tokens saved");
    },
  });
  const redirectUri = await callback.redirectUri;
  if (isSignedOut()) {
    callback.close();
    callback.result.catch(() => {});
    throw new SignInEndedError(SIGNED_OUT_MEANWHILE);
  }

  const authUrl = endpoints.authorizationEndpoint + "?" + new URLSearchParams({
    response_type: "code",
    client_id: XAI_CLIENT_ID,
    redirect_uri: redirectUri,
    scope: SCOPE,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
    nonce,
    plan: "generic",
    referrer: "local-agent-x",
  }).toString();

  // Stash the PKCE + endpoint state (with the real port) so a parallel manual-code
  // paste can complete the exchange. Replaces one begun while this one was starting.
  takePlaceOf(pendingXaiLogin?.state, "xai", {});
  cancelXaiLogin();
  pendingXaiLogin = {
    verifier, challenge, state, endpoints, redirectUri,
    expiresAt: Date.now() + PENDING_LOGIN_TTL_MS,
    mayStore: opts.mayStore, close: callback.close,
  };

  return { authUrl, flow: state, promise: callback.result };
}
