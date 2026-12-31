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
const { freshenAppTokens } = await import("./app-tokens.js");
const { laxOAuthClient } = await import("./oauth-clients.js");
const { googleWorkspaceIntegration } = await import("./builtins/google-workspace.js");
const { microsoft365Integration } = await import("./builtins/microsoft-365.js");
const { twitterIntegration } = await import("./builtins/twitter.js");
const { spotifyIntegration } = await import("./builtins/spotify.js");
const { IntegrationRegistry } = await import("./registry.js");
const { BUILTIN_INTEGRATIONS } = await import("./builtins/index.js");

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
    scope: "openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send https://www.googleapis.com/auth/calendar.readonly https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/calendar.events",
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
    expect(url.searchParams.get("prompt")).toBe("select_account consent");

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

  it("doesn't record access Google still lists from an earlier sign-in when this one didn't pick it", async () => {
    const rec = record();
    // The answer lists calendar.events: earlier grants come back too (include_granted_scopes).
    const started = await startSignIn(config, [], port(), rec);
    if (!("authUrl" in started)) throw new Error(started.error);
    const url = new URL(started.authUrl);
    await fetch(`${url.searchParams.get("redirect_uri")}?code=c&state=${url.searchParams.get("state")}`);
    expect((await finished("google-workspace")).status).toBe("done");
    expect(rec.setOAuthGrant).toHaveBeenCalledWith("google-workspace", "peter@example.com", []);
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

  it("signs in and renews through LAX's own app from its ID alone, on PKCE and no secret", async () => {
    vault.clear();
    writeFileSync(join(dataDir, "oauth-clients.json"), JSON.stringify({ google: { clientId: "lax-id.apps.googleusercontent.com" } }));
    const started = await startSignIn(config, [], port(), record());
    if (!("authUrl" in started)) throw new Error(started.error);
    const query = new URL(started.authUrl).searchParams;
    await fetch(`${query.get("redirect_uri")}?code=c&state=${query.get("state")}`);
    expect((await finished("google-workspace")).status).toBe("done");
    const trade = Object.fromEntries(new URLSearchParams(tokenCalls[0].body));
    expect(trade.client_id).toBe("lax-id.apps.googleusercontent.com");
    expect(trade).not.toHaveProperty("client_secret");
    expect(createHash("sha256").update(trade.code_verifier).digest("base64url")).toBe(query.get("code_challenge"));

    // The access token is gone, so the next use renews it.
    vault.delete("GOOGLE_ACCESS_TOKEN");
    tokenCalls.length = 0;
    tokenAnswer = { access_token: "ya29.renewed", expires_in: 3599 };
    expect(await freshenAppTokens(["GOOGLE_ACCESS_TOKEN"], port())).toEqual([]);
    expect(Object.fromEntries(new URLSearchParams(tokenCalls[0].body))).toEqual({
      grant_type: "refresh_token", refresh_token: "1//refresh", client_id: "lax-id.apps.googleusercontent.com",
    });
    expect(vault.get("GOOGLE_ACCESS_TOKEN")).toBe("ya29.renewed");
  });

  it("says what Google said when it refuses the trade, and keeps nothing", async () => {
    vault.clear();
    writeFileSync(join(dataDir, "oauth-clients.json"), JSON.stringify({ google: { clientId: "lax-id.apps.googleusercontent.com" } }));
    tokenAnswer = { error: "invalid_request", error_description: "client_secret is missing." };
    const rec = record();
    const started = await startSignIn(config, [], port(), rec);
    if (!("authUrl" in started)) throw new Error(started.error);
    const query = new URL(started.authUrl).searchParams;
    await fetch(`${query.get("redirect_uri")}?code=c&state=${query.get("state")}`);
    const state = await finished("google-workspace");
    expect(state.status).toBe("failed");
    expect(state.error).toContain("client_secret is missing.");
    expect(vault.size).toBe(0);
    expect(rec.markInstalled).not.toHaveBeenCalled();
  });

  it("never sends a secret from the data folder that has no client ID beside it", async () => {
    vault.clear();
    writeFileSync(join(dataDir, "oauth-clients.json"), JSON.stringify({ google: { clientSecret: "stray" } }));
    expect(laxOAuthClient(googleWorkspaceIntegration.auth as never)?.clientSecret).toBeUndefined();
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

  it("trades each of two overlapping sign-ins with its own verifier", async () => {
    vault.set("MICROSOFT_OAUTH_CLIENT_ID", "ms-app");
    // One faked token server answers both services: with no scope list, each
    // is granted what it asked for.
    tokenAnswer.scope = undefined;
    const begin = async (service: Parameters<typeof startSignIn>[0], code: string) => {
      const started = await startSignIn(service, [], port(), record());
      if (!("authUrl" in started)) throw new Error(started.error);
      return { id: service.id, code, query: new URL(started.authUrl).searchParams };
    };
    const google = await begin(config, "google-code");
    const microsoft = await begin({ ...microsoft365Integration, secretName: "" }, "microsoft-code");
    const verifiers = new Set<string>();
    for (const { id, code, query } of [google, microsoft]) {
      const redirect = query.get("redirect_uri")!.replace("localhost", "127.0.0.1");
      await fetch(`${redirect}?code=${code}&state=${query.get("state")}`);
      expect((await finished(id)).status).toBe("done");
      const trades = tokenCalls.map((c) => new URLSearchParams(c.body)).filter((form) => form.get("code") === code);
      expect(trades).toHaveLength(1);
      const verifier = trades[0].get("code_verifier") ?? "";
      expect(createHash("sha256").update(verifier).digest("base64url"), id).toBe(query.get("code_challenge"));
      verifiers.add(verifier);
    }
    expect(verifiers.size).toBe(2);
  });
});

// The user can untick access at the service's consent screen, so what the
// token answer says was granted decides, not what was asked for. Recorded in
// the real registry, which offers the agent an action only once its option is.
describe("the optional access a sign-in records", () => {
  /** Sign in asking for `asked`, the service answering `scope` (undefined: no such field).
   *  The answer also lists the access the sign-in always asks for: without
   *  that the sign-in fails ("a sign-in granted less than it needs", below). */
  async function signIn(service: Parameters<typeof startSignIn>[0], asked: string[], scope: string | undefined) {
    const own = service.auth?.type === "oauth" ? service.auth.scopes : [];
    tokenAnswer.scope = scope === undefined ? undefined : [...own, scope].join(" ");
    const secrets = { has: (name: string) => vault.has(name) };
    const started = await startSignIn(service, asked, port(), new IntegrationRegistry(dataDir, secrets));
    if (!("authUrl" in started)) throw new Error(started.error);
    const query = new URL(started.authUrl).searchParams;
    await fetch(`${query.get("redirect_uri")!.replace("localhost", "127.0.0.1")}?code=c&state=${query.get("state")}`);
    expect((await finished(service.id)).status).toBe("done");
    // Read back from disk, as the next start of the app does.
    const kept = new IntegrationRegistry(dataDir, secrets);
    return { asked: query.get("scope")!.split(" "), options: kept.get(service.id)!.oauthOptions, offered: kept.getAgentContext() };
  }

  const CALENDAR = "https://www.googleapis.com/auth/calendar.events";
  const DRIVE = "https://www.googleapis.com/auth/drive.file";
  const ADD_EVENT = "- POST /calendar/v3/calendars/primary/events";
  const CREATE_FILE = "- POST /upload/drive/v3/files";

  it("leaves out an option the user asked for and the service did not grant", async () => {
    const got = await signIn(config, ["calendar-write", "drive-write"], `openid ${DRIVE}`);
    expect(got.asked).toEqual(expect.arrayContaining([CALENDAR, DRIVE]));
    expect(got.options).toEqual(["drive-write"]);
    expect(got.offered).toContain(CREATE_FILE);
    expect(got.offered).not.toContain(ADD_EVENT);
  });

  it("leaves out an option when only one of the two scopes it needs was granted", async () => {
    vault = new Map([["SPOTIFY_CLIENT_ID", "spotify-app"]]);
    const spotify = { ...spotifyIntegration, secretName: "" };
    const got = await signIn(spotify, ["playlists-write", "library-write"], "playlist-modify-private user-library-modify");
    expect(got.asked).toEqual(expect.arrayContaining(["playlist-modify-public", "playlist-modify-private", "user-library-modify"]));
    expect(got.options).toEqual(["library-write"]);
    expect(got.offered).toContain("- PUT /me/library");
    expect(got.offered).not.toContain("- POST /me/playlists");
  });

  it("matches scopes answered as full URLs in another case to the short names asked for", async () => {
    vault = new Map([["MICROSOFT_OAUTH_CLIENT_ID", "ms-app"]]);
    const got = await signIn({ ...microsoft365Integration, secretName: "" }, ["calendar-write", "files-write", "mail-organize"],
      "openid https://graph.microsoft.com/calendars.readwrite https://graph.microsoft.com/MAIL.READWRITE https://graph.microsoft.com/Files.Read");
    expect(got.asked).toEqual(expect.arrayContaining(["Calendars.ReadWrite", "Files.ReadWrite", "Mail.ReadWrite"]));
    expect(got.options).toEqual(["calendar-write", "mail-organize"]);
    expect(got.offered).toContain("- PATCH /me/messages/{id}");
    expect(got.offered).not.toContain("- PUT /me/drive/root:/{filename}:/content");
  });

  it("records what was asked for when the answer names no scope", async () => {
    const got = await signIn(config, ["calendar-write", "drive-write"], undefined);
    expect(got.options).toEqual(["calendar-write", "drive-write"]);
    expect(got.offered).toContain(ADD_EVENT);
    expect(got.offered).toContain(CREATE_FILE);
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
      scope: "openid profile email https://graph.microsoft.com/User.Read https://graph.microsoft.com/Mail.Read https://graph.microsoft.com/Mail.Send https://graph.microsoft.com/Files.Read https://graph.microsoft.com/calendars.readwrite",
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

// The user closed the browser tab and pressed Sign in again: the earlier
// attempt's listener is still waiting, and on X's one registered port it would
// keep the new attempt from starting. That a sign-in to another service is left
// alone is the overlapping case under "the PKCE proof a sign-in sends".
describe("starting a sign-in again after abandoning one", () => {
  const x = { ...twitterIntegration, secretName: "TWITTER_BEARER_TOKEN" };
  const begun: string[] = [];

  async function begin(service: Parameters<typeof startSignIn>[0]) {
    const started = await startSignIn(service, [], port(), record());
    if (!("authUrl" in started)) throw new Error(started.error);
    const query = new URL(started.authUrl).searchParams;
    const redirect = query.get("redirect_uri")!;
    begun.push(redirect);
    return { redirect, state: query.get("state")! };
  }

  /** The HTTP status a redirect is answered with, or the code of the connection's failure. */
  async function sendRedirect(redirect: string, query: string): Promise<number | string> {
    try {
      return (await fetch(`${redirect}?${query}`, { signal: AbortSignal.timeout(5_000) })).status;
    } catch (e) {
      const { cause, name } = e as Error & { cause?: { code?: string } };
      return cause?.code ?? name;
    }
  }

  beforeEach(() => { vault.set("TWITTER_OAUTH_CLIENT_ID", "x-app"); });
  // A redirect with a wrong state ends whatever still waits there, so no case
  // leaves a listener behind, X's port above all.
  afterEach(async () => {
    for (const redirect of begun.splice(0)) await sendRedirect(redirect, "code=none&state=cleanup");
  });

  it("starts again on the one port the service redirects to, and the new attempt signs in", async () => {
    const first = await begin(x);
    const second = await begin(x);
    expect(second.redirect).toBe(first.redirect);
    expect(second.state).not.toBe(first.state);
    expect(await sendRedirect(second.redirect, `code=second&state=${second.state}`)).toBe(200);
    expect((await finished("twitter")).status).toBe("done");
    expect(new URLSearchParams(tokenCalls[0].body).get("code")).toBe("second");
    expect(vault.get("TWITTER_REFRESH_TOKEN")).toBe("1//refresh");
  });

  it("refuses the abandoned attempt's late redirect, and trades nothing for it", async () => {
    const first = await begin(x);
    await begin(x);
    expect(await sendRedirect(first.redirect, `code=first&state=${first.state}`)).toBe(400);
    expect(signInStatus("twitter")?.status).not.toBe("done");
    expect(tokenCalls).toHaveLength(0);
    expect(vault.has("TWITTER_REFRESH_TOKEN")).toBe(false);
  });

  it("stops listening on each abandoned attempt's own port", async () => {
    const abandoned = [await begin(config), await begin(config)];
    const latest = await begin(config);
    for (const { redirect, state } of abandoned) {
      expect(await sendRedirect(redirect, `code=late&state=${state}`)).toBe("ECONNREFUSED");
    }
    expect(tokenCalls).toHaveLength(0);
    expect(await sendRedirect(latest.redirect, `code=latest&state=${latest.state}`)).toBe(200);
    expect((await finished("google-workspace")).status).toBe("done");
  });

  it("shows the new attempt waiting, not the abandoned one's end", async () => {
    await begin(x);
    const second = await begin(x);
    expect(signInStatus("twitter")).toEqual({ status: "waiting" });
    // Still so after a round trip to the listener, by when the abandoned attempt has settled.
    expect(await sendRedirect(new URL("/elsewhere", second.redirect).href, "")).toBe(404);
    expect(signInStatus("twitter")).toEqual({ status: "waiting" });
  });
});

// Every sign-in built-in but Meta's (`lasting`, meta-sign-in.test.ts): what
// its token answer says was granted decides whether it connects. A new
// sign-in fails here until its answer's form is listed.
describe("a sign-in granted less than it needs", () => {
  const G = "https://www.googleapis.com/auth/";
  /** How each service spells a granted scope; null for one it leaves out. */
  const echo: Record<string, (scope: string) => string | null> = {
    "google-workspace": (s) => (s === "email" ? `${G}userinfo.email` : s),
    "microsoft-365": (s) => (s === "offline_access" ? null : /^[a-z]+$/.test(s) ? s : `https://graph.microsoft.com/${s.toLowerCase()}`),
    spotify: (s) => s,
  };
  /** Services whose answer to the code is not documented to list what was granted. */
  const unlisted = ["ebay", "twitter"];
  const identity = ["openid", "email", "profile", "offline_access"];
  const signIns = BUILTIN_INTEGRATIONS.flatMap((d) => (d.auth?.type === "oauth" && !d.auth.lasting ? [{ config: { ...d, secretName: "" }, auth: d.auth }] : []));
  type SignIn = (typeof signIns)[number];
  const listed = signIns.filter((s) => !unlisted.includes(s.config.id));
  const answerOf = (s: SignIn, scopes: string[]) => scopes.map(echo[s.config.id]).filter(Boolean).join(" ");

  async function signIn({ config: service, auth }: SignIn, scope: string | undefined) {
    vault = new Map([auth.clientId, auth.clientSecret, auth.relay?.redirectName].flatMap((n) => (n ? [[n, "app-value"] as const] : [])));
    const before = new Map(vault);
    tokenAnswer = { access_token: "access", refresh_token: "refresh", expires_in: 3600, ...(scope === undefined ? {} : { scope }) };
    const rec = record();
    const started = await startSignIn(service, [], port(), rec);
    if (!("authUrl" in started)) throw new Error(started.error);
    const url = new URL(started.authUrl);
    const state = url.searchParams.get("state")!;
    // A relayed redirect reaches the port its state names.
    const redirect = auth.relay ? `http://127.0.0.1:${state.split(".")[0]}/callback` : url.searchParams.get("redirect_uri")!.replace("localhost", "127.0.0.1");
    await fetch(`${redirect}?code=c&state=${state}`);
    return { state: await finished(service.id), rec, before, refresh: vault.get(auth.refreshToken) };
  }

  it("covers every sign-in built-in", () => {
    expect(signIns.map((s) => s.config.id).sort()).toEqual([...Object.keys(echo), ...unlisted].sort());
  });

  it.each(listed.map((s) => [s.config.id, s] as const))("%s: fails and keeps nothing when any one of its own scopes is missing", async (_id, s) => {
    const needed = s.auth.scopes.filter((scope) => !identity.includes(scope));
    expect(needed.length).toBeGreaterThan(0);
    for (const missing of needed) {
      const got = await signIn(s, answerOf(s, s.auth.scopes.filter((scope) => scope !== missing)));
      expect(got.state, missing).toEqual({
        status: "failed",
        error: `${s.config.name} didn't give Local Agent X all the access it needs: some of it was left unticked at the consent screen. Sign in again and leave every box ticked.`,
      });
      expect(vault).toEqual(got.before);
      expect(got.rec.setOAuthGrant).not.toHaveBeenCalled();
      expect(got.rec.markInstalled).not.toHaveBeenCalled();
    }
  });

  it.each(listed.map((s) => [s.config.id, s] as const))("%s: connects when all of them come back in the service's own form", async (_id, s) => {
    const got = await signIn(s, answerOf(s, s.auth.scopes));
    expect(got.state.status).toBe("done");
    expect(got.refresh).toBe("refresh");
    expect(got.rec.markInstalled).toHaveBeenCalledWith(s.config.id, true);
  });

  it.each(signIns.map((s) => [s.config.id, s] as const))("%s: an answer that lists no scopes grants what was asked", async (_id, s) => {
    expect((await signIn(s, undefined)).state.status).toBe("done");
  });

  it("reads the percent-encoded list Microsoft documents", async () => {
    const s = listed.find((l) => l.config.id === "microsoft-365")!;
    expect((await signIn(s, encodeURIComponent(answerOf(s, s.auth.scopes)))).state.status).toBe("done");
  });

  it("takes X's answer as it comes: X renamed media.write to media", async () => {
    const s = signIns.find((l) => l.config.id === "twitter")!;
    expect((await signIn(s, "tweet.read tweet.write users.read media offline.access")).state.status).toBe("done");
  });
});

// The user has minutes to approve, and may change the app in Secrets
// meanwhile. The code is traded through the app the sign-in started with, so
// its token says nothing about the changed one: that is tried on the next use.
describe("an app changed while the consent page is open", () => {
  const signIns = BUILTIN_INTEGRATIONS.flatMap((d) => (d.auth?.type === "oauth" ? [{ config: { ...d, secretName: "" }, auth: d.auth }] : []));
  type SignIn = (typeof signIns)[number];
  const renewable = signIns.filter((s) => !s.auth.lasting);
  const appNames = ({ auth }: SignIn) => [auth.clientId, ...(auth.clientSecret ? [auth.clientSecret] : [])];

  /** Sign in, with `whileOpen` run between the start and the approval, then forget the calls it made. */
  async function signIn(s: SignIn, whileOpen: () => void) {
    const { config: service, auth } = s;
    vault = new Map([...appNames(s), auth.relay?.redirectName].flatMap((n) => (n ? [[n, "good"] as const] : [])));
    tokenAnswer = { access_token: "access", refresh_token: "refresh", expires_in: 3600 };
    const started = await startSignIn(service, [], port(), record());
    if (!("authUrl" in started)) throw new Error(started.error);
    whileOpen();
    const url = new URL(started.authUrl);
    const state = url.searchParams.get("state")!;
    const redirect = auth.relay ? `http://127.0.0.1:${state.split(".")[0]}/callback` : url.searchParams.get("redirect_uri")!.replace("localhost", "127.0.0.1");
    await fetch(`${redirect}?code=c&state=${state}`);
    expect((await finished(service.id)).status).toBe("done");
    expect(vault.get(auth.accessToken)).toBeTruthy();
    tokenCalls.length = 0;
  }

  it.each(renewable.flatMap((s) => appNames(s).map((name) => [s.config.id, name, s] as const)))("%s: a changed %s is tried on the next use, and its refusal said", async (_id, name, s) => {
    await signIn(s, () => vault.set(name, "wrong"));
    tokenAnswer = { error: "invalid_client" };
    expect(await freshenAppTokens([s.auth.accessToken], port())).toEqual([`${s.config.name} refused to renew the sign-in (HTTP 400: invalid_client).`]);
    expect(tokenCalls.map((c) => c.url)).toEqual([s.auth.tokenUrl]);
  });

  it.each(renewable.map((s) => [s.config.id, s] as const))("%s: nothing changed, nothing exchanged again", async (_id, s) => {
    await signIn(s, () => {});
    expect(await freshenAppTokens([s.auth.accessToken], port())).toEqual([]);
    expect(tokenCalls).toHaveLength(0);
  });

  it("instagram: a changed app secret exchanges nothing, since the sign-in renews with its own token", async () => {
    const s = signIns.find((l) => l.config.id === "instagram")!;
    apiAnswer = { access_token: "long-lived", expires_in: 5_184_000 };
    await signIn(s, () => vault.set(s.auth.clientSecret!, "wrong"));
    expect(await freshenAppTokens([s.auth.accessToken], port())).toEqual([]);
    expect(tokenCalls).toHaveLength(0);
  });
});
