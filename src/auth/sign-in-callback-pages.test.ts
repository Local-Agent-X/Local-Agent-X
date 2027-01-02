// The OpenAI and xAI sign-ins through their real callers: which listener
// options each passes (port, fallback, what a bad callback does) and the exact
// answers each tab gets on a bad callback or a failed exchange. The pages are
// pinned byte for byte to what each sign-in showed before the shared listener, except
// for a wrong state: that says which sign-in to go on with, and ends none.
// The listener is the real one, bound to a free port instead of 1455/56121.
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import type { LoopbackCallback, LoopbackCallbackOptions } from "./loopback-callback.js";

const started: { opts: LoopbackCallbackOptions<unknown>; cb: LoopbackCallback<unknown> }[] = [];

vi.mock("./loopback-callback.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./loopback-callback.js")>();
  return {
    ...actual,
    startLoopbackCallback: (opts: LoopbackCallbackOptions<unknown>) => {
      const cb = actual.startLoopbackCallback({ ...opts, port: 0 });
      started.push({ opts, cb });
      return cb;
    },
  };
});

vi.mock("./xai.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./xai.js")>()),
  fetchOidcDiscovery: async () => ({
    authorizationEndpoint: "https://accounts.x.ai/oauth2/auth",
    tokenEndpoint: "https://auth.x.ai/oauth2/token",
  }),
}));

const { initiateOAuthLogin, pasteOAuthRedirect } = await import("./index.js");
const { exchangeXaiCodeManually, initiateXaiLogin } = await import("./xai-login.js");
const { deleteXaiTokens, loadXaiTokens } = await import("./xai.js");

const { REPLACED_SIGN_IN } = await import("./sign-in-flow.js");

const TOKEN_ENDPOINTS = ["https://auth.openai.com/oauth/token", "https://auth.x.ai/oauth2/token"];
const TOKEN_REPLY = '{"error":"invalid_grant","error_description":"code <expired>"}';
const realFetch = globalThis.fetch;

beforeEach(() => {
  // The token endpoints refuse the code; every other request (the tab) is real.
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (TOKEN_ENDPOINTS.includes(url)) return new Response(TOKEN_REPLY, { status: 400 });
    return realFetch(input, init);
  });
});

afterEach(() => {
  for (const { cb } of started) cb.close();
  started.length = 0;
  vi.restoreAllMocks();
});

function stateOf(authUrl: string): string {
  return new URL(authUrl).searchParams.get("state")!;
}

async function tab(cb: LoopbackCallback<unknown>, query: string): Promise<{ status: number; type: string | null; body: string }> {
  const { port, pathname } = new URL(await cb.redirectUri);
  const res = await realFetch(`http://127.0.0.1:${port}${pathname}?${query}`);
  return { status: res.status, type: res.headers.get("content-type"), body: await res.text() };
}

describe("OpenAI sign-in callback", () => {
  async function begin() {
    const login = initiateOAuthLogin();
    login.promise.catch(() => {});
    const { opts, cb } = started[started.length - 1];
    return { login, opts, cb, state: stateOf(login.authUrl) };
  }

  it("binds the registered port with no fallback, names localhost, and ignores bad callbacks", async () => {
    const { opts, login } = await begin();
    expect(opts).toMatchObject({ host: "127.0.0.1", port: 1455, path: "/auth/callback", redirectHost: "localhost", portFallback: false, onInvalid: "ignore" });
    expect(new URL(login.authUrl).searchParams.get("redirect_uri")).toBe("http://localhost:1455/auth/callback");
  });

  it("answers a callback with no code in plain text and keeps waiting", async () => {
    const { cb, state } = await begin();
    expect(await tab(cb, `state=${state}`)).toEqual({ status: 400, type: null, body: "Missing authorization code" });
    expect(await tab(cb, "error=access_denied")).toEqual({ status: 400, type: null, body: "Missing authorization code" });
    expect(await tab(cb, "code=abc&state=wrong")).toEqual({ status: 400, type: null, body: "This page isn't from the sign-in that is waiting. Go back to Local Agent X and sign in from there." });
  });

  it("says so when another sign-in took its place", async () => {
    const earlier = await begin();
    const { cb } = await begin();
    expect(await tab(cb, `code=abc&state=${earlier.state}`)).toEqual({ status: 400, type: null, body: REPLACED_SIGN_IN });
    await expect(pasteOAuthRedirect(`localhost:1455/auth/callback?code=abc&state=${earlier.state}`)).rejects.toThrow("another one was started after it");
    await expect(pasteOAuthRedirect("localhost:1455/auth/callback?code=abc&state=other")).rejects.not.toThrow("another one");
  });

  it("does not call one that was over already replaced", async () => {
    const earlier = await begin();
    earlier.cb.close();
    await earlier.login.promise.catch(() => undefined);
    const { cb } = await begin();
    expect((await tab(cb, `code=abc&state=${earlier.state}`)).body).toContain("isn't from the sign-in that is waiting");
  });

  it("answers a failed exchange without the token endpoint's reply", async () => {
    const { cb, state, login } = await begin();
    expect(await tab(cb, `code=abc&state=${state}`)).toEqual({ status: 500, type: null, body: "Token exchange failed" });
    await expect(login.promise).rejects.toThrow(/Token exchange failed \(400\)/);
  });
});

