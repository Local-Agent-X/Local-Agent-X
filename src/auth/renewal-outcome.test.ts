// A sign-in the network kept from being renewed is not one that expired: what each
// subscription's credential says of it, and the words the user reads. Real stores, in a
// throwaway folder.
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../chat-ws/broadcast.js", () => ({ broadcastAll: vi.fn() }));

import { ProviderNotConnectedError } from "../agent-request/unattended-provider.js";
import { RefreshRefusedError } from "../provider-error.js";
import { signInRefusal } from "../routes/chat/run-chat-turn/sign-in-refusal.js";
import { loadAnthropicTokens, saveAnthropicTokens } from "./anthropic.js";
import { AUTH_PROVIDERS } from "./auth-provider.js";
import { loadTokens, saveTokens } from "./index.js";
import { _resetFailedRenewalsForTests, asUsersTry, renewalFailureKind, renewalFailureOf } from "./renewal-outcome.js";
import { _resetMasterKeyCacheForTests, _setMasterKeyCacheForTests } from "./storage.js";
import { loadXaiTokens, saveXaiTokens } from "./xai.js";

let dir: string;
beforeEach(() => {
  expect(homedir()).toContain(tmpdir()); // never the real one
  dir = mkdtempSync(join(tmpdir(), "lax-renewal-"));
  vi.stubEnv("LAX_DATA_DIR", dir);
  for (const name of ["ANTHROPIC_OAUTH_TOKEN", "LAX_ANTHROPIC_CLI_TRANSPORT", "XAI_API_KEY"]) vi.stubEnv(name, undefined);
  _setMasterKeyCacheForTests(randomBytes(32));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  _resetMasterKeyCacheForTests();
  _resetFailedRenewalsForTests();
  rmSync(dir, { recursive: true, force: true });
});

const RAN_OUT = { accessToken: "old", refreshToken: "old-refresh", expiresAt: Date.now() - 1 };
const SIGNED_IN = {
  anthropic: (over = {}) => saveAnthropicTokens({ ...RAN_OUT, ...over, method: "oauth", provider: "anthropic" }),
  codex: (over = {}) => saveTokens({ ...RAN_OUT, ...over }),
  xai: (over = {}) => saveXaiTokens({ ...RAN_OUT, ...over, tokenEndpoint: "https://auth.x.ai/oauth2/token", authorizationEndpoint: "https://accounts.x.ai/oauth2/auth", provider: "xai" }),
};
type Subscription = keyof typeof SIGNED_IN;
const stored = { anthropic: loadAnthropicTokens, codex: loadTokens, xai: loadXaiTokens };
const UNCLEAR = async () => Response.json({ error: "invalid_client" }, { status: 401 });
const read = (id: Subscription) => AUTH_PROVIDERS[id].resolve({}, null);
const refusals = (id: Subscription) => [
  new ProviderNotConnectedError(id).message,
  signInRefusal({ provider: id, apiKey: "" }, "web"),
  signInRefusal({ provider: "gemini", apiKey: "k", providerSwitch: { from: id, to: "gemini", reason: "credential-unavailable" } }, "telegram"),
];

