// POST /api/integrations/signin: who may start a sign-in, what it stores, and
// which hosts it allows. The flow itself is integrations/oauth-signin.ts,
// stubbed here.
import { describe, expect, it, vi } from "vitest";
import { Readable } from "node:stream";

const startSignIn = vi.fn(async (..._args: unknown[]) => ({ authUrl: "https://accounts.google.com/o/oauth2/v2/auth?x=1" }));
vi.mock("../../integrations/oauth-signin.js", () => ({ startSignIn, signInStatus: vi.fn(() => ({ status: "waiting" })) }));

const { handleIntegrationSignInRoutes } = await import("./integration-signin.js");
const { googleWorkspaceIntegration } = await import("../../integrations/builtins/google-workspace.js");
const { githubIntegration } = await import("../../integrations/builtins/github.js");
const { twitterIntegration } = await import("../../integrations/builtins/twitter.js");
const { ebayIntegration } = await import("../../integrations/builtins/ebay.js");
const { microsoft365Integration } = await import("../../integrations/builtins/microsoft-365.js");

async function call(body: unknown, role: "operator" | "agent" = "operator", method = "POST", path = "/api/integrations/signin") {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]) as Readable & { headers: Record<string, string> };
  req.headers = {};
  const res = { statusCode: 0, body: "", setHeader() {}, writeHead(s: number) { res.statusCode = s; return res; }, end(c?: string) { if (c) res.body = c; return res; } };
  const vault = new Map<string, string>();
  const egress = { allow: vi.fn(), snapshot: vi.fn(() => ({})) };
  const configs: Record<string, unknown> = {
    "google-workspace": { ...googleWorkspaceIntegration, secretName: "" },
    github: { ...githubIntegration, secretName: "GITHUB_TOKEN" },
    twitter: { ...twitterIntegration, secretName: "TWITTER_BEARER_TOKEN" },
    ebay: { ...ebayIntegration, secretName: "EBAY_CLIENT_ID" },
    "microsoft-365": { ...microsoft365Integration, secretName: "" },
  };
  const ctx = {
    secretsStore: { set: vi.fn((n: string, v: string) => { vault.set(n, v); }), get: (n: string) => vault.get(n) },
    integrations: { get: (id: string) => configs[id] },
    security: { egress },
    broadcastAll: vi.fn(),
  };
  await handleIntegrationSignInRoutes(method, new URL(`http://127.0.0.1${path}`), req as never, res as never, ctx as never, role);
  return { res, vault, egress, ctx, json: res.body ? JSON.parse(res.body) : null };
}

const GOOGLE_ID = "123456789012-abcdefghijklmnopqrstuvwxyz012345.apps.googleusercontent.com";

describe("starting a sign-in", () => {
  it("is the user's to start, never an agent's", async () => {
    const r = await call({ id: "google-workspace" }, "agent");
    expect(r.res.statusCode).toBe(403);
    expect(startSignIn).not.toHaveBeenCalled();
  });

  it("is only for a built-in sign-in integration", async () => {
    expect((await call({ id: "github" })).res.statusCode).toBe(404);
    expect((await call({ id: "nope" })).res.statusCode).toBe(404);
  });

  it("wants both halves of the user's own app, or neither", async () => {
    const r = await call({ id: "google-workspace", clientId: "own-id" });
    expect(r.res.statusCode).toBe(400);
    expect(r.vault.size).toBe(0);
  });

  it("stores the user's own app, allows Google's token and API hosts, and hands back the address to open", async () => {
    startSignIn.mockClear();
    const r = await call({ id: "google-workspace", options: ["calendar-write", 7], clientId: ` ${GOOGLE_ID} `, clientSecret: "own-secret" });
    expect(r.res.statusCode).toBe(200);
    expect(r.json).toEqual({ authUrl: "https://accounts.google.com/o/oauth2/v2/auth?x=1" });
    expect(Object.fromEntries(r.vault)).toEqual({ GOOGLE_OAUTH_CLIENT_ID: GOOGLE_ID, GOOGLE_OAUTH_CLIENT_SECRET: "own-secret" });
    expect(r.egress.allow.mock.calls.flat().sort()).toEqual(["oauth2.googleapis.com", "www.googleapis.com"]);
    expect(r.ctx.broadcastAll).toHaveBeenCalled();
    expect(startSignIn.mock.calls[0][1]).toEqual(["calendar-write"]);
  });

  it("refuses a client ID that is not one (a username in the Microsoft box), storing nothing", async () => {
    startSignIn.mockClear();
    const r = await call({ id: "microsoft-365", clientId: "someusername16ch" });
    expect(r.res.statusCode).toBe(400);
    expect(r.json.error).toMatch(/not a Microsoft 365 client ID/);
    expect(r.vault.size).toBe(0);
    expect(startSignIn).not.toHaveBeenCalled();
  });

  it("stores a Microsoft client ID that is a GUID", async () => {
    const r = await call({ id: "microsoft-365", clientId: "1b2c3d4e-0000-4a5b-8c9d-0123456789ab" });
    expect(r.res.statusCode).toBe(200);
    expect(Object.fromEntries(r.vault)).toEqual({ MICROSOFT_OAUTH_CLIENT_ID: "1b2c3d4e-0000-4a5b-8c9d-0123456789ab" });
  });

  it("stores only the ID of an app that has no secret (X's Native App), and allows X's hosts", async () => {
    const r = await call({ id: "twitter", clientId: "x-app", clientSecret: "ignored" });
    expect(r.res.statusCode).toBe(200);
    expect(Object.fromEntries(r.vault)).toEqual({ TWITTER_OAUTH_CLIENT_ID: "x-app" });
    expect(r.egress.allow.mock.calls.flat().sort()).toEqual(["api.x.com"]);
  });

  it("allows the host eBay says who signed in from, which is not its API's", async () => {
    const r = await call({ id: "ebay" });
    expect(r.res.statusCode).toBe(200);
    expect(r.egress.allow.mock.calls.flat().sort()).toEqual(["api.ebay.com", "apiz.ebay.com"]);
  });

  it("reports how a sign-in stands", async () => {
    const r = await call(undefined, "operator", "GET", "/api/integrations/signin/status?id=google-workspace");
    expect(r.json).toEqual({ status: "waiting" });
  });
});
