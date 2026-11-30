// A request naming a token LAX keeps for an integration (Spotify's, eBay's)
// gets a fresh one first: the agent never sees the client secret, and a token
// that expired an hour ago is never sent. Drives the real tool against a
// scripted undici fetch.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const sent = vi.hoisted(() => ({
  calls: [] as Array<{ url: string; headers: Record<string, string>; body?: string; method?: string }>,
  tokenAnswer: { status: 200, body: "" },
}));
vi.mock("undici", async (importActual) => {
  const actual = await importActual<typeof import("undici")>();
  return {
    ...actual,
    fetch: async (url: unknown, opts?: { headers?: Record<string, string>; body?: string; method?: string }) => {
      sent.calls.push({ url: String(url), headers: { ...(opts?.headers ?? {}) }, body: opts?.body, method: opts?.method });
      const token = String(url).startsWith("https://accounts.spotify.com/");
      const h = new Map([["content-type", "application/json"]]);
      return {
        status: token ? sent.tokenAnswer.status : 200,
        statusText: "OK",
        ok: token ? sent.tokenAnswer.status === 200 : true,
        headers: { get: (k: string) => h.get(k.toLowerCase()) ?? null, forEach: (cb: (v: string, k: string) => void) => h.forEach((v, k) => cb(v, k)) },
        text: async () => (token ? sent.tokenAnswer.body : '{"tracks":{"items":[]}}'),
      };
    },
  };
});
vi.mock("../approval-manager.js", () => ({
  getApprovalManager: () => ({ requestApprovalDetailed: async () => ({ approved: true }) }),
}));
vi.mock("../ops/pre-bless.js", () => ({ getActivePreBlessedSecrets: () => new Set<string>() }));

const { createHttpRequestTool } = await import("./http-request.js");
const { SecretsStore } = await import("../secrets.js");

const APP_TOKEN = "BQ" + "x7".repeat(20);
let dir: string;
let store: InstanceType<typeof SecretsStore>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lax-http-app-token-"));
  store = new SecretsStore(dir);
  store.set("SPOTIFY_CLIENT_ID", "client-id-1", { service: "Spotify" });
  store.set("SPOTIFY_CLIENT_SECRET", "client-secret-1", { service: "Spotify" });
  sent.calls.length = 0;
  sent.tokenAnswer = { status: 200, body: JSON.stringify({ access_token: APP_TOKEN, expires_in: 3600 }) };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const call = (args: Record<string, unknown>) =>
  createHttpRequestTool(store).execute({ _sessionId: "chat-1", _toolCallId: "tc-1", _onEvent: () => undefined, _callContext: "local", ...args });

describe("http_request — a token LAX keeps is renewed before it is sent", () => {
  it("trades the client ID and secret for a token, then sends that token", async () => {
    const res = await call({ url: "https://api.spotify.com/v1/search?q=abba&type=track", headers: { Authorization: "Bearer {{SPOTIFY_ACCESS_TOKEN}}" } });

    expect(res.isError).toBeFalsy();
    expect(sent.calls.map((c) => c.url)).toEqual(["https://accounts.spotify.com/api/token", "https://api.spotify.com/v1/search?q=abba&type=track"]);
    expect(sent.calls[1].headers.Authorization).toBe(`Bearer ${APP_TOKEN}`);
    expect(store.get("SPOTIFY_ACCESS_TOKEN")).toBe(APP_TOKEN);
  });

  it("sends nothing and says why when Spotify refuses the client ID and secret", async () => {
    sent.tokenAnswer = { status: 400, body: JSON.stringify({ error: "invalid_client" }) };
    const res = await call({ url: "https://api.spotify.com/v1/search?q=abba&type=track", headers: { Authorization: "Bearer {{SPOTIFY_ACCESS_TOKEN}}" } });

    expect(res.isError).toBe(true);
    expect(res.content).toContain("Spotify refused the client ID and secret");
    expect(sent.calls.map((c) => c.url)).toEqual(["https://accounts.spotify.com/api/token"]);
  });
});
