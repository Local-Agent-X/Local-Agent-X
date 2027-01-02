// What tells a sign-in that ended from a provider never signed in to (signInHasEnded):
// side work runs on no other provider after the first. Real stores, in a throwaway folder.
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("../chat-ws/broadcast.js", () => ({ broadcastAll: vi.fn() }));

import { getClaudeCredentialsPath, saveAnthropicTokens } from "./anthropic.js";
import { AUTH_PROVIDERS } from "./auth-provider.js";
import { saveTokens } from "./index.js";
import { _resetAbandonedRefreshTokens, signInHasEnded, tickAnthropic, tickCodex, tickXai } from "./refresh.js";
import { _resetMasterKeyCacheForTests, _setMasterKeyCacheForTests } from "./storage.js";
import { saveXaiTokens } from "./xai.js";
import { PROVIDER_IDS } from "../providers/provider-ids.js";

let dir: string;
beforeEach(() => {
  expect(homedir()).toContain(tmpdir()); // never the real one
  dir = mkdtempSync(join(tmpdir(), "lax-sign-in-ended-"));
  vi.stubEnv("LAX_DATA_DIR", dir);
  vi.stubEnv("ANTHROPIC_OAUTH_TOKEN", undefined);
  vi.stubEnv("LAX_ANTHROPIC_CLI_TRANSPORT", undefined);
  _setMasterKeyCacheForTests(randomBytes(32));
  _resetAbandonedRefreshTokens();
  vi.stubGlobal("fetch", async () => Response.json({ error: "invalid_grant" }, { status: 400 }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  _resetMasterKeyCacheForTests();
  rmSync(getClaudeCredentialsPath(), { force: true });
  rmSync(dir, { recursive: true, force: true });
});

const OLD = { accessToken: "old", refreshToken: "old-refresh", expiresAt: Date.now() - 1 };
const lose = {
  anthropic: async () => { saveAnthropicTokens({ ...OLD, method: "oauth", provider: "anthropic" }); await tickAnthropic(); },
  codex: async () => { saveTokens(OLD); await tickCodex(); },
  xai: async () => { saveXaiTokens({ ...OLD, tokenEndpoint: "https://auth.x.ai/oauth2/token", authorizationEndpoint: "https://accounts.x.ai/oauth2/auth", provider: "xai" }); await tickXai(); },
};

it("is none of them before any was signed in to", () => {
  expect(PROVIDER_IDS.filter(signInHasEnded)).toEqual([]);
});

it.each(Object.entries(lose))("is %s once its provider refused to renew it", async (id, loseIt) => {
  await loseIt();
  expect(PROVIDER_IDS.filter(signInHasEnded)).toEqual([id]);
});

it("is Claude once the Claude CLI's login it ran on ran out", () => {
  const file = getClaudeCredentialsPath();
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ claudeAiOauth: { accessToken: "made-up", expiresAt: Date.now() - 1 } }));
  expect(PROVIDER_IDS.filter(signInHasEnded)).toEqual(["anthropic"]);
});

it("ANTHROPIC_OAUTH_TOKEN alone lists Claude, as a turn runs on it", () => {
  const listed = () => AUTH_PROVIDERS.anthropic.hasCredential({ secretsStore: { get: () => undefined } as never });
  expect(listed()).toBe(false);
  vi.stubEnv("ANTHROPIC_OAUTH_TOKEN", "made-up");
  expect(listed()).toBe(true);
});
