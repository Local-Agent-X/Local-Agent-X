// How much is left of the plan a chat runs on: every provider has an answer,
// numbers or why there are none, and never another account's or a window's that
// has reset. Real sign-in stores in the test's throwaway home; no provider is
// reached, and a request nobody expected fails the test.
import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { get } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deleteAnthropicTokens, saveAnthropicSetupToken } from "../src/auth/anthropic.js";
import { cancelAnthropicCliOAuth, completeAnthropicCliOAuth, startAnthropicCliOAuth } from "../src/auth/anthropic-login.js";
import { handBackCodexCliTokens } from "../src/auth/codex-mirror.js";
import { initiateOAuthLogin, loadTokens, pasteOAuthRedirect, refreshTokens, saveTokens } from "../src/auth/index.js";
import { _resetMasterKeyCacheForTests, _setMasterKeyCacheForTests } from "../src/auth/storage.js";
import { deleteXaiTokens, saveXaiTokens } from "../src/auth/xai.js";
import { exchangeXaiCodeManually, initiateXaiLogin } from "../src/auth/xai-login.js";
import { fetchCodexOnce } from "../src/codex-client/fetch-once.js";
import { getAuthPath, getRuntimeConfig, setRuntimeConfig } from "../src/config.js";
import { handleCoreAuthRoutes } from "../src/routes/bridges/auth/core-openai.js";
import { handleAnthropicAuthRoutes } from "../src/routes/bridges/auth/anthropic.js";
import { persistTurnState } from "../src/routes/chat/run-chat-turn/canonical-run.js";
import { recordSessionContextReading } from "../src/canonical-loop/public/context-reading.js";
import { commitVoiceTurn } from "../src/server/voice-turn-guard.js";
import { acquireTurn, releaseTurn } from "../src/session/turn-lock.js";
import { handleSessionContextRoute } from "../src/routes/session-context.js";
import { sessionModelPins } from "../src/session/model-pin.js";
import type { Session } from "../src/types.js";
import { planUsageAfterTurn, planUsageOf, refreshOldPlanUsage, type PlanUsage } from "../src/providers/plan-usage.js";
import { PROVIDER_IDS, type ProviderId } from "../src/providers/provider-ids.js";
import { _resetProviderUsageForTests, latestProviderUsage, providerUsage, recordProviderUsage } from "../src/providers/usage-windows.js";
import { refreshXaiUsage, xaiUsageWindow } from "../src/providers/xai-usage.js";
import { mockJsonRequest, mockResponse } from "./helpers/http-mocks.js";

// The Claude command line is never run here: its sign-out would be a real one.
const ran: string[] = [];
vi.mock("node:child_process", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  exec: (command: string, ...rest: unknown[]) => { ran.push(command); (rest.at(-1) as (e: null, out: object) => void)(null, { stdout: "", stderr: "" }); },
}));

