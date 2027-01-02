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
import { signInRefusal } from "../routes/chat/run-chat-turn/sign-in-refusal.js";
import { saveAnthropicTokens } from "./anthropic.js";
import { AUTH_PROVIDERS } from "./auth-provider.js";
import { saveTokens } from "./index.js";
import { renewalWasInterrupted } from "./renewal-interrupted.js";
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
    expect(renewalWasInterrupted(id)).toBe(true);
    vi.stubGlobal("fetch", async () => Response.json({ error: "invalid_grant" }, { status: 400 }));
    expect(await read(id)).toBeNull();
    for (const said of refusals(id)) expect(said).toMatch(/expired or been revoked/);
  });
});

it("ANTHROPIC_OAUTH_TOKEN alone lists Claude, as a turn runs on it", () => {
  const listed = () => AUTH_PROVIDERS.anthropic.hasCredential({ secretsStore: { get: () => undefined } as never });
  expect(listed()).toBe(false);
  vi.stubEnv("ANTHROPIC_OAUTH_TOKEN", "made-up");
  expect(listed()).toBe(true);
});