describe("xAI sign-in callback", () => {
  async function begin() {
    const login = await initiateXaiLogin();
    login.promise.catch(() => {});
    const { opts, cb } = started[started.length - 1];
    return { login, opts, cb, state: stateOf(login.authUrl) };
  }

  it("prefers its port with an OS-assigned fallback and ignores bad callbacks", async () => {
    const { opts, cb, login } = await begin();
    expect(opts).toMatchObject({ host: "127.0.0.1", port: 56121, path: "/callback", portFallback: true, onInvalid: "ignore" });
    expect(opts.redirectHost).toBeUndefined();
    expect(new URL(login.authUrl).searchParams.get("redirect_uri")).toBe(await cb.redirectUri);
  });

  it("shows the provider's error and ends the sign-in", async () => {
    const { cb, state, login } = await begin();
    expect(await tab(cb, `error=access_denied&state=${state}`)).toEqual({
      status: 200, type: "text/html",
      body: "<html><body><h2>Authentication failed</h2><p>access_denied</p><p>You can close this window.</p></body></html>",
    });
    await expect(login.promise).rejects.toThrow("xAI OAuth error: access_denied");
  });

  it("answers a missing code or wrong state with the invalid-callback page and keeps waiting", async () => {
    const { cb, state, login } = await begin();
    expect(await tab(cb, `state=${state}`)).toMatchObject({ status: 400 });
    expect(await tab(cb, "code=abc&state=wrong")).toEqual({
      status: 400, type: "text/html",
      body: "<html><body><h2>Invalid callback</h2><p>Missing code or state mismatch.</p></body></html>",
    });
    expect((await tab(cb, `code=abc&state=${state}`)).status).toBe(500); // it still asks the provider
    await expect(login.promise).rejects.toThrow(/xAI token exchange failed/);
  });

  it("outlives the tab of the sign-in it replaced, which is told so", async () => {
    vi.mocked(globalThis.fetch).mockImplementation(async () => Response.json({ access_token: "made-up-access", expires_in: 21_600 }));
    const earlier = await begin();
    const { cb, state, login } = await begin();
    expect(await tab(cb, `code=old&state=${earlier.state}`)).toEqual({
      status: 400, type: "text/html",
      body: `<html><body><h2>Another sign-in replaced this one</h2><p>${REPLACED_SIGN_IN}</p></body></html>`,
    });
    expect((await tab(cb, `code=new&state=${state}`)).status).toBe(200);
    await login.promise;
    expect(loadXaiTokens()).toMatchObject({ accessToken: "made-up-access" });
    deleteXaiTokens();
  });

  it("shows a failed exchange's message, escaped", async () => {
    const { cb, state, login } = await begin();
    expect(await tab(cb, `code=abc&state=${state}`)).toEqual({
      status: 500, type: "text/html",
      body: "<html><body><h2>Token exchange failed</h2><p>xAI token exchange failed (400): {&quot;error&quot;:&quot;invalid_grant&quot;,&quot;error_description&quot;:&quot;code &lt;expired&gt;&quot;}</p></body></html>",
    });
    await expect(login.promise).rejects.toThrow(/xAI token exchange failed \(400\)/);
  });
});

describe("xAI sign-in finished with a pasted redirect address", () => {
  let codesSent: (string | null)[];

  beforeEach(() => {
    // The token endpoint accepts any code, so only the sign-in itself can refuse one.
    codesSent = [];
    vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
      const request = new Request(input, init);
      if (request.url !== "https://auth.x.ai/oauth2/token") throw new Error(`unexpected request to ${request.url}`);
      codesSent.push(new URLSearchParams(await request.text()).get("code"));
      return Response.json({ access_token: "made-up-access", refresh_token: "made-up-refresh", expires_in: 21_600 });
    });
  });

  afterEach(() => deleteXaiTokens());

  /** Start a sign-in; returns the address its browser would end on with `code`. */
  async function begin(): Promise<(code: string) => string> {
    const { authUrl, promise } = await initiateXaiLogin();
    promise.catch(() => {});
    const redirectUri = new URL(authUrl).searchParams.get("redirect_uri")!;
    return (code) => `${redirectUri}?${new URLSearchParams({ code, state: stateOf(authUrl) })}`;
  }

  it("refuses an address from an earlier sign-in, sending and storing nothing", async () => {
    const earlier = await begin();
    await begin();
    await expect(exchangeXaiCodeManually(earlier("earlier-code"))).rejects.toThrow("isn't from this sign-in: another one was started after it");
    expect(codesSent).toEqual([]);
    expect(loadXaiTokens()).toBeNull();
  });

  it("exchanges the code in this sign-in's own address and signs the user in", async () => {
    const current = await begin();
    await exchangeXaiCodeManually(current("current-code"));
    expect(codesSent).toEqual(["current-code"]);
    expect(loadXaiTokens()).toMatchObject({ accessToken: "made-up-access", refreshToken: "made-up-refresh" });
  });
});
