// Signing in to Google: the real loopback listener, the redirect a browser
// would make, and a faked token server. What is checked: the authorize URL
// asks for the defaults plus what the user added, the code is traded with
// PKCE through the right app, and the sign-in is kept and recorded.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tokenCalls: Array<{ url: string; body: string }> = [];
let tokenAnswer: Record<string, unknown> = {};
vi.mock("../tools/web-egress.js", () => ({
  canonicalFetch: vi.fn(async (url: string, opts: { body?: string }) => {
    tokenCalls.push({ url, body: opts.body ?? "" });
    return { status: tokenAnswer.access_token ? 200 : 400, text: async () => JSON.stringify(tokenAnswer) };
  }),
}));

const { startSignIn, signInStatus } = await import("./oauth-signin.js");
const { googleWorkspaceIntegration } = await import("./builtins/google-workspace.js");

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
});