const NOW = Date.now();
const HOUR = 3_600_000;
const seconds = (ms: number) => String(Math.floor(ms / 1000));
const claudeSays = (used: string, reset = NOW + HOUR) => new Headers({
  "anthropic-ratelimit-unified-5h-utilization": used, "anthropic-ratelimit-unified-5h-reset": seconds(reset),
  "anthropic-ratelimit-unified-7d-utilization": "0.26", "anthropic-ratelimit-unified-7d-reset": seconds(NOW + 48 * HOUR),
});
const codexSays = new Headers({ "x-codex-primary-used-percent": "38", "x-codex-primary-window-minutes": "300", "x-codex-primary-reset-at": seconds(NOW + HOUR) });
const signInToChatGPT = () => saveTokens({ accessToken: "made-up-access", refreshToken: "made-up-refresh", expiresAt: NOW + 24 * HOUR });
const signInToGrok = () => saveXaiTokens({ accessToken: "made-up-grok", refreshToken: "made-up-grok-refresh", expiresAt: NOW + 24 * HOUR, provider: "xai" });
const GROK = { config: { currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY", start: "2026-12-28T00:00:00.000000+00:00", end: new Date(NOW + 72 * HOUR).toISOString().replace("Z", "000+00:00") }, creditUsagePercent: 1, prepaidBalance: { val: 500 } } };

const reached = vi.fn<(url: string, init: RequestInit) => Response | Promise<Response>>();

beforeEach(() => {
  for (const name of ["LAX_DATA_DIR", "ANTHROPIC_OAUTH_TOKEN", "LAX_ANTHROPIC_CLI_TRANSPORT", "LAX_LOCAL_ONLY"]) vi.stubEnv(name, undefined);
  _setMasterKeyCacheForTests(randomBytes(32));
  reached.mockImplementation((url) => { throw new Error(`nobody expected a request to ${url}`); });
  vi.stubGlobal("fetch", async (url: string | URL, init: RequestInit) => reached(String(url), init));
});

afterEach(() => {
  cancelAnthropicCliOAuth();
  deleteAnthropicTokens();
  deleteXaiTokens();
  rmSync(getAuthPath(), { force: true });
  _resetProviderUsageForTests();
  _resetMasterKeyCacheForTests();
  reached.mockReset();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

/** What a signed-in chat on each provider says once Claude, ChatGPT and Grok have reported. */
const EXPECTED: Record<ProviderId, { model: string; state: PlanUsage["state"]; note?: RegExp }> = {
  anthropic: { model: "claude-opus-5-6", state: "reported" },
  "anthropic-api": { model: "claude-opus-5-6", state: "none", note: /billed per use/ },
  codex: { model: "gpt-6.2-sol", state: "reported" },
  openai: { model: "gpt-6.2-sol", state: "none", note: /billed per use/ },
  xai: { model: "grok-4.7", state: "reported" },
  gemini: { model: "gemini-4-carbon", state: "none", note: /doesn't report/ },
  local: { model: "qwen3.8:27b", state: "none", note: /your own computer/ },
  "ollama-cloud": { model: "gpt-oss-120b", state: "none", note: /doesn't report/ },
  custom: { model: "custom-model", state: "none", note: /doesn't report/ },
};

describe("the plan usage of a chat", () => {
  it.each(PROVIDER_IDS)("on %s is numbers, or why there are none", async (provider) => {
    saveAnthropicSetupToken("made-up-setup-token-long-enough");
    signInToChatGPT();
    signInToGrok();
    vi.setSystemTime(Date.now() + 10); // the turns come after the sign-ins
    recordProviderUsage("anthropic", claudeSays("0.38"));
    recordProviderUsage("codex", codexSays);
    reached.mockReturnValue(Response.json(GROK));
    await refreshXaiUsage({ ifOld: false });
    const { model, state, note } = EXPECTED[provider];
    const usage = planUsageOf(provider, model);
    expect(usage).toMatchObject({ provider, label: expect.stringMatching(/\w/), state });
    if (state === "reported") {
      expect(usage.windows.length).toBeGreaterThan(0);
      expect(usage.at).toEqual(expect.any(Number));
      expect(usage.note).toBeUndefined();
    } else {
      expect([usage.windows, usage.at]).toEqual([[], undefined]);
      expect(usage.note).toMatch(note!);
    }
  });

  it("says what is left and when it resets, each limit by its name", () => {
    saveAnthropicSetupToken("made-up-setup-token-long-enough");
    recordProviderUsage("anthropic", claudeSays("0.38"), NOW + 5_000);
    expect(planUsageOf("anthropic", "claude-opus-5-6")).toEqual({
      provider: "anthropic", label: "Anthropic Claude", state: "reported", at: NOW + 5_000,
      windows: [
        { id: "5h", label: "5-hour limit", remainingPercent: 62, resetsAt: Math.floor((NOW + HOUR) / 1000) * 1000 },
        { id: "7d", label: "Weekly limit", remainingPercent: 74, resetsAt: Math.floor((NOW + 48 * HOUR) / 1000) * 1000 },
      ],
    });
    recordProviderUsage("anthropic", new Headers({ "anthropic-ratelimit-unified-7d_opus-utilization": "0.5" }), NOW + 6_000);
    expect(planUsageOf("anthropic", "x").windows[0].label).toBe("Weekly limit (Opus)");
  });

  it.each([["0", 100], ["0.001", 99], ["0.996", 1], ["1", 0]])("%s used is %i%% left: all and none only when they are", (used, left) => {
    saveAnthropicSetupToken("made-up-setup-token-long-enough");
    recordProviderUsage("anthropic", claudeSays(used), NOW + 5_000);
    expect(planUsageOf("anthropic", "x").windows[0].remainingPercent).toBe(left);
  });

  it("drops a limit whose reset has passed, and waits when none is left", () => {
    saveAnthropicSetupToken("made-up-setup-token-long-enough");
    expect(planUsageOf("anthropic", "x")).toMatchObject({ state: "waiting", windows: [], note: "Shows after the next reply." });
    recordProviderUsage("anthropic", claudeSays("0.9"), NOW + 5_000);
    expect(planUsageOf("anthropic", "x", NOW + 2 * HOUR).windows.map((w) => w.id)).toEqual(["7d"]);
    expect(planUsageOf("anthropic", "x", NOW + 49 * HOUR)).toMatchObject({ state: "waiting", windows: [] });
  });

  it("goes by the sign-in the turn carries", () => {
    expect(planUsageOf("anthropic", "x")).toMatchObject({ state: "none", note: "Not signed in to Claude." });
    expect(planUsageOf("codex", "x")).toMatchObject({ state: "none", note: "Not signed in to ChatGPT." });
    vi.stubEnv("XAI_API_KEY", undefined);
    expect(planUsageOf("xai", "x")).toMatchObject({ state: "none", note: "Grok isn't connected." });
    vi.stubEnv("XAI_API_KEY", "made-up-key");
    expect(planUsageOf("xai", "x")).toMatchObject({ state: "none", note: expect.stringContaining("billed per use") });
    vi.stubEnv("LAX_ANTHROPIC_CLI_TRANSPORT", "1");
    expect(planUsageOf("anthropic", "x")).toMatchObject({ state: "none", note: expect.stringContaining("command line") });
    vi.stubEnv("ANTHROPIC_OAUTH_TOKEN", "made-up");
    expect(planUsageOf("anthropic", "x").state).toBe("waiting");
  });

  it("knows an Ollama cloud model in the local list, and no provider it does not have", () => {
    expect(planUsageOf("local", "gpt-oss:120b-cloud").note).toMatch(/doesn't report/);
    expect(planUsageOf("", "")).toMatchObject({ state: "none", note: "No AI provider is set up yet." });
    for (const id of ["retired", "constructor"]) expect(planUsageOf(id, "x")).toMatchObject({ provider: id, state: "none", windows: [] });
  });
});

// The words and the bounds: src/providers/plan-pace.test.ts.
describe("the warning that the plan runs out before it resets", () => {
  const runsOut = () => {
    saveAnthropicSetupToken("made-up-setup-token-long-enough");
    signInToChatGPT();
    recordProviderUsage("anthropic", new Headers({ "anthropic-ratelimit-unified-7d-utilization": "0.9", "anthropic-ratelimit-unified-7d-reset": seconds(NOW + 48 * HOUR) }), NOW + 5_000);
    recordProviderUsage("codex", new Headers({ "x-codex-primary-used-percent": "4", "x-codex-primary-window-minutes": "10080", "x-codex-primary-reset-at": seconds(NOW + 72 * HOUR) }), NOW + 5_000);
  };
  const shown = (provider: string) => planUsageOf(provider, "x", NOW + 6_000, "UTC").warning;

  it("comes with the plan's numbers, and names another connected one with more left", () => {
    runsOut();
    expect(shown("anthropic")).toEqual({ text: expect.stringMatching(/^At this pace you'll run out .*, before .*\.$/), suggestion: expect.stringMatching(/^ChatGPT had 96% left at \d+:\d\d [AP]M\.$/), until: expect.any(Number) });
    for (const other of PROVIDER_IDS.filter((p) => p !== "anthropic")) expect(shown(other)).toBeUndefined();
  });

  it("names no Claude plan whose command line sign-in has ended", () => {
    runsOut();
    deleteAnthropicTokens();
    expect(homedir().startsWith(tmpdir())).toBe(true); // never the real one
    const file = join(homedir(), ".claude", ".credentials.json");
    const cli = (expiresAt: number) => {
      mkdirSync(join(homedir(), ".claude"), { recursive: true });
      writeFileSync(file, JSON.stringify({ claudeAiOauth: { accessToken: "made-up-cli", expiresAt } }));
      recordProviderUsage("anthropic", claudeSays("0.04"), NOW + 5_000, Date.now() + 1);
      recordProviderUsage("codex", new Headers({ "x-codex-primary-used-percent": "90", "x-codex-primary-window-minutes": "10080", "x-codex-primary-reset-at": seconds(NOW + 48 * HOUR) }), NOW + 5_000);
      return [planUsageOf("anthropic", "x", NOW + 6_000).state, shown("codex")?.suggestion];
    };
    try {
      expect(cli(Date.now() + HOUR)).toEqual(["reported", expect.stringMatching(/^Claude had /)]);
      expect(cli(Date.now() - 1)).toEqual(["none", undefined]);
    } finally { rmSync(file, { force: true }); }
  });

  it("names no plan signed out of, and no hosted one in local-only mode", () => {
    runsOut();
    const config = getRuntimeConfig();
    setRuntimeConfig({ ...config, localOnlyMode: true });
    try { expect(shown("anthropic")).not.toHaveProperty("suggestion"); } finally { setRuntimeConfig(config); }
    rmSync(getAuthPath(), { force: true });
    expect(shown("anthropic")).toBeDefined();
    expect(shown("anthropic")).not.toHaveProperty("suggestion");
  });

  it("is in the days of whoever asks for the chat's context", async () => {
    runsOut();
    sessionModelPins().set("plan-zone", { provider: "anthropic", model: "claude-opus-5-6" });
    const at = (zone: string, now: number) => {
      vi.useFakeTimers({ toFake: ["Date"], now });
      const out = mockResponse();
      return handleSessionContextRoute("GET", new URL("http://127.0.0.1/api/sessions/plan-zone/context"), mockJsonRequest({}, { "x-time-zone": zone }), out.res, { flushSession: async () => undefined, secretsStore: { get: () => undefined }, sessionStore: { load: () => null }, config: getRuntimeConfig() } as never)
        .then(() => (JSON.parse(out.body) as { planUsage: PlanUsage }).planUsage.warning!.text);
    };
    const now = NOW + 6_000;
    const days = (await Promise.all(["Pacific/Pago_Pago", "Pacific/Kiritimati"].map((zone) => at(zone, now))));
    expect(days).toEqual(["Pacific/Pago_Pago", "Pacific/Kiritimati"].map((zone) => planUsageOf("anthropic", "x", now, zone).warning!.text));
    expect(days[0]).not.toBe(days[1]);
  });
});

describe("another account", () => {
  const shown = (provider: string) => planUsageOf(provider, "x").state;
  const known = () => latestProviderUsage().map((p) => p.provider);

  it("signing in to or out of Claude forgets the last one's numbers", async () => {
    const reply = () => { recordProviderUsage("anthropic", claudeSays("0.38"), Date.now(), Date.now() + 1); expect(known()).toEqual(["anthropic"]); };
    saveAnthropicSetupToken("made-up-setup-token-long-enough");
    reply();
    saveAnthropicSetupToken("another-setup-token-long-enough");
    expect([known(), shown("anthropic")]).toEqual([[], "waiting"]);
    reply();
    reached.mockReturnValue(Response.json({ access_token: "a", refresh_token: "r", expires_in: 3600 }));
    await completeAnthropicCliOAuth(`code#${new URL(startAnthropicCliOAuth().authUrl).searchParams.get("state")}`);
    expect(known()).toEqual([]);
    reply();
    deleteAnthropicTokens();
    expect([known(), shown("anthropic")]).toEqual([[], "none"]);
  });

  it("signing the Claude command line out does too", async () => {
    recordProviderUsage("anthropic", claudeSays("0.38"));
    const out = mockResponse();
    const broadcastAll = vi.fn();
    await handleAnthropicAuthRoutes("POST", new URL("http://127.0.0.1/api/auth/anthropic/cli-logout"), mockJsonRequest({}), out.res, { broadcastAll } as never, "operator" as never);
    expect([out.status, ran.includes("claude auth logout"), known()]).toEqual([200, true, []]);
    expect(broadcastAll).toHaveBeenCalledWith({ type: "settings_changed", settings: { aiConnections: true } });
  });

  it("so does ChatGPT's, and renewing the same sign-in does not", async () => {
    const reply = () => { recordProviderUsage("codex", codexSays, Date.now(), Date.now() + 1); expect(known()).toEqual(["codex"]); };
    signInToChatGPT();
    reply();
    reached.mockImplementation(() => Response.json({ access_token: "a2", refresh_token: "r2", expires_in: 3600 }));
    await refreshTokens(loadTokens()!);
    expect(known()).toEqual(["codex"]);

    const { authUrl, promise } = initiateOAuthLogin();
    await pasteOAuthRedirect(`http://localhost:1455/auth/callback?code=c&state=${new URL(authUrl).searchParams.get("state")}`);
    await promise;
    expect(known()).toEqual([]);

    reply();
    const cli = join(homedir(), ".codex-test", "auth.json");
    mkdirSync(join(cli, ".."), { recursive: true });
    writeFileSync(cli, JSON.stringify({ tokens: { access_token: "other", refresh_token: "other-r" } }));
    expect(handBackCodexCliTokens({ loadTokens, saveTokens }, cli)).toBe(true);
    expect(known()).toEqual([]);

    reply();
    const out = mockResponse();
    const broadcastAll = vi.fn();
    await handleCoreAuthRoutes("POST", new URL("http://127.0.0.1/api/auth/logout"), mockJsonRequest({}), out.res, { broadcastAll } as never, "operator" as never);
    expect([out.status, known(), shown("codex")]).toEqual([200, [], "none"]);
    expect(broadcastAll).toHaveBeenCalledWith({ type: "settings_changed", settings: { aiConnections: true } });
  });

  it("a reply to a request the last account sent is not the new one's", async () => {
    signInToChatGPT();
    let answer!: (r: Response) => void;
    reached.mockReturnValue(new Promise<Response>((r) => { answer = r; }));
    const asked = fetchCodexOnce({ url: "https://example.test", headers: {}, body: { model: "gpt-test" } });
    await vi.waitFor(() => expect(reached).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 5));
    const out = mockResponse();
    await handleCoreAuthRoutes("POST", new URL("http://127.0.0.1/api/auth/logout"), mockJsonRequest({}), out.res, {} as never, "operator" as never);
    answer(new Response("", { headers: codexSays }));
    await asked;
    expect(known()).toEqual([]);
  });
});

describe("Grok's usage, asked of xAI", () => {
  const grok = () => planUsageOf("xai", "grok-4.7");
  const NOT_NOW = { state: "none", windows: [], note: "Grok isn't reporting usage right now." };
  beforeEach(() => {
    signInToGrok();
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 10 });
  });
  const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

  it("goes to the one address, with the subscription's token, and follows no redirect", async () => {
    reached.mockReturnValue(Response.json(GROK));
    await refreshXaiUsage({ ifOld: false });
    expect(reached).toHaveBeenCalledTimes(1);
    const [url, init] = reached.mock.calls[0];
    expect(url).toBe("https://cli-chat-proxy.grok.com/v1/billing?format=credits");
    expect(init).toMatchObject({ redirect: "error", signal: expect.any(AbortSignal), headers: { Authorization: "Bearer made-up-grok", "X-XAI-Token-Auth": "xai-grok-cli", Accept: "application/json" } });
    expect(Object.keys(init.headers as object)).toHaveLength(3);
    expect(grok()).toEqual({
      provider: "xai", label: "xAI Grok", state: "reported", at: Date.now(),
      windows: [{ id: "7d", label: "Weekly limit", remainingPercent: 99, resetsAt: NOW + 72 * HOUR }],
    });
  });

  it.each(["typed", "spoken"])("is asked when a %s turn on Grok ends, which does not wait, and not for another provider's", async (how) => {
    let answer!: (r: Response) => void;
    reached.mockImplementation(() => new Promise<Response>((r) => { answer = r; }));
    const memoryManager = { persistTurn: async () => undefined };
    const end = async (provider: string) => {
      const session = { id: `plan-${how}-${provider}`, title: "t", messages: [], createdAt: 0, updatedAt: 0 } as unknown as Session;
      const stop = new AbortController();
      acquireTurn(session.id, stop, "test");
      try {
        recordSessionContextReading({ id: "op", type: "chat_turn", model: "m", canonical: { sessionId: session.id }, contextPack: { routing: { preferredProvider: provider } } } as never, { promptTokens: 7, model: "m", transport: "api" });
        const rows = { session, sessionId: session.id };
        if (how === "typed") await persistTurnState({ ...rows, canonicalOpId: "", message: "hi", assistantText: "hello", images: [], ctx: { memoryManager, saveSession: () => undefined } as never });
        else await commitVoiceTurn({ ...rows, turnSignal: stop.signal, rows: [], turnMessages: null, userText: "hi", replyText: "hello", memoryManager: memoryManager as never, saveSession: () => undefined });
      } finally { releaseTurn(session.id); }
    };
    await end("gemini");
    expect(grok().refreshing).toBeUndefined();
    await end("xai");
    expect(grok().refreshing).toBe(true);
    await vi.waitFor(() => expect(reached).toHaveBeenCalledTimes(1));
    answer(Response.json(GROK));
    await refreshXaiUsage({ ifOld: false });
  });

  it("is asked when the numbers are opened, not when they are only read", async () => {
    let answer!: (r: Response) => void;
    reached.mockImplementation(() => new Promise<Response>((r) => { answer = r; }));
    sessionModelPins().set("plan-opened", { provider: "xai", model: "grok-4.7" });
    const ask = async (query: string) => {
      const out = mockResponse();
      await handleSessionContextRoute("GET", new URL("http://127.0.0.1/api/sessions/plan-opened/context" + query), mockJsonRequest({}), out.res, { flushSession: async () => undefined, secretsStore: { get: () => undefined }, sessionStore: { load: () => null }, config: getRuntimeConfig() } as never);
      return (JSON.parse(out.body) as { planUsage: PlanUsage }).planUsage;
    };
    expect(await ask("")).not.toHaveProperty("refreshing");
    expect(await ask("?detail=1")).not.toHaveProperty("refreshing");
    expect(await ask("?plan=1")).toMatchObject({ provider: "xai", refreshing: true });
    await vi.waitFor(() => expect(reached).toHaveBeenCalledTimes(1));
    answer(Response.json(GROK));
    await refreshXaiUsage({ ifOld: false });
  });

  it("names the period it is told, and only needs the percent", () => {
    const of = (config: unknown) => xaiUsageWindow({ config });
    expect(of({ creditUsagePercent: 40, currentPeriod: { type: "USAGE_PERIOD_TYPE_MONTHLY", end: "2027-02-01T00:00:00.123456+00:00" } }))
      .toEqual({ id: "month", label: "monthly", usedFraction: 0.4, resetsAt: Date.parse("2027-02-01T00:00:00.123Z") });
    expect(of({ creditUsagePercent: 140 })).toEqual({ id: "period", label: "usage", usedFraction: 1 });
    expect(of({ creditUsagePercent: 0, currentPeriod: { type: "toString", end: "soon" } })).toEqual({ id: "period", label: "usage", usedFraction: 0 });
    for (const body of [null, "x", [], {}, { config: null }]) expect(xaiUsageWindow(body)).toBeNull();
    for (const creditUsagePercent of [undefined, null, "1", NaN, -1, {}]) expect(of({ creditUsagePercent })).toBeNull();
  });

  it.each<[string, () => Response]>([
    ["refused (401)", () => new Response("no", { status: 401 })], ["refused (403)", () => new Response("no", { status: 403 })],
    ["a page", () => new Response("<html>")], ["no percent", () => Response.json({ config: {} })],
    ["offline or redirected", () => { throw new TypeError("fetch failed"); }],
  ])("%s is no numbers, never an error, and is not asked again for a while", async (_what, answer) => {
    reached.mockImplementation(() => Response.json(GROK));
    await refreshXaiUsage({ ifOld: false });
    reached.mockClear().mockImplementation(answer);
    await expect(refreshXaiUsage({ ifOld: false })).resolves.toBeUndefined();
    expect(grok()).toMatchObject(NOT_NOW);
    await refreshXaiUsage({ ifOld: false });
    later(4 * 60_000);
    await refreshXaiUsage({ ifOld: false });
    expect(reached).toHaveBeenCalledTimes(1);
    later(2 * 60_000);
    await refreshXaiUsage({ ifOld: false });
    expect(reached).toHaveBeenCalledTimes(2);
    later(6 * 60_000); // the second failure in a row waits twice as long
    await refreshXaiUsage({ ifOld: false });
    expect(reached).toHaveBeenCalledTimes(2);
    later(5 * 60_000);
    reached.mockImplementation(() => Response.json(GROK));
    await refreshXaiUsage({ ifOld: false });
    expect(grok().state).toBe("reported");
  });

  it("is asked after a Grok turn, and on opening only when old; one at a time, nobody waiting", async () => {
    let answer!: (r: Response) => void;
    reached.mockImplementation(() => new Promise<Response>((r) => { answer = r; }));
    for (const other of ["anthropic", "codex", "openai", "local", undefined, "constructor"]) planUsageAfterTurn(other);
    expect(grok()).toEqual({ provider: "xai", label: "xAI Grok", state: "waiting", windows: [], note: "Shows after the next reply." });
    planUsageAfterTurn("xai");
    refreshOldPlanUsage("xai", "grok-4.7");
    planUsageAfterTurn("xai");
    expect(grok()).toMatchObject({ state: "waiting", refreshing: true });
    await vi.waitFor(() => expect(reached).toHaveBeenCalledTimes(1));
    answer(Response.json(GROK));
    await refreshXaiUsage({ ifOld: false });
    expect(grok()).toMatchObject({ state: "reported" });
    expect(grok().refreshing).toBeUndefined();

    refreshOldPlanUsage("xai", "grok-4.7");
    expect(grok().refreshing).toBeUndefined();
    later(4 * 60_000);
    refreshOldPlanUsage("xai", "grok-4.7");
    expect(grok()).toMatchObject({ state: "reported", refreshing: true });
    await vi.waitFor(() => expect(reached).toHaveBeenCalledTimes(2));
    answer(Response.json(GROK));
    await refreshXaiUsage({ ifOld: false });
  });

  it("has nothing to report yet where xAI gives the running period and no percent: no failure, and not 100% left", async () => {
    const { creditUsagePercent: _left, ...config } = GROK.config;
    reached.mockImplementation(() => Response.json({ config }));
    await refreshXaiUsage({ ifOld: false });
    const yet = planUsageOf("xai", "x", Date.now(), "UTC");
    expect(yet).toMatchObject({ state: "waiting", windows: [], note: expect.stringMatching(/^No usage reported yet this week\. Resets \w+day, \w+ \d+ at \d+:\d\d [AP]M\.$/) });
    expect(latestProviderUsage()).toEqual([]); // the theme's gauge has no number to draw
    await refreshXaiUsage({ ifOld: true });
    expect(reached).toHaveBeenCalledTimes(1);
    await refreshXaiUsage({ ifOld: false }); // no back-off
    expect(reached).toHaveBeenCalledTimes(2);
    expect(planUsageOf("xai", "x", NOW + 73 * HOUR).note).toBe("Shows after the next reply.");

    later(1);
    signInToChatGPT();
    recordProviderUsage("codex", new Headers({ "x-codex-primary-used-percent": "90", "x-codex-primary-window-minutes": "10080", "x-codex-primary-reset-at": seconds(Date.now() + 48 * HOUR) }));
    expect(planUsageOf("codex", "x").warning).toBeDefined();
    expect(planUsageOf("codex", "x").warning).not.toHaveProperty("suggestion");
  });

  it("keeps the earlier number, with its own time, when a later answer of the same period leaves the percent out", async () => {
    const { creditUsagePercent: _left, ...config } = GROK.config;
    const says = (body: object) => reached.mockImplementation(() => Response.json({ config: body }));
    const ask = () => refreshXaiUsage({ ifOld: false });
    says({ ...config, creditUsagePercent: 60 });
    await ask();
    const { at } = grok();
    later(4 * 60_000);
    says(config);
    await ask();
    expect(grok()).toMatchObject({ state: "reported", at, windows: [{ remainingPercent: 40 }] });
    expect(latestProviderUsage()).toMatchObject([{ at }]);
    await refreshXaiUsage({ ifOld: true }); // it has just answered
    expect(reached).toHaveBeenCalledTimes(2);
    // Nor does a failure in between make it forget.
    reached.mockImplementation(() => new Response("", { status: 500 }));
    await ask();
    expect([grok(), latestProviderUsage(), providerUsage("xai")]).toEqual([expect.objectContaining(NOT_NOW), [], undefined]);
    later(6 * 60_000);
    says(config);
    await ask();
    expect(grok()).toMatchObject({ state: "reported", at, windows: [{ remainingPercent: 40 }] });
    // Another period: that number is not of it.
    says({ currentPeriod: { ...config.currentPeriod, end: new Date(NOW + 240 * HOUR).toISOString() } });
    await ask();
    expect(grok()).toMatchObject({ state: "waiting", note: expect.stringMatching(/^No usage reported yet this week/) });
  });

  it("no percent and no running period, or a percent that makes no sense, is still a failure", async () => {
    const over = { ...GROK.config.currentPeriod, end: "2026-12-01T00:00:00+00:00" };
    for (const config of [{}, { currentPeriod: over }, { currentPeriod: {} }, { ...GROK.config, creditUsagePercent: "1" }, { ...GROK.config, creditUsagePercent: -1 }, { ...GROK.config, creditUsagePercent: null }]) {
      _resetProviderUsageForTests();
      reached.mockImplementation(() => Response.json({ config }));
      await refreshXaiUsage({ ifOld: false });
      expect(grok()).toMatchObject(NOT_NOW);
    }
  });

  it("is asked when another plan's numbers are opened while they warn, and only then", async () => {
    reached.mockImplementation(() => Response.json(GROK));
    signInToChatGPT();
    const codex = (used: string) => recordProviderUsage("codex", new Headers({ "x-codex-primary-used-percent": used, "x-codex-primary-window-minutes": "10080", "x-codex-primary-reset-at": seconds(Date.now() + 48 * HOUR) }), Date.now(), Date.now() + 1);
    codex("20");
    refreshOldPlanUsage("codex", "x");
    expect(planUsageOf("codex", "x").refreshing).toBeUndefined();
    codex("90");
    expect(planUsageOf("codex", "x").refreshing).toBeUndefined();
    refreshOldPlanUsage("codex", "x");
    expect(planUsageOf("codex", "x").refreshing).toBe(true);
    await refreshXaiUsage({ ifOld: true });
    expect(planUsageOf("codex", "x").warning?.suggestion).toMatch(/^Grok had 99% left at \d+:\d\d [AP]M\.$/);
    refreshOldPlanUsage("codex", "x"); // recent enough
    expect(reached).toHaveBeenCalledTimes(1);
  });

  it("is never asked with an API key, or in local-only mode", async () => {
    deleteXaiTokens();
    vi.stubEnv("XAI_API_KEY", "made-up-key");
    later(1);
    await refreshXaiUsage({ ifOld: false });
    expect(reached).not.toHaveBeenCalled();
    signInToGrok();
    const config = getRuntimeConfig();
    setRuntimeConfig({ ...config, localOnlyMode: true });
    try { await refreshXaiUsage({ ifOld: false }); } finally { setRuntimeConfig(config); }
    expect(reached).not.toHaveBeenCalled();
  });

  it("signing in to Grok again, by the code or the browser, forgets the last account's numbers", async () => {
    reached.mockImplementation((url) => Response.json(url.includes("cli-chat-proxy") ? GROK : url.includes("openid-configuration")
      ? { authorization_endpoint: "https://accounts.x.ai/authorize", token_endpoint: "https://auth.x.ai/token" }
      : { access_token: "a", refresh_token: "r", expires_in: 86_400 }));
    const reply = async () => { later(10); await refreshXaiUsage({ ifOld: false }); expect(grok().state).toBe("reported"); };
    await reply();
    const byCode = await initiateXaiLogin();
    const ended = expect(byCode.promise).rejects.toThrow(); // the code finished it: nothing listens for its browser
    await exchangeXaiCodeManually("pasted-code");
    await ended;
    expect([latestProviderUsage(), grok().state]).toEqual([[], "waiting"]);
    await reply();
    const byBrowser = await initiateXaiLogin();
    const query = new URL(byBrowser.authUrl).searchParams;
    const back = new URL(query.get("redirect_uri")!);
    back.search = new URLSearchParams({ code: "c", state: query.get("state")! }).toString();
    await new Promise<void>((done, failed) => { get(back, (res) => { res.resume(); res.on("end", done); }).on("error", failed); });
    await byBrowser.promise;
    expect(latestProviderUsage()).toEqual([]);
  });

  it("does not renew a sign-in it borrows, and signing out forgets the numbers", async () => {
    reached.mockImplementation(() => Response.json(GROK));
    await refreshXaiUsage({ ifOld: false });
    expect(grok().state).toBe("reported");
    deleteXaiTokens();
    expect(latestProviderUsage()).toEqual([]);

    saveXaiTokens({ accessToken: "due", refreshToken: "r", expiresAt: Date.now() + 60_000, provider: "xai", tokenEndpoint: "https://auth.x.ai/token" });
    const { getLaxDir } = await import("../src/lax-data-dir.js");
    const owner = join(getLaxDir(), "xai-auth.json");
    vi.stubEnv("LAX_DATA_DIR", join(homedir(), "probe-dir"));
    vi.stubEnv("LAX_SELF_EDIT_PROBE", "1");
    vi.stubEnv("LAX_PROBE_PROVIDER_AUTH_PATH", owner);
    reached.mockClear();
    later(1);
    await refreshXaiUsage({ ifOld: false });
    // Not run out yet, it is used as it is: only the plan was asked about, nothing was sent to renew it.
    expect(reached.mock.calls.map(([url, init]) => [new URL(url).hostname, new Headers(init.headers).get("authorization")])).toEqual([["cli-chat-proxy.grok.com", "Bearer due"]]);
    vi.stubEnv("LAX_DATA_DIR", undefined);
  });
});
