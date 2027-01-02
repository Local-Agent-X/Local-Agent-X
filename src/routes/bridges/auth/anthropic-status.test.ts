// Settings' Claude status says what a turn would find: the CLI's login counts while its token
// works, whether or not the CLI is installed.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("../../../anthropic-client/cli-path.js", async (importOriginal) => ({ ...(await importOriginal<object>()), cliVersionOutput: async () => null }));

import { getClaudeCredentialsPath } from "../../../auth/anthropic.js";
import { AUTH_PROVIDERS } from "../../../auth/auth-provider.js";
import { handleAnthropicAuthRoutes } from "./anthropic.js";

type Handler = typeof handleAnthropicAuthRoutes;
const file = getClaudeCredentialsPath();

beforeEach(() => {
  vi.stubEnv("ANTHROPIC_OAUTH_TOKEN", undefined);
  expect(homedir()).toContain(tmpdir()); // never the real one
  vi.stubEnv("LAX_ANTHROPIC_CLI_TRANSPORT", undefined);
});
afterEach(() => { rmSync(file, { force: true }); vi.unstubAllEnvs(); });

async function status(): Promise<Record<string, unknown>> {
  let text = "";
  const res = { writeHead: () => res, setHeader: () => res, end: (body?: string) => { text = body ?? ""; return res; } };
  await handleAnthropicAuthRoutes("GET", new URL("http://127.0.0.1/api/auth/anthropic/status"), { headers: {} } as Parameters<Handler>[2], res as unknown as Parameters<Handler>[3], {} as Parameters<Handler>[4], "operator");
  return JSON.parse(text) as Record<string, unknown>;
}

it.each([["works", 3_600_000, true], ["ran out", -1, false]])("a CLI login that %s", async (_, lasts, isUsable) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ claudeAiOauth: { accessToken: "made-up", expiresAt: Date.now() + lasts } }));
  expect(await status()).toMatchObject({ authenticated: isUsable, cliAuthenticated: isUsable, method: isUsable ? "cli-session" : "none", cliInstalled: false });
  expect(AUTH_PROVIDERS.anthropic.hasCredential({ secretsStore: { get: () => undefined } as never })).toBe(isUsable);
});
