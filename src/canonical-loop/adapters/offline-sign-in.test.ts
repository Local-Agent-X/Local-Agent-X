// A sign-in that ran out while the internet is down: the token cannot be
// renewed, and that is the connection's failure, waited out like the model
// call's own. Reported as "not signed in", it ended the task at once and sent
// the owner to sign in again. Codex and the Claude subscription are the
// providers whose transport renews its token inside the call.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Op } from "../../ops/types.js";

const home = mkdtempSync(join(tmpdir(), "lax-offline-home-"));
vi.mock("node:os", async (orig) => ({ ...(await orig<typeof import("node:os")>()), homedir: () => home }));
const previous = { data: process.env.LAX_DATA_DIR, token: process.env.ANTHROPIC_OAUTH_TOKEN };
process.env.LAX_DATA_DIR = join(home, ".lax");
delete process.env.ANTHROPIC_OAUTH_TOKEN;

const { saveTokens } = await import("../../auth/index.js");
const { saveAnthropicTokens } = await import("../../auth/anthropic.js");
const { defaultCodexTransport } = await import("./codex-transport.js");
const { defaultAnthropicTransport } = await import("./anthropic-transport.js");
const { recoverProviderOutage } = await import("../turn-loop/provider-recovery-ladder.js");

beforeEach(() => {
  const expiresAt = Date.now() - 60_000;
  saveTokens({ accessToken: "old-access", refreshToken: "refresh", expiresAt } as Parameters<typeof saveTokens>[0]);
  saveAnthropicTokens({ accessToken: "old-access", refreshToken: "refresh", expiresAt, method: "oauth", provider: "anthropic" });
});
afterEach(() => vi.unstubAllGlobals());
afterAll(() => {
  if (previous.data === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = previous.data;
  if (previous.token !== undefined) process.env.ANTHROPIC_OAUTH_TOKEN = previous.token;
  rmSync(home, { recursive: true, force: true });
});

const TRANSPORTS = { codex: defaultCodexTransport, "Claude subscription": defaultAnthropicTransport };
const request = { model: "m", systemPrompt: "s", messages: [{ role: "user" as const, content: "hi" }], tools: [], signal: new AbortController().signal, preferDirectHttp: true };
const op = () => ({ id: "op-offline-sign-in", lane: "interactive", canonical: { state: "running" }, contextPack: { routing: {} } }) as unknown as Op;
const nothing = { streamed: false, finalized: 0, toolCalls: 0, observedTools: 0 };

async function failure(name: keyof typeof TRANSPORTS, renewal: () => Promise<Response>) {
  vi.stubGlobal("fetch", vi.fn(renewal));
  for await (const ev of TRANSPORTS[name]().stream(request)) if (ev.type === "error") return ev;
  throw new Error("the transport reported no error");
}

describe.each(Object.keys(TRANSPORTS) as Array<keyof typeof TRANSPORTS>)("%s, a sign-in to renew", (name) => {
  it("with the connection down is waited for", async () => {
    const error = await failure(name, async () => {
      throw new TypeError("fetch failed", { cause: Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND", syscall: "getaddrinfo" }) });
    });
    expect(error).toMatchObject({ code: "auth_unavailable", unreachable: true, connectionDown: true });
    expect(recoverProviderOutage(op(), error, nothing, () => 0.5)).toMatchObject({ providerWait: { attempt: 1, of: 0, reason: "connection" } });
  });

  it("refused by the sign-in server is not: only its owner can sign in again", async () => {
    const error = await failure(name, async () => new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 }));
    expect(error).toMatchObject({ code: "auth_unavailable" });
    expect((error as { connectionDown?: boolean }).connectionDown).toBeUndefined();
    expect(recoverProviderOutage(op(), error, nothing)).toBeUndefined();
  });
});
