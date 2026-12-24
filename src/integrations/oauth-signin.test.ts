// Signing in to Google: the real loopback listener, the redirect a browser
// would make, and a faked token server. What is checked: the authorize URL
// asks for the defaults plus what the user added, the code is traded with
// PKCE through the right app, and the sign-in is kept and recorded.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tokenCalls: Array<{ url: string; body: string }> = [];
let tokenAnswer: Record<string, unknown> = {};
// What the API answers a read made with the new token (who signed in).
let apiAnswer: Record<string, unknown> = {};
vi.mock("../tools/web-egress.js", () => ({
  canonicalFetch: vi.fn(async (url: string, opts: { body?: string; method?: string }) => {
    tokenCalls.push({ url, body: opts.body ?? "" });
    if (opts.method !== "POST") return new Response(JSON.stringify(apiAnswer), { status: 200 });
    return new Response(JSON.stringify(tokenAnswer), { status: tokenAnswer.access_token ? 200 : 400 });
  }),
}));

const { startSignIn, signInStatus, revokeSignIn } = await import("./oauth-signin.js");
const { googleWorkspaceIntegration } = await import("./builtins/google-workspace.js");
const { microsoft365Integration } = await import("./builtins/microsoft-365.js");
const { twitterIntegration } = await import("./builtins/twitter.js");

const config = { ...googleWorkspaceIntegration, secretName: "" };
const idToken = (email: string) => `x.${Buffer.from(JSON.stringify({ email })).toString("base64url")}.y`;

let vault: Map<string, string>;
let dataDir: string;
const prevDataDir = process.env.LAX_DATA_DIR;
const port = () => ({ get: (n: string) => vault.get(n), set: (n: string, v: string) => { vault.set(n, v); } });
const record = () => ({ setOAuthGrant: vi.fn(), markInstalled: vi.fn(() => true) });