describe.each(Object.keys(SIGNED_IN) as Subscription[])("%s", (id) => {
  it.each([
    ["the network is down", async () => { throw new TypeError("fetch failed"); }],
    ["the sign-in server is down", async () => Response.json({ error: "server_error" }, { status: 503 })],
  ])("does not call the sign-in expired when %s", async (_why, answer) => {
    vi.stubGlobal("fetch", answer);
    SIGNED_IN[id]();
    expect(await read(id)).toBeNull();
    for (const said of refusals(id)) {
      expect(said).toMatch(/could not be renewed.*don't need to sign in again.*internet connection/);
      expect(said).not.toMatch(/expired|revoked/);
    }
  });

  it("says so when the provider refused to renew it, whatever came before", async () => {
    vi.stubGlobal("fetch", async () => { throw new TypeError("fetch failed"); });
    SIGNED_IN[id]();
    await read(id);
    expect(renewalFailureOf(id)).toBe("unreachable");
    vi.stubGlobal("fetch", async () => Response.json({ error: "invalid_grant" }, { status: 400 }));
    expect(await read(id)).toBeNull();
    for (const said of refusals(id)) expect(said).toMatch(/expired or been revoked/);
  });

  it.each([
    ["invalid_token", async () => Response.json({ error: "invalid_token" }, { status: 401 })],
    ["unauthorized_client", async () => Response.json({ error: "unauthorized_client" }, { status: 400 })],
    ["a code in an error object", async () => Response.json({ error: { code: "refresh_token_reused", message: "m", type: "invalid_request_error" } }, { status: 401 })],
  ])("says to sign in again after %s, and asks that token only once", async (_why, answer) => {
    const asked = vi.fn(answer);
    vi.stubGlobal("fetch", asked);
    SIGNED_IN[id]();
    const clock = vi.spyOn(performance, "now");
    for (const day of [0, 1, 2]) { clock.mockReturnValue(day * 24 * 60 * 60_000); expect(await read(id)).toBeNull(); }
    for (const said of refusals(id)) {
      expect(said).toMatch(/expired or been revoked/);
      expect(said).not.toContain("don't need to sign in again");
    }
    expect(asked).toHaveBeenCalledOnce();
  });

  it.each([
    ["a firewall's page", async () => new Response("<html>blocked</html>", { status: 403 })],
    ["a firewall's JSON page", async () => Response.json({ error: "blocked_by_policy", message: "invalid_grant" }, { status: 403 })],
    ["a page that only mentions a refusal", async () => new Response('proxy: {"error":"invalid_grant"}', { status: 400 })],
    ["temporarily_unavailable", async () => Response.json({ error: "temporarily_unavailable" }, { status: 400 })],
    ["a 401 with no code", async () => new Response("no", { status: 401 })],
    ["a refusal of the app, not of the sign-in", async () => Response.json({ error: "invalid_client" }, { status: 401 })],
    ["an answer that is no JSON", async () => new Response("<html>welcome</html>")],
    ["a refusal from where it was redirected to", async (_url: unknown, init?: RequestInit) => init?.redirect === "manual"
      ? new Response(null, { status: 307, headers: { location: "https://login.hotel.example/" } })
      : Response.json({ error: "invalid_grant" }, { status: 400 })],
  ])("says it could not tell after %s, keeps the sign-in, and tries it again later", async (_why, answer) => {
    const asked = vi.fn(answer);
    vi.stubGlobal("fetch", asked);
    SIGNED_IN[id]();
    const clock = vi.spyOn(performance, "now").mockReturnValue(0);
    const readAt = async (minute: number) => { clock.mockReturnValue(minute * 60_000); return read(id); };
    for (const minute of [0, 0.9, 1, 2.9, 3, 6.9]) expect(await readAt(minute)).toBeNull();
    expect(asked).toHaveBeenCalledTimes(3); // at 0, 1 and 3 minutes
    for (const said of refusals(id)) {
      expect(said).toMatch(/couldn't tell why\. Sign in again in Settings → AI & Models/);
      expect(said).not.toMatch(/don't need to sign in again|expired/);
    }
    expect(new ProviderNotConnectedError(id).isInterrupted).toBe(false);
    vi.stubGlobal("fetch", async () => Response.json({ access_token: "new", refresh_token: "r2", expires_in: 3600 }));
    expect(await readAt(7)).toMatchObject({ credential: expect.stringMatching(/new$/) });
  });

  it.each([["nothing answered", async () => { throw new TypeError("fetch failed"); }], ["the answer was unclear", UNCLEAR]])(
    "runs on an access token that still works though %s when it was renewed early", async (_why, answer) => {
      vi.stubGlobal("fetch", answer);
      SIGNED_IN[id]({ expiresAt: Date.now() + 60_000 });
      expect(await read(id)).toMatchObject({ credential: expect.stringMatching(/old$/) });
      expect(renewalFailureOf(id)).toBeUndefined();
    });

  it("the user's own try does not wait, once per press; one nobody made waits on", async () => {
    const asked = vi.fn(UNCLEAR);
    vi.stubGlobal("fetch", asked);
    SIGNED_IN[id]();
    const clock = vi.spyOn(performance, "now").mockReturnValue(0);
    const press = () => asUsersTry(async () => { await read(id); await read(id); });
    await press(); // the first try of all asks once too
    expect(asked).toHaveBeenCalledTimes(1);
    await read(id);
    expect(asked).toHaveBeenCalledTimes(1);
    await press();
    await press();
    expect(asked).toHaveBeenCalledTimes(3);
    clock.mockReturnValue(59_000);
    await read(id);
    expect(asked).toHaveBeenCalledTimes(3);
    clock.mockReturnValue(60_000); // the presses did not put the next one off
    await read(id);
    expect(asked).toHaveBeenCalledTimes(4);
  });

  it("the user's own try does not send a token the provider refused", async () => {
    const asked = vi.fn(async () => Response.json({ error: "invalid_grant" }, { status: 400 }));
    vi.stubGlobal("fetch", asked);
    SIGNED_IN[id]();
    const tokens = stored[id]()!;
    await read(id);
    if (id === "xai") saveXaiTokens(tokens as NonNullable<ReturnType<typeof loadXaiTokens>>);
    await asUsersTry(() => read(id));
    expect(asked).toHaveBeenCalledOnce();
  });
});

it("a sign-in server that is busy refused nothing", () => {
  for (const status of [408, 425, 429, 500, 503]) {
    expect(renewalFailureKind(new RefreshRefusedError("m", { fields: { statusCode: status }, oauthCode: "invalid_grant" })), String(status)).toBe("unreachable");
  }
  expect(renewalFailureKind(new DOMException("The operation was aborted due to timeout", "TimeoutError"))).toBe("unreachable");
});

it("ANTHROPIC_OAUTH_TOKEN alone lists Claude, as a turn runs on it", () => {
  const listed = () => AUTH_PROVIDERS.anthropic.hasCredential({ secretsStore: { get: () => undefined } as never });
  expect(listed()).toBe(false);
  vi.stubEnv("ANTHROPIC_OAUTH_TOKEN", "made-up");
  expect(listed()).toBe(true);
});
