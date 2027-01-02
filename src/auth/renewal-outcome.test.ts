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
import { saveAnthropicTokens } from "./anthropic.js";
import { AUTH_PROVIDERS } from "./auth-provider.js";
import { saveTokens } from "./index.js";
import { _resetRefusedTokensForTests, renewalFailureKind, renewalFailureOf } from "./renewal-outcome.js";
import { _resetMasterKeyCacheForTests, _setMasterKeyCacheForTests } from "./storage.js";
import { saveXaiTokens } from "./xai.js";

let dir: string;
beforeEach(() => {
  expect(homedir()).toContain(tmpdir()); // never the real one
  dir = mkdtempSync(join(tmpdir(), "lax-renewal-"));
  vi.stubEnv("LAX_DATA_DIR", dir);
  for (const name of ["ANTHROPIC_OAUTH_TOKEN", "LAX_ANTHROPIC_CLI_TRANSPORT", "XAI_API_KEY"]) vi.stubEnv(name, undefined);
  _setMasterKeyCacheForTests(randomBytes(32));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  _resetMasterKeyCacheForTests();
  _resetRefusedTokensForTests();
  rmSync(dir, { recursive: true, force: true });
});

const RAN_OUT = { accessToken: "old", refreshToken: "old-refresh", expiresAt: Date.now() - 1 };
const SIGNED_IN = {
  anthropic: () => saveAnthropicTokens({ ...RAN_OUT, method: "oauth", provider: "anthropic" }),
  codex: () => saveTokens(RAN_OUT),
  xai: () => saveXaiTokens({ ...RAN_OUT, tokenEndpoint: "https://auth.x.ai/oauth2/token", authorizationEndpoint: "https://accounts.x.ai/oauth2/auth", provider: "xai" }),
};
type Subscription = keyof typeof SIGNED_IN;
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
    ["an unlisted 401", async () => new Response("no", { status: 401 })],
    ["invalid_token", async () => Response.json({ error: "invalid_token" }, { status: 400 })],
    ["a code nobody listed", async () => Response.json({ error: "account_disabled" }, { status: 403 })],
  ])("says to sign in again after %s, and asks that token only once", async (_why, answer) => {
    const asked = vi.fn(answer);
    vi.stubGlobal("fetch", asked);
    SIGNED_IN[id]();
    for (let i = 0; i < 3; i++) expect(await read(id)).toBeNull();
    for (const said of refusals(id)) {
      expect(said).toMatch(/expired or been revoked/);
      expect(said).not.toContain("don't need to sign in again");
    }
    expect(asked).toHaveBeenCalledOnce();
  });

  it.each([
    ["a page that is not the sign-in server's", async () => new Response("<html>blocked</html>", { status: 403 })],
    ["an answer that is no JSON", async () => new Response("<html>welcome</html>")],
  ])("says it could not tell after %s, and keeps the sign-in", async (_why, answer) => {
    vi.stubGlobal("fetch", answer);
    SIGNED_IN[id]();
    expect(await read(id)).toBeNull();
    for (const said of refusals(id)) {
      expect(said).toMatch(/couldn't tell why/);
      expect(said).not.toMatch(/don't need to sign in again|expired/);
    }
    expect(new ProviderNotConnectedError(id).isInterrupted).toBe(false);
    vi.stubGlobal("fetch", async () => Response.json({ access_token: "new", refresh_token: "r2", expires_in: 3600 }));
    expect(await read(id)).toMatchObject({ credential: expect.stringMatching(/new$/) });
  });
});

it("a sign-in server that is busy refused nothing", () => {
  for (const status of [408, 425, 429, 500, 503]) {
    expect(renewalFailureKind(new RefreshRefusedError("m", (p) => p.test('{"error":"x"}'), status)), String(status)).toBe("unreachable");
  }
  expect(renewalFailureKind(new DOMException("The operation was aborted due to timeout", "TimeoutError"))).toBe("unreachable");
});

it("ANTHROPIC_OAUTH_TOKEN alone lists Claude, as a turn runs on it", () => {
  const listed = () => AUTH_PROVIDERS.anthropic.hasCredential({ secretsStore: { get: () => undefined } as never });
  expect(listed()).toBe(false);
  vi.stubEnv("ANTHROPIC_OAUTH_TOKEN", "made-up");
  expect(listed()).toBe(true);
});