beforeEach(() => {
  tokenCalls.length = 0;
  vault = new Map([["GOOGLE_OAUTH_CLIENT_ID", "own-id.apps.googleusercontent.com"], ["GOOGLE_OAUTH_CLIENT_SECRET", "own-secret"]]);
  dataDir = mkdtempSync(join(tmpdir(), "lax-oauth-signin-"));
  process.env.LAX_DATA_DIR = dataDir;
  tokenAnswer = {
    access_token: "ya29.access", refresh_token: "1//refresh", expires_in: 3599, id_token: idToken("peter@example.com"),
    scope: "openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/calendar.events",
  };
});
afterEach(() => {
  if (prevDataDir === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prevDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

async function finished(id: string) {
  for (let i = 0; i < 100; i++) {
    const state = signInStatus(id);
    if (state && state.status !== "waiting") return state;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("sign-in never finished");
}

describe("signing in to Google", () => {
  it("asks for the defaults plus what the user added, then trades the code with PKCE and keeps the sign-in", async () => {
    const rec = record();
    const started = await startSignIn(config, ["calendar-write"], port(), rec);
    if (!("authUrl" in started)) throw new Error(started.error);
    const url = new URL(started.authUrl);
    expect(url.origin + url.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(url.searchParams.get("client_id")).toBe("own-id.apps.googleusercontent.com");
    const redirectUri = url.searchParams.get("redirect_uri")!;
    expect(redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/);
    expect(url.searchParams.get("scope")!.split(" ").map((s) => s.replace("https://www.googleapis.com/auth/", ""))).toEqual(
      ["openid", "email", "gmail.readonly", "gmail.send", "calendar.readonly", "drive.readonly", "calendar.events"]);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("access_type")).toBe("offline");
    expect(url.searchParams.get("prompt")).toBe("consent");

    // What the browser does once the user approves.
    const page = await fetch(`${redirectUri}?code=the-code&state=${url.searchParams.get("state")}`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("Signed in to Google");
    expect(await finished("google-workspace")).toEqual({ status: "done", account: "peter@example.com" });

    const form = new URLSearchParams(tokenCalls[0].body);
    expect(tokenCalls[0].url).toBe("https://oauth2.googleapis.com/token");
    expect(Object.fromEntries(form)).toMatchObject({
      grant_type: "authorization_code", code: "the-code", redirect_uri: redirectUri,
      client_id: "own-id.apps.googleusercontent.com", client_secret: "own-secret",
    });
    expect(form.get("code_verifier")).toMatch(/^[A-Za-z0-9_-]{43,}$/);
    expect(vault.get("GOOGLE_REFRESH_TOKEN")).toBe("1//refresh");
    expect(vault.get("GOOGLE_ACCESS_TOKEN")).toBe("ya29.access");
    // The user ticked calendar changes and Google granted them.
    expect(rec.setOAuthGrant).toHaveBeenCalledWith("google-workspace", "peter@example.com", ["calendar-write"]);
    expect(rec.markInstalled).toHaveBeenCalledWith("google-workspace", true);
  });

  it("refuses a redirect whose state is not this sign-in's, and trades nothing", async () => {
    const started = await startSignIn(config, [], port(), record());
    if (!("authUrl" in started)) throw new Error(started.error);
    const redirectUri = new URL(started.authUrl).searchParams.get("redirect_uri")!;
    const page = await fetch(`${redirectUri}?code=stolen&state=not-it`);
    expect(page.status).toBe(400);
    expect((await finished("google-workspace")).status).toBe("failed");
    expect(tokenCalls).toHaveLength(0);
    expect(vault.has("GOOGLE_REFRESH_TOKEN")).toBe(false);
  });

  it("says so when Google hands back no lasting sign-in", async () => {
    delete tokenAnswer.refresh_token;
    const started = await startSignIn(config, [], port(), record());
    if (!("authUrl" in started)) throw new Error(started.error);
    const url = new URL(started.authUrl);
    await fetch(`${url.searchParams.get("redirect_uri")}?code=c&state=${url.searchParams.get("state")}`);
    const state = await finished("google-workspace");
    expect(state.status).toBe("failed");
    expect(state.error).toContain("didn't give LAX a lasting sign-in");
  });

  it("signs in through LAX's own app when the user has none, and says when LAX's isn't set up", async () => {
    vault.clear();
    expect(await startSignIn(config, [], port(), record())).toEqual({ error: "LAX's own Google app isn't set up yet. Use your own app for now." });
    writeFileSync(join(dataDir, "oauth-clients.json"), JSON.stringify({ google: { clientId: "lax-id.apps.googleusercontent.com", clientSecret: "lax-secret" } }));
    const started = await startSignIn(config, [], port(), record());
    if (!("authUrl" in started)) throw new Error(started.error);
    expect(new URL(started.authUrl).searchParams.get("client_id")).toBe("lax-id.apps.googleusercontent.com");
  });

  it("refuses an access option Google's declaration doesn't have", async () => {
    expect(await startSignIn(config, ["drive-everything"], port(), record())).toEqual({ error: "Google has no access option drive-everything." });
  });

  it("says an admin may have to approve when the consent screen declines", async () => {
    const started = await startSignIn(config, [], port(), record());
    if (!("authUrl" in started)) throw new Error(started.error);
    const url = new URL(started.authUrl);
    await fetch(`${url.searchParams.get("redirect_uri")}?error=access_denied&state=${url.searchParams.get("state")}`);
    const state = await finished("google-workspace");
    expect(state.error).toContain("an admin may have to approve Local Agent X first");
    expect(tokenCalls).toHaveLength(0);
  });
});

// PKCE as the service enforces it (RFC 7636): it keeps the challenge from the
// authorize URL and refuses the trade unless the verifier hashes to it. The
// expected challenge is computed here, not by the app's own helper.
describe("the PKCE proof a sign-in sends", () => {
  /** One whole sign-in: the URL the browser is given and the form the token server gets. */
  async function signIn(service: Parameters<typeof startSignIn>[0]) {
    tokenCalls.length = 0;
    const started = await startSignIn(service, [], port(), record());
    if (!("authUrl" in started)) throw new Error(started.error);
    const query = new URL(started.authUrl).searchParams;
    await fetch(`${query.get("redirect_uri")}?code=the-code&state=${query.get("state")}`);
    expect((await finished(service.id)).status).toBe("done");
    const form = new URLSearchParams(tokenCalls[0].body);
    expect(form.get("code")).toBe("the-code");
    return { authUrl: started.authUrl, query, form };
  }

  it("sends the verifier's S256 hash through the browser, and the verifier itself only in the trade", async () => {
    const verifiers = new Set<string>();
    for (let i = 0; i < 2; i++) {
      const { authUrl, query, form } = await signIn(config);
      const verifier = form.get("code_verifier") ?? "";
      expect(verifier).toMatch(/^[A-Za-z0-9._~-]{43,128}$/);
      expect(query.get("code_challenge_method")).toBe("S256");
      expect(query.get("code_challenge")).not.toBe(verifier);
      expect(decodeURIComponent(authUrl)).not.toContain(verifier);
      expect(query.get("code_challenge")).toBe(createHash("sha256").update(verifier).digest("base64url"));
      verifiers.add(verifier);
    }
    expect(verifiers.size, "each sign-in makes its own verifier").toBe(2);
  });

  it("sends neither to a service declared without PKCE", async () => {
    if (config.auth?.type !== "oauth") throw new Error("Google's declaration has no sign-in");
    const { query, form } = await signIn({ ...config, auth: { ...config.auth, pkce: false } });
    expect(query.has("code_challenge")).toBe(false);
    expect(query.has("code_challenge_method")).toBe(false);
    expect(form.has("code_verifier")).toBe(false);
  });
});

// Microsoft: an app with no secret (PKCE alone), redirecting to localhost on
// any port, naming a work account that has no email by its sign-in name, and
// echoing granted scopes in its own spelling.
describe("signing in to Microsoft", () => {
  const microsoft = { ...microsoft365Integration, secretName: "" };

  it("trades the code with the app's ID alone, and records the options Microsoft granted", async () => {
    vault = new Map([["MICROSOFT_OAUTH_CLIENT_ID", "ms-app"]]);
    tokenAnswer = {
      access_token: "eyJ.ms", refresh_token: "M.r", expires_in: 3600,
      id_token: `x.${Buffer.from(JSON.stringify({ preferred_username: "peter@contoso.com" })).toString("base64url")}.y`,
      scope: "openid profile email https://graph.microsoft.com/Mail.Read https://graph.microsoft.com/calendars.readwrite",
    };
    const rec = record();
    const started = await startSignIn(microsoft, ["calendar-write"], port(), rec);
    if (!("authUrl" in started)) throw new Error(started.error);
    const url = new URL(started.authUrl);
    const redirectUri = url.searchParams.get("redirect_uri")!;
    expect(redirectUri).toMatch(/^http:\/\/localhost:\d+\/$/);
    expect(url.searchParams.get("scope")).toContain("offline_access");
    // The listener is on 127.0.0.1, which is where localhost reaches.
    const page = await fetch(`${redirectUri.replace("localhost", "127.0.0.1")}?code=c&state=${url.searchParams.get("state")}`);
    expect(page.status).toBe(200);
    expect(await finished("microsoft-365")).toEqual({ status: "done", account: "peter@contoso.com" });
    const form = Object.fromEntries(new URLSearchParams(tokenCalls[0].body));
    expect(form.client_id).toBe("ms-app");
    expect(form).not.toHaveProperty("client_secret");
    expect(vault.get("MICROSOFT_REFRESH_TOKEN")).toBe("M.r");
    expect(rec.setOAuthGrant).toHaveBeenCalledWith("microsoft-365", "peter@contoso.com", ["calendar-write"]);
  });

  it("signs in through LAX's own Microsoft app from its ID alone", async () => {
    vault = new Map();
    writeFileSync(join(dataDir, "oauth-clients.json"), JSON.stringify({ microsoft: { clientId: "lax-ms-app" } }));
    const started = await startSignIn(microsoft, [], port(), record());
    if (!("authUrl" in started)) throw new Error(started.error);
    expect(new URL(started.authUrl).searchParams.get("client_id")).toBe("lax-ms-app");
  });
});

// X: only the user's own Native App, a callback on the one port X has
// registered, and the account read from the API (no ID token).
describe("signing in to X", () => {
  const x = { ...twitterIntegration, secretName: "TWITTER_BEARER_TOKEN" };

  it("asks for the user's own app when none is saved", async () => {
    vault = new Map();
    expect(await startSignIn(x, [], port(), record())).toEqual({ error: "X signs in through your own X app: paste its client ID under Use your own X app." });
  });

  it("listens on the registered callback, then reads who signed in", async () => {
    vault = new Map([["TWITTER_OAUTH_CLIENT_ID", "x-app"]]);
    tokenAnswer = { access_token: "x-user", refresh_token: "x-r", expires_in: 7200, scope: "tweet.read tweet.write users.read media.write offline.access" };
    apiAnswer = { data: { id: "1", username: "lax_dev" } };
    const started = await startSignIn(x, [], port(), record());
    if (!("authUrl" in started)) throw new Error(started.error);
    const url = new URL(started.authUrl);
    expect(url.origin + url.pathname).toBe("https://x.com/i/oauth2/authorize");
    expect(url.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:43917/callback");
    await fetch(`http://127.0.0.1:43917/callback?code=c&state=${url.searchParams.get("state")}`);
    expect(await finished("twitter")).toEqual({ status: "done", account: "lax_dev" });
    expect(tokenCalls.map((c) => c.url)).toEqual(["https://api.x.com/2/oauth2/token", "https://api.x.com/2/users/me"]);
    expect(vault.get("TWITTER_ACCESS_TOKEN")).toBe("x-user");
  });

  it("names the app when it revokes the sign-in, since a Native App has no secret", async () => {
    vault = new Map([["TWITTER_OAUTH_CLIENT_ID", "x-app"], ["TWITTER_REFRESH_TOKEN", "x-r"]]);
    await revokeSignIn(x, port());
    expect(tokenCalls[0].url).toBe("https://api.x.com/2/oauth2/revoke");
    expect(Object.fromEntries(new URLSearchParams(tokenCalls[0].body))).toEqual({ token: "x-r", token_type_hint: "refresh_token", client_id: "x-app" });
  });
});
