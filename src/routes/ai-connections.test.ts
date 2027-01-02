// The phone's list of connected AIs, and its sign-ins, through the real route, the
// real sign-in flows and the real encrypted store (in a throwaway folder). Only the
// providers are stand-ins: no request leaves, and the codes and tokens are made up.
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LoopbackCallback, LoopbackCallbackOptions } from "../auth/loopback-callback.js";

const held = vi.hoisted(() => ({ logged: [] as unknown[][], port: 0, runtimes: [] as unknown[], opened: [] as unknown[], ran: [] as string[], hasClaudeCode: true, claudeLogout: () => {}, discovery: async () => {}, retired: vi.fn() }));
vi.mock("../anthropic-client/warm-pool/pool.js", async (importOriginal) => ({ ...(await importOriginal<object>()), retireWarmPool: held.retired }));
const listeners: LoopbackCallback<unknown>[] = [];

vi.mock("../logger.js", async (importOriginal) => {
  const write = (...args: unknown[]) => { held.logged.push(args); };
  return { ...(await importOriginal<object>()), createLogger: () => ({ debug: write, info: write, warn: write, error: write }) };
});
vi.mock("../chat-ws/broadcast.js", () => ({ broadcastAll: vi.fn() }));
vi.mock("../auth/loopback-callback.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../auth/loopback-callback.js")>();
  return {
    ...actual,
    // The real listener, on a free port instead of 1455/56121.
    startLoopbackCallback: (opts: LoopbackCallbackOptions<unknown>) => {
      const listener = actual.startLoopbackCallback({ ...opts, port: held.port });
      listeners.push(listener);
      return listener;
    },
  };
});
vi.mock("../anthropic-client/cli-path.js", async (importOriginal) => ({ ...(await importOriginal<object>()), cliVersionOutput: async () => null }));
vi.mock("../auth/xai.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  fetchOidcDiscovery: async () => (await held.discovery(), { authorizationEndpoint: "https://accounts.x.ai/oauth2/auth", tokenEndpoint: "https://auth.x.ai/oauth2/token" }),
}));
vi.mock("../local-runtimes/index.js", async (importOriginal) => ({ ...(await importOriginal<object>()), getLocalRuntimes: () => held.runtimes }));
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  execFile: (...args: unknown[]) => { held.opened.push(args); return { on: () => undefined }; },
  // No command line is run here: its sign-out would be a real one.
  exec: (command: string, ...rest: unknown[]) => {
    held.ran.push(command);
    const answer = rest.at(-1) as (e: Error | null, out?: object) => void;
    try { if (command === "claude auth logout") held.claudeLogout(); } catch (e) { answer(e as Error); return; }
    answer(null, { stdout: "", stderr: "" });
  },
}));
vi.mock("../tools/shell-path.js", async (importOriginal) => ({ ...(await importOriginal<object>()), programOnPath: () => held.hasClaudeCode }));

import { _resetAbandonedRefreshTokens, tickAnthropic, tickCodex, tickXai } from "../auth/refresh.js";
import { loadTokens, pasteOAuthRedirect, saveTokens } from "../auth/index.js";
import { getAnthropicApiKey, getAnthropicDirectToken, getClaudeCredentialsPath, loadAnthropicTokens, saveAnthropicTokens } from "../auth/anthropic.js";
import { completeAnthropicCliOAuth } from "../auth/anthropic-login.js";
import { exchangeXaiCodeManually } from "../auth/xai-login.js";
import { loadXaiTokens, saveXaiTokens } from "../auth/xai.js";
import { MAX_SIGN_IN_TRIES, SIGN_IN_TTL_MS } from "../auth/pending-sign-ins.js";
import { _resetMasterKeyCacheForTests, PROBE_CREDENTIAL_PATH_ENV, _setMasterKeyCacheForTests, writeProviderCredentials } from "../auth/storage.js";
import { aiDisconnectPath, aiSignInCancelPath, aiSignInFinishPath, aiSignInPath, parseAiConnections, parseAiSignInStart, type AiConnection, type AiConnectStep } from "../broker-transport/vendor/index.js";
import { PHONE_TUNNEL_HEADER } from "../broker-transport/phone-tunnel-marker.js";
import { listInbox } from "../inbox/index.js";
import { PROVIDER_IDS, type ProviderId } from "../providers/provider-ids.js";
import { aiConnection, watchAiConnections } from "../providers/ai-connections.js";
import { SecretsStore } from "../secrets.js";
import { resolveNpmGlobalBin } from "../anthropic-client/cli-path.js";
import { handleAiConnectionRoutes } from "./ai-connections.js";
import { handleAnthropicAuthRoutes } from "./bridges/auth/anthropic.js";
import { handleCoreAuthRoutes } from "./bridges/auth/core-openai.js";
import { handleXaiAuthRoutes } from "./bridges/auth/xai.js";
import { startChatGptSignIn, startClaudeSignIn, startXaiSignIn, type SignInCtx } from "./bridges/auth/sign-in-flows.js";

type Handler = typeof handleAiConnectionRoutes;

/** What each provider is to the phone. A new one fails the first test until it is here. */
const EXPECTED: Record<ProviderId, { method: AiConnection["method"]; connect: AiConnectStep[] }> = {
  anthropic: { method: "subscription", connect: ["paste_code"] },
  codex: { method: "subscription", connect: ["paste_address"] },
  xai: { method: "subscription", connect: ["paste_address", "paste_code"] },
  "anthropic-api": { method: "key", connect: [] },
  openai: { method: "key", connect: [] },
  gemini: { method: "key", connect: [] },
  "ollama-cloud": { method: "key", connect: [] },
  custom: { method: "key", connect: [] },
  local: { method: "local", connect: [] },
};
const SUBSCRIPTIONS = ["anthropic", "codex", "xai"] as const;
type Subscription = (typeof SUBSCRIPTIONS)[number];
const LABEL: Record<Subscription, string> = { anthropic: "Claude", codex: "ChatGPT", xai: "Grok" };
const stored = { anthropic: loadAnthropicTokens, codex: loadTokens, xai: loadXaiTokens };
const tick = { anthropic: tickAnthropic, codex: tickCodex, xai: tickXai };

const CODE = "made-up+code/of=this&sign-in";
const GRANT = { access_token: "made-up-access", refresh_token: "made-up-refresh", expires_in: 21_600 };

let dir: string;
let keys: Record<string, string>;
let config: { openaiApiKey?: string };
/** What the providers' token endpoints answer; each request's body is kept. */
let provider: (body: string) => Response | Promise<Response>;
let sent: string[];
const broadcastAll = vi.fn();
const allow = vi.fn();

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lax-ai-connections-"));
  vi.stubEnv("LAX_DATA_DIR", dir);
  _setMasterKeyCacheForTests(randomBytes(32));
  _resetAbandonedRefreshTokens();
  keys = {};
  config = {};
  sent = [];
  provider = () => Response.json(GRANT);
  held.logged.length = 0;
  held.opened.length = 0;
  held.runtimes = [];
  held.port = 0;
  held.ran.length = 0;
  held.retired.mockClear();
  held.hasClaudeCode = true;
  held.claudeLogout = () => undefined;
  held.discovery = async () => undefined;
  vi.stubGlobal("fetch", async (input: string | URL, init: RequestInit) => {
    const body = typeof init.body === "string" ? init.body : String(init.body);
    sent.push(`${String(input)} ${body}`);
    return provider(body);
  });
});

afterEach(async () => {
  for (const listener of listeners.splice(0)) listener.close();
  await new Promise((done) => setImmediate(done));
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  _resetMasterKeyCacheForTests();
  broadcastAll.mockReset();
  allow.mockReset();
  rmSync(dir, { recursive: true, force: true });
});

async function ask(method: string, path: string, body?: unknown, { role = "operator", isPhone = true } = {}) {
  const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), { headers: isPhone ? { [PHONE_TUNNEL_HEADER]: "1" } : {} });
  const res = { statusCode: 0, text: "", writeHead(s: number) { res.statusCode = s; return res; }, setHeader() { return res; }, end(b?: string) { res.text = b ?? ""; return res; } };
  const ctx = { config, secretsStore: { get: (name: string) => keys[name] }, security: { egress: { allow, snapshot: () => ({}) } }, broadcastAll };
  const handled = await handleAiConnectionRoutes(
    method, new URL(`http://127.0.0.1${path}`), req as unknown as Parameters<Handler>[2], res as unknown as Parameters<Handler>[3],
    ctx as unknown as Parameters<Handler>[4], role as Parameters<Handler>[5],
  );
  await new Promise((done) => setImmediate(done)); // what a finished ChatGPT sign-in does next
  return { handled, status: res.statusCode, text: res.text, json: res.text ? JSON.parse(res.text) as Record<string, unknown> : null };
}

async function rows(): Promise<Record<string, AiConnection>> {
  const list = parseAiConnections((await ask("GET", "/api/ai-connections")).json);
  return Object.fromEntries((list ?? []).map((row) => [row.id, row]));
}

async function begin(id: Subscription) {
  const answer = await ask("POST", aiSignInPath(id));
  const start = parseAiSignInStart(answer.json);
  if (!start) throw new Error(`${id} did not start: ${answer.text}`);
  return start;
}

/** What Settings on the computer shows of it. */
const ON_DESKTOP = {
  anthropic: [handleAnthropicAuthRoutes, "/api/auth/anthropic/status"], codex: [handleCoreAuthRoutes, "/api/auth/status"], xai: [handleXaiAuthRoutes, "/api/auth/xai/status"],
} as const;
async function onDesktop(id: Subscription): Promise<unknown> {
  const [handler, path] = ON_DESKTOP[id];
  let text = "";
  const res = { writeHead: () => res, setHeader: () => res, end: (body?: string) => { text = body ?? ""; return res; } };
  const ctx = { config: {}, rbac: { listTokens: () => [] }, secretsStore: { has: () => false } };
  await handler("GET", new URL(`http://127.0.0.1${path}`), { headers: {} } as Parameters<Handler>[2], res as unknown as Parameters<Handler>[3], ctx as unknown as Parameters<Handler>[4], "operator");
  return JSON.parse(text);
}

/** What the user copies at the end of this sign-in. */
function copied(id: Subscription, authUrl: string, code = CODE): string {
  const query = new URL(authUrl).searchParams;
  const state = query.get("state")!;
  return id === "anthropic" ? `${code}#${state}` : `${query.get("redirect_uri")}?${new URLSearchParams({ code, state })}`;
}

const finish = (id: string, signInId: string, pasted: string, opts?: Parameters<typeof ask>[3]) => ask("POST", aiSignInFinishPath(id), { signInId, pasted }, opts);
const cancel = (id: string, signInId: string) => ask("POST", aiSignInCancelPath(id), { signInId });

/** The same sign-ins begun and finished in the computer's own Settings. */
const onComputer: Record<Subscription, { begin(): Promise<{ authUrl: string }>; finish(pasted: string): Promise<void> }> = {
  anthropic: { begin: () => startClaudeSignIn(), finish: (pasted) => completeAnthropicCliOAuth(pasted) },
  codex: { begin: () => startChatGptSignIn(signInCtx), finish: (pasted) => pasteOAuthRedirect(pasted) },
  xai: { begin: () => startXaiSignIn(signInCtx), finish: (pasted) => exchangeXaiCodeManually(pasted) },
};
const signInCtx = { security: { egress: { allow, snapshot: () => ({}) } }, broadcastAll } as unknown as SignInCtx;

/** A sign-in already stored for `id`, as another way of connecting it leaves it. */
function store(id: Subscription, accessToken: string): void {
  const tokens = { accessToken, refreshToken: `${accessToken}-refresh`, expiresAt: Date.now() + 1e7 };
  if (id === "codex") saveTokens(tokens);
  else if (id === "anthropic") saveAnthropicTokens({ ...tokens, method: "oauth", provider: "anthropic" });
  else saveXaiTokens({ ...tokens, tokenEndpoint: "https://auth.x.ai/oauth2/token", authorizationEndpoint: "https://accounts.x.ai/oauth2/auth", provider: "xai" });
}

/** Hold the provider's answer: resolves it with a grant. */
function holdProvider(): () => void {
  let answer = (_: Response): void => undefined;
  provider = () => new Promise((resolve) => { answer = resolve; });
  return () => answer(Response.json(GRANT));
}

async function isListening(listener: LoopbackCallback<unknown>): Promise<boolean> {
  const { port } = new URL(await listener.redirectUri);
  const probe = createServer();
  return new Promise((done) => {
    probe.once("error", () => done(true));
    probe.listen(Number(port), "127.0.0.1", () => probe.close(() => done(false)));
  });
}

const notices = () => listInbox().items.filter((item) => item.title.includes("from your phone"));
const everythingLogged = () => held.logged.map((args) => args.map((a) => (a instanceof Error ? `${a.message} ${a.stack}` : typeof a === "string" ? a : JSON.stringify(a))).join(" ")).join("\n");

describe("the list", () => {
  it("has every provider once, and offers a sign-in only for a subscription", async () => {
    const list = await rows();
    expect(Object.keys(list).sort()).toEqual([...PROVIDER_IDS].sort());
    for (const id of PROVIDER_IDS) expect(list[id], id).toMatchObject({ ...EXPECTED[id], state: "not_connected" });
    for (const id of SUBSCRIPTIONS) expect(list[id]!.label).toBe(LABEL[id]);
  });

  it("says what is connected, and never with what", async () => {
    keys = { ANTHROPIC_API_KEY: "made-up-key-1", GEMINI_API_KEY: "made-up-key-2", OLLAMA_CLOUD_API_KEY: "made-up-key-3", CUSTOM_API_KEY: "made-up-key-4" };
    config = { openaiApiKey: "made-up-key-5" };
    held.runtimes = [{ id: "ollama" }];
    saveTokens({ accessToken: "made-up-access", refreshToken: "made-up-refresh", expiresAt: Date.now() + 1e7 });
    const { text } = await ask("GET", "/api/ai-connections");
    expect(text).not.toMatch(/made-up/);
    const list = await rows();
    for (const id of PROVIDER_IDS) expect(list[id], id).toMatchObject({ state: id === "anthropic" || id === "xai" ? "not_connected" : "connected" });
    expect(list.codex!.connect).toEqual([]);
  });

  it("counts Grok with an API key as connected, and starts no sign-in over it", async () => {
    keys = { XAI_API_KEY: "made-up-key" };
    expect((await rows()).xai).toMatchObject({ state: "connected", method: "key", connect: [] });
    expect(await ask("POST", aiSignInPath("xai"))).toMatchObject({ status: 409, json: { code: "already_connected" } });
  });
});

describe.each(SUBSCRIPTIONS)("signing in to %s from the phone", (id) => {
  it("connects it, tells open pages and the computer, and answers with no token", async () => {
    const start = await begin(id);
    expect(start.authUrl).toMatch(/^https:\/\//);
    expect(start.finish).toEqual(EXPECTED[id].connect);
    const done = await finish(id, start.signInId, copied(id, start.authUrl));
    expect(done).toMatchObject({ status: 200, json: { ok: true } });
    expect(done.text).toBe('{"ok":true}');
    expect(stored[id]()).toMatchObject({ accessToken: "made-up-access" });
    expect((await rows())[id]).toMatchObject({ state: "connected", method: "subscription", connect: [] });
    expect(broadcastAll).toHaveBeenCalledWith({ type: "settings_changed", settings: { aiConnections: true } });
    expect(notices().map((n) => n.title)).toEqual([`${LABEL[id]} was connected from your phone`]);
    if (id === "codex") expect(allow).toHaveBeenCalledWith("chatgpt.com");
  });

  it("says nothing of a phone when it was none", async () => {
    const start = await begin(id);
    await finish(id, start.signInId, copied(id, start.authUrl), { isPhone: false });
    expect(notices()).toEqual([]);
  });

  it("is refused while it is connected, before and after it began", async () => {
    const start = await begin(id);
    const other = await begin(id);
    await finish(id, other.signInId, copied(id, other.authUrl));
    sent.length = 0;
    expect(await ask("POST", aiSignInPath(id))).toMatchObject({ status: 409, json: { code: "already_connected" } });
    expect(await finish(id, start.signInId, copied(id, start.authUrl))).toMatchObject({ status: 409, json: { code: "already_connected" } });
    expect(sent).toEqual([]);
  });

  it("keeps waiting after a wrong paste, and ends after too many", async () => {
    const earlier = await begin(id);
    const start = await begin(id);
    const wrong = copied(id, earlier.authUrl);
    for (let i = 1; i < MAX_SIGN_IN_TRIES; i++) {
      expect(await finish(id, start.signInId, i === 1 ? "" : wrong), `try ${i}`).toMatchObject({ status: 400, json: { code: "wrong_paste" } });
    }
    expect(await finish(id, start.signInId, wrong)).toMatchObject({ status: 410, json: { code: "expired" } });
    expect(await finish(id, start.signInId, copied(id, start.authUrl))).toMatchObject({ status: 410, json: { code: "expired" } });
    expect(sent).toEqual([]);
    expect(stored[id]()).toBeNull();
  });

  it("takes the right paste after a wrong one", async () => {
    const start = await begin(id);
    await finish(id, start.signInId, " ");
    expect((await finish(id, start.signInId, copied(id, start.authUrl))).status).toBe(200);
  });

  it("ends when the provider refuses it, and shows and logs nothing of what was pasted", async () => {
    const start = await begin(id);
    const pasted = copied(id, start.authUrl);
    provider = (body) => new Response(`refused: ${body} ${CODE} ${encodeURIComponent(CODE)}`, { status: 400 });
    const refused = await finish(id, start.signInId, pasted);
    expect(refused).toMatchObject({ status: 502, json: { code: "not_accepted" } });
    expect(sent).toHaveLength(1);
    for (const secret of [CODE, encodeURIComponent(CODE), pasted]) {
      expect(refused.text).not.toContain(secret);
      expect(everythingLogged()).not.toContain(secret);
    }
    expect(await finish(id, start.signInId, pasted)).toMatchObject({ status: 410, json: { code: "expired" } });
    expect(sent).toHaveLength(1);
  });

  it("logs no code and no token when it works", async () => {
    const start = await begin(id);
    await finish(id, start.signInId, copied(id, start.authUrl));
    expect(everythingLogged()).not.toMatch(/made-up/);
  });

  it("answers only to its own id, while it lasts", async () => {
    const replaced = await begin(id);
    const start = await begin(id);
    const pasted = copied(id, start.authUrl);
    for (const other of ["", "x", replaced.signInId]) expect((await finish(id, other, pasted)).status, other).toBe(other ? 410 : 400);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + SIGN_IN_TTL_MS + 1 });
    expect(await finish(id, start.signInId, pasted)).toMatchObject({ status: 410, json: { code: "expired" } });
    expect(sent).toEqual([]);
  });

  it("sends a code once however often it is pasted", async () => {
    const start = await begin(id);
    let answer = (_: Response): void => undefined;
    provider = () => new Promise((resolve) => { answer = resolve; });
    const first = finish(id, start.signInId, copied(id, start.authUrl));
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect((await finish(id, start.signInId, copied(id, start.authUrl))).status).toBe(409);
    answer(Response.json(GRANT));
    expect((await first).status).toBe(200);
    expect(sent).toHaveLength(1);
  });

  function signInFromBefore(expiresAt = Date.now() - 1): void {
    const old = { accessToken: "old", refreshToken: "old-refresh", expiresAt };
    if (id === "codex") saveTokens(old);
    else if (id === "anthropic") saveAnthropicTokens({ ...old, method: "oauth", provider: "anthropic" });
    else saveXaiTokens({ ...old, tokenEndpoint: "https://auth.x.ai/oauth2/token", authorizationEndpoint: "https://accounts.x.ai/oauth2/auth", provider: "xai" });
  }
  const unclear = () => Response.json({ error: "invalid_client" }, { status: 401 });

  it("needs a new sign-in, which is then taken, once it ran out and renewing it was answered unclearly", async () => {
    signInFromBefore();
    provider = unclear;
    await tick[id]();
    expect((await rows())[id]).toMatchObject({ state: "sign_in_again", connect: EXPECTED[id].connect });
    expect(await onDesktop(id)).toMatchObject({ authenticated: false, signInAgain: true });
    expect(stored[id]()).toMatchObject({ accessToken: "old", refreshToken: "old-refresh" });
    provider = () => Response.json(GRANT);
    const start = await begin(id);
    expect((await finish(id, start.signInId, copied(id, start.authUrl))).status).toBe(200);
    expect((await rows())[id]).toMatchObject({ state: "connected" });
    expect(await onDesktop(id)).toMatchObject({ authenticated: true, signInAgain: false });
  });

  it("is connected again by itself when a later renewal works", async () => {
    signInFromBefore();
    const clock = vi.spyOn(performance, "now").mockReturnValue(0);
    provider = unclear;
    await tick[id]();
    expect((await rows())[id]).toMatchObject({ state: "sign_in_again" });
    provider = () => Response.json(GRANT);
    clock.mockReturnValue(60_000);
    await tick[id]();
    clock.mockRestore();
    expect((await rows())[id]).toMatchObject({ state: "connected" });
    expect(await onDesktop(id)).toMatchObject({ authenticated: true, signInAgain: false });
  });

  it.each<[string, number, () => Response]>([
    ["no network reached it", -1, () => { throw new TypeError("fetch failed"); }],
    ["the sign-in server was down", -1, () => new Response("", { status: 503 })],
    ["the answer was unclear, but the access token still works", 60_000, unclear],
  ])("needs no new sign-in when %s", async (_why, lasts, answer) => {
    signInFromBefore(Date.now() + lasts);
    provider = answer;
    await tick[id]();
    expect(sent).toHaveLength(1);
    expect((await rows())[id]).toMatchObject({ state: "connected" });
    expect(await onDesktop(id)).toMatchObject({ signInAgain: false });
    expect(await ask("POST", aiSignInPath(id))).toMatchObject({ status: 409, json: { code: "already_connected" } });
  });

  it("is offered again once its sign-in is lost, and closes the notice", async () => {
    signInFromBefore();
    expect((await rows())[id]).toMatchObject({ state: "connected" });
    provider = () => Response.json({ error: "invalid_grant" }, { status: 400 });
    await tick[id]();
    expect((await rows())[id]).toMatchObject({ state: "sign_in_again", method: "subscription", connect: EXPECTED[id].connect });
    provider = () => Response.json(GRANT);
    const start = await begin(id);
    expect((await finish(id, start.signInId, copied(id, start.authUrl))).status).toBe(200);
    expect((await rows())[id]).toMatchObject({ state: "connected" });
    expect(listInbox().items.filter((item) => item.title.includes("signed out") && !item.resolvedAt)).toEqual([]);
  });

  it("starts no other while one is being checked, which then connects it whole", async () => {
    const start = await begin(id);
    const answer = holdProvider();
    const first = finish(id, start.signInId, copied(id, start.authUrl));
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect((await ask("POST", aiSignInPath(id))).status).toBe(409);
    await cancel(id, start.signInId);
    answer();
    expect((await first).status).toBe(200);
    expect(stored[id]()).toMatchObject({ accessToken: "made-up-access" });
    expect(broadcastAll).toHaveBeenCalledWith({ type: "settings_changed", settings: { aiConnections: true } });
    if (id === "codex") expect(allow).toHaveBeenCalledWith("chatgpt.com");
  });

  it("does not replace what was connected while the provider answered", async () => {
    const start = await begin(id);
    const answer = holdProvider();
    const late = finish(id, start.signInId, copied(id, start.authUrl));
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    store(id, "the-computers");
    answer();
    expect(await late).toMatchObject({ status: 409, json: { code: "already_connected" } });
    expect(stored[id]()).toMatchObject({ accessToken: "the-computers" });
    expect(notices()).toEqual([]);
  });

  it("is over once the computer starts its own, which nothing from the phone ends", async () => {
    const start = await begin(id);
    const own = await onComputer[id].begin();
    for (let i = 0; i <= MAX_SIGN_IN_TRIES; i++) {
      expect(await finish(id, start.signInId, copied(id, start.authUrl)), `try ${i}`).toMatchObject({ status: 410, json: { code: "expired" } });
    }
    await cancel(id, start.signInId);
    expect(sent).toEqual([]);
    await onComputer[id].finish(copied(id, own.authUrl));
    expect(stored[id]()).toMatchObject({ accessToken: "made-up-access" });
  });

  it("stores nothing when the computer starts its own while the provider answers", async () => {
    const start = await begin(id);
    const answer = holdProvider();
    const late = finish(id, start.signInId, copied(id, start.authUrl));
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    const own = await onComputer[id].begin();
    answer();
    expect(await late).toMatchObject({ status: 410, json: { code: "expired" } });
    expect(stored[id]()).toBeNull();
    provider = () => Response.json(GRANT);
    await onComputer[id].finish(copied(id, own.authUrl));
    expect(stored[id]()).toMatchObject({ accessToken: "made-up-access" });
  });

  it("does not start while the computer finishes its own, which then connects", async () => {
    const own = await onComputer[id].begin();
    const answer = holdProvider();
    const done = onComputer[id].finish(copied(id, own.authUrl));
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(await ask("POST", aiSignInPath(id))).toMatchObject({ status: 409, json: { error: expect.stringContaining("still finishing another try") } });
    answer();
    await done;
    expect(stored[id]()).toMatchObject({ accessToken: "made-up-access" });
  });

  it("tells the computer's own, when it took its place, that it did", async () => {
    const own = await onComputer[id].begin();
    await begin(id);
    await expect(onComputer[id].finish(copied(id, own.authUrl))).rejects.toThrow("another one was started after it");
    const start = await begin(id);
    await expect(onComputer[id].finish(copied(id, start.authUrl).replace(/state=.*|#.*/, (s) => (s[0] === "#" ? "#other" : "state=other")))).rejects.not.toThrow("another one");
    expect(sent).toEqual([]);
  });

  it("is over when it is cancelled, by its own id only, and lets its port go", async () => {
    const start = await begin(id);
    const listener = listeners.at(-1);
    await cancel(id, "x");
    if (listener) expect(await isListening(listener)).toBe(true);
    expect(await cancel(id, start.signInId)).toMatchObject({ status: 200, json: { ok: true } });
    if (listener) expect(await isListening(listener)).toBe(false);
    expect(await finish(id, start.signInId, copied(id, start.authUrl))).toMatchObject({ status: 410, json: { code: "expired" } });
    expect((await cancel(id, start.signInId)).status).toBe(200);
    expect((await ask("POST", aiSignInCancelPath(id), {})).status).toBe(400);
    expect(sent).toEqual([]);
  });

  it("lets its port go when it is done", async () => {
    const start = await begin(id);
    const listener = listeners.at(-1);
    await finish(id, start.signInId, copied(id, start.authUrl));
    if (listener) expect(await isListening(listener)).toBe(false);
  });

  it("is not for the agent", async () => {
    for (const [method, path] of [["GET", "/api/ai-connections"], ["POST", aiSignInPath(id)], ["POST", aiSignInFinishPath(id)], ["POST", aiSignInCancelPath(id)], ["POST", aiDisconnectPath(id)]] as const) {
      expect((await ask(method, path, undefined, { role: "agent" })).status, path).toBe(403);
    }
  });
});

it("every subscription is in the list these tests run over", () => {
  expect([...SUBSCRIPTIONS].sort()).toEqual(PROVIDER_IDS.filter((id) => EXPECTED[id].method === "subscription").sort());
});

const disconnect = (id: string, opts?: Parameters<typeof ask>[3]) => ask("POST", aiDisconnectPath(id), undefined, opts);
const goneNotices = () => listInbox().items.filter((item) => item.title.includes("disconnected from your phone"));
const lostNotices = () => listInbox().items.filter((item) => item.title.includes("signed out") && !item.resolvedAt);

describe.each(SUBSCRIPTIONS)("disconnecting %s", (id) => {
  const LOGOUT = { anthropic: "/api/auth/anthropic/logout", codex: "/api/auth/logout", xai: "/api/auth/xai/logout" } as const;
  const onDesktopButton = async (): Promise<number> => (await desktopAnswer()).status;
  const desktopAnswer = async (): Promise<{ status: number; text: string }> => {
    let status = 0, text = "";
    const res = { writeHead: (s: number) => { status = s; return res; }, setHeader: () => res, end: (body?: string) => { text = body ?? ""; return res; } };
    await ON_DESKTOP[id][0]("POST", new URL(`http://127.0.0.1${LOGOUT[id]}`), { headers: {} } as Parameters<Handler>[2], res as unknown as Parameters<Handler>[3], { broadcastAll } as unknown as Parameters<Handler>[4], "operator");
    return { status, text };
  };

  it("tells its button on the computer, in whole, what still holds a sign-in", async () => {
    const { StillConnectedError } = await import("../auth/sign-out.js");
    const sentence = `${"Something else still holds it. ".repeat(10)}Sign out there.`;
    store(id, "old");
    broadcastAll.mockImplementationOnce(() => { throw new StillConnectedError(sentence); });
    expect(await desktopAnswer()).toEqual({ status: 409, text: JSON.stringify({ error: sentence }) });
  });

  const ranOut = () => { store(id, "old"); vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 1e7 }); };

  it("signs this computer out of it, says so, and another account can be connected", async () => {
    store(id, "old");
    expect((await rows())[id]).toMatchObject({ state: "connected", disconnect: true });
    expect(await disconnect(id)).toMatchObject({ status: 200, text: '{"ok":true}' });
    expect(stored[id]()).toBeNull();
    expect((await rows())[id]).toMatchObject({ state: "not_connected", connect: EXPECTED[id].connect, disconnect: false });
    expect(await onDesktop(id)).toMatchObject({ authenticated: false, signInAgain: false });
    expect(broadcastAll).toHaveBeenCalledWith({ type: "settings_changed", settings: { aiConnections: true } });
    expect(goneNotices().map(({ title, body }) => [title, body?.includes("Chats, agents and scheduled jobs that use it don't run") && body.includes("already running on it")])).toEqual([[`${LABEL[id]} was disconnected from your phone`, true]]);
    expect(sent).toEqual([]);
    const start = await begin(id);
    expect((await finish(id, start.signInId, copied(id, start.authUrl))).status).toBe(200);
    expect((await rows())[id]).toMatchObject({ state: "connected", disconnect: true });
  });

  it("is fine when it is disconnected already, and says nothing of it", async () => {
    expect((await rows())[id]).toMatchObject({ disconnect: false });
    for (let i = 0; i < 2; i++) expect(await disconnect(id)).toMatchObject({ status: 200, json: { ok: true } });
    expect(goneNotices()).toEqual([]);
  });

  it("does the same as its button on the computer, which tells of no phone", async () => {
    store(id, "old");
    expect(await onDesktopButton()).toBe(200);
    expect(stored[id]()).toBeNull();
    expect((await rows())[id]).toMatchObject({ state: "not_connected" });
    expect(broadcastAll).toHaveBeenCalledWith({ type: "settings_changed", settings: { aiConnections: true } });
    expect(goneNotices()).toEqual([]);
  });

  it("gives up one that is signed out, and closes its notice", async () => {
    ranOut();
    provider = () => Response.json({ error: "invalid_grant" }, { status: 400 });
    await tick[id]();
    expect(lostNotices()).toHaveLength(1);
    expect((await rows())[id]).toMatchObject({ state: "sign_in_again", disconnect: true });
    expect((await disconnect(id)).status).toBe(200);
    expect((await rows())[id]).toMatchObject({ state: "not_connected", disconnect: false });
    expect(lostNotices()).toEqual([]);
  });

  it.each(["the phone", "the computer"])("ends a sign-in that waits, begun on %s", async (where) => {
    const start = where === "the phone" ? await begin(id) : await onComputer[id].begin();
    const listener = listeners.at(-1);
    await listener?.redirectUri;
    expect((await disconnect(id)).status).toBe(200);
    if (listener) expect(await isListening(listener)).toBe(false);
    if ("signInId" in start) expect((await finish(id, String(start.signInId), copied(id, start.authUrl))).status).toBe(410);
    else await expect(onComputer[id].finish(copied(id, start.authUrl))).rejects.toThrow();
    expect(sent).toEqual([]);
  });

  it.each(["the phone", "the computer"])("drops what the provider still answers a sign-in, from %s", async (button) => {
    const start = await begin(id);
    const answer = holdProvider();
    const late = finish(id, start.signInId, copied(id, start.authUrl));
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    if (button === "the phone") await disconnect(id); else await onDesktopButton();
    answer();
    expect((await late).status).toBe(410);
    expect(stored[id]()).toBeNull();
    expect(notices().filter((n) => n.title.includes("was connected"))).toEqual([]);
  });

  it.each<[string, () => Response]>([
    ["with a new token", () => Response.json(GRANT)],
    ["with a no", () => Response.json({ error: "invalid_grant" }, { status: 400 })],
  ])("drops what the provider still answers a renewal, %s, and calls nothing lost", async (_what, reply) => {
    ranOut();
    let answer = (): void => undefined;
    provider = () => new Promise((resolve) => { answer = () => resolve(reply()); });
    const renewing = tick[id]();
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect((await disconnect(id)).status).toBe(200);
    answer();
    await renewing;
    expect(stored[id]()).toBeNull();
    expect((await rows())[id]).toMatchObject({ state: "not_connected" });
    expect(lostNotices()).toEqual([]);
  });

  it("is refused where the sign-in is another app's, which keeps it", async () => {
    store(id, "old");
    const mine = stored[id]()!;
    const theirs = join(dir, "theirs", { anthropic: "anthropic-auth.json", codex: "auth.json", xai: "xai-auth.json" }[id]);
    mkdirSync(dirname(theirs));
    writeProviderCredentials(theirs, id === "codex" ? "core" : id, { ...mine, accessToken: "theirs" });
    vi.stubEnv("LAX_SELF_EDIT_PROBE", "1");
    vi.stubEnv(PROBE_CREDENTIAL_PATH_ENV, theirs);
    expect(aiConnection(id, { config: {}, secretsStore: { get: () => undefined } } as never)).toMatchObject({ state: "connected", disconnect: false });
    expect(await disconnect(id)).toMatchObject({ status: 409, json: { error: expect.stringContaining("Disconnect it there") } });
    expect(stored[id]()).toMatchObject({ accessToken: "theirs" });
    vi.stubEnv("LAX_SELF_EDIT_PROBE", undefined);
    expect(stored[id]()).toMatchObject({ accessToken: "old" });
  });
});

describe("disconnecting where something else still answers", () => {
  it("Grok with an API key stays connected with it, and the computer is told so", async () => {
    store("xai", "old");
    keys = { XAI_API_KEY: "made-up-key" };
    expect((await disconnect("xai")).status).toBe(200);
    expect(stored.xai()).toBeNull();
    expect((await rows()).xai).toMatchObject({ state: "connected", method: "key", disconnect: false });
    expect(goneNotices()[0]!.body).toContain("still connected with the API key");
  });

  const cliFile = (cli: ".codex" | ".grok") => {
    expect(homedir()).toContain(tmpdir()); // never the real one
    const path = join(homedir(), cli, "auth.json");
    mkdirSync(dirname(path), { recursive: true });
    return path;
  };
  afterEach(() => { for (const cli of [".codex", ".grok"] as const) rmSync(cliFile(cli), { force: true }); });

  it("the Codex command line's copy of ChatGPT's sign-in goes with it", async () => {
    store("codex", "old");
    writeFileSync(cliFile(".codex"), JSON.stringify({ tokens: { access_token: "old", refresh_token: loadTokens()!.refreshToken } }));
    expect((await disconnect("codex")).status).toBe(200);
    expect(existsSync(cliFile(".codex"))).toBe(false);
  });

  it.each([["codex", ".codex"], ["xai", ".grok"]] as const)("%s: a sign-in the user made in the command line stays, and that is said", async (id, cli) => {
    store(id, "old");
    const theirs = JSON.stringify({ tokens: { access_token: "theirs", refresh_token: "theirs" } });
    writeFileSync(cliFile(cli), theirs);
    expect(await disconnect(id)).toMatchObject({ status: 409, json: { error: expect.stringMatching(id === "codex" ? /still holds a ChatGPT sign-in, perhaps left by an app build.*run "codex logout"/ : /has its own sign-in/) } });
    expect(readFileSync(cliFile(cli), "utf8")).toBe(theirs);
    expect(stored[id]()).toBeNull();
    expect((await rows())[id]).toMatchObject({ state: "not_connected" });
    expect(goneNotices()).toHaveLength(1);
    expect((await disconnect(id)).status).toBe(200); // disconnected already
  });

  it("a Grok sign-in that was only being prepared never begins", async () => {
    let ready: (() => void) | undefined;
    held.discovery = () => new Promise<void>((done) => { ready = done; });
    const starting = ask("POST", aiSignInPath("xai"));
    await vi.waitFor(() => expect(ready).toBeDefined());
    await disconnect("xai");
    ready!();
    expect((await starting).status).toBeGreaterThanOrEqual(400);
    expect(await isListening(listeners.at(-1)!)).toBe(false);
  });

  it.each(PROVIDER_IDS.filter((id) => EXPECTED[id].method !== "subscription"))("%s is no sign-in: it stays the computer's", async (id) => {
    keys = { ANTHROPIC_API_KEY: "k", GEMINI_API_KEY: "k", OLLAMA_CLOUD_API_KEY: "k", CUSTOM_API_KEY: "k" };
    config = { openaiApiKey: "k" };
    held.runtimes = [{ id: "ollama" }];
    expect((await rows())[id]).toMatchObject({ state: "connected", disconnect: false });
    expect((await disconnect(id)).status).toBe(404);
  });
});

describe("what the phone cannot start", () => {
  it.each(PROVIDER_IDS.filter((id) => EXPECTED[id].method !== "subscription"))("a sign-in for %s, which is connected on the computer", async (id) => {
    expect((await ask("POST", aiSignInPath(id))).status).toBe(404);
    expect((await finish(id, "x", "y")).status).toBe(404);
  });

  it("a name that is no provider, or another method", async () => {
    for (const name of ["constructor", "nope"]) expect((await ask("POST", aiSignInPath(name))).status).toBe(404);
    expect((await ask("DELETE", "/api/ai-connections")).handled).toBe(false);
    expect((await ask("GET", aiSignInPath("codex"))).handled).toBe(false);
  });
});

it("says so at the start when ChatGPT's port is taken", async () => {
  const other = createServer();
  await new Promise<void>((up) => other.listen(0, "127.0.0.1", up));
  held.port = (other.address() as { port: number }).port;
  expect(await ask("POST", aiSignInPath("codex"))).toMatchObject({ status: 502, json: { code: "unavailable" } });
  other.close();
});

it("opens no browser on the computer for Grok, whatever its system", async () => {
  const real = process.platform;
  Object.defineProperty(process, "platform", { value: "linux" });
  try { await begin("xai"); } finally { Object.defineProperty(process, "platform", { value: real }); }
  expect(held.opened).toEqual([]);
});

it("takes the code Grok's page shows, too", async () => {
  const start = await begin("xai");
  expect((await finish("xai", start.signInId, "shown-code")).status).toBe(200);
  expect(new URLSearchParams(sent[0]!.split(" ")[1]).get("code")).toBe("shown-code");
});

it.each(["127.0.0.1:56121/callback", "localhost:56121/callback", "127.0.0.1/callback", "http://127.0.0.1:56121/callback"])("reads Grok's address as one when it was copied as %s", async (place) => {
  const start = await begin("xai");
  const state = new URL(start.authUrl).searchParams.get("state")!;
  for (const wrong of [`${place}?code=c&state=${"b".repeat(32)}`, `${place}?code=c`, place, `?code=c&state=x`]) {
    expect(await finish("xai", start.signInId, wrong), wrong).toMatchObject({ status: 400, json: { code: "wrong_paste" } });
  }
  expect(sent).toEqual([]);
  expect((await finish("xai", start.signInId, `${place}?code=c9&state=${state}`)).status).toBe(200);
  expect(new URLSearchParams(sent[0]!.split(" ")[1]).get("code")).toBe("c9");
});

it("sends no address as Claude's code", async () => {
  const start = await begin("anthropic");
  expect(await finish("anthropic", start.signInId, "platform.claude.com/oauth/code/callback?code=c&state=other")).toMatchObject({ status: 400, json: { code: "wrong_paste" } });
  expect(sent).toEqual([]);
});

describe("Claude through the Claude CLI's login", () => {
  const file = getClaudeCredentialsPath();
  const config = join(dirname(file), "config.json");
  const write = (path: string, content: object) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, JSON.stringify(content)); };
  const login = (accessToken: string, expiresAt: number) => write(file, { claudeAiOauth: { accessToken, refreshToken: "r", expiresAt } });
  const HOUR = 3_600_000;
  const row = async () => (await rows()).anthropic!;

  beforeEach(() => {
    expect(homedir()).toContain(tmpdir()); // never the real one
    vi.stubEnv("ANTHROPIC_OAUTH_TOKEN", undefined);
    vi.stubEnv("LAX_ANTHROPIC_CLI_TRANSPORT", undefined);
  });
  afterEach(() => { for (const path of [file, config]) rmSync(path, { force: true }); });

  it("is connected while a turn can run on it", async () => {
    login("made-up-cli-1", Date.now() + HOUR);
    expect(await getAnthropicApiKey()).toBe("oauth:made-up-cli-1");
    expect(await row()).toMatchObject({ state: "connected", connect: [] });
  });

  it("is no sign-in lost here once it ran out, and the phone can make one", async () => {
    login("made-up-cli-2", Date.now() - 1);
    await expect(getAnthropicApiKey()).rejects.toThrow(/Not signed in/);
    expect(await row()).toMatchObject({ state: "not_connected", connect: ["paste_code"] });
    const start = await begin("anthropic");
    expect((await finish("anthropic", start.signInId, copied("anthropic", start.authUrl))).status).toBe(200);
    expect(await row()).toMatchObject({ state: "connected" });
  });

  it("nor once the API refused it", async () => {
    login("made-up-cli-3", Date.now() + HOUR);
    await getAnthropicDirectToken({ rejected: "made-up-cli-3" });
    expect(await row()).toMatchObject({ state: "not_connected" });
  });

  it("is none when only the CLI's settings name an account, unless the CLI itself runs the turns", async () => {
    write(config, { oauthAccount: { id: "x" } });
    expect(await row()).toMatchObject({ state: "not_connected" });
    vi.stubEnv("LAX_ANTHROPIC_CLI_TRANSPORT", "1");
    expect(await row()).toMatchObject({ state: "connected" });
    login("made-up-cli-4", Date.now() - 1); // the CLI renews it
    expect(await row()).toMatchObject({ state: "connected" });
  });

  const ranLogout = () => held.ran.filter((command) => command === "claude auth logout").length;

  it.each([["in use", HOUR], ["one that ran out, which it would renew", -1]])("is signed out with Claude: %s", async (_which, lasts) => {
    store("anthropic", "old");
    login("made-up-cli-6", Date.now() + lasts);
    held.claudeLogout = () => rmSync(file);
    expect(await row()).toMatchObject({ state: "connected", disconnect: true });
    expect((await disconnect("anthropic")).status).toBe(200);
    expect([ranLogout(), existsSync(file)]).toEqual([1, false]);
    expect(await row()).toMatchObject({ state: "not_connected" });
  });

  it("is left alone when there is none", async () => {
    store("anthropic", "old");
    expect((await disconnect("anthropic")).status).toBe(200);
    expect(ranLogout()).toBe(0);
  });

  it("keeps Claude connected when it cannot be signed out, and that is said", async () => {
    store("anthropic", "old");
    login("made-up-cli-7", Date.now() + HOUR);
    held.claudeLogout = () => { throw new Error("no"); };
    expect(await disconnect("anthropic")).toMatchObject({ status: 409, json: { error: expect.stringContaining("still connected through it") } });
    expect(await row()).toMatchObject({ state: "connected" });
    expect(goneNotices()).toEqual([]);
  });

  it("is not called disconnected while one that ran out is left for Claude Code to renew, until it is gone", async () => {
    store("anthropic", "old");
    login("made-up-cli-9", Date.now() - 1);
    held.claudeLogout = () => { throw new Error("no"); };
    for (let i = 0; i < 2; i++) expect(await disconnect("anthropic")).toMatchObject({ status: 409, json: { error: expect.stringContaining("once Claude Code renews it") } });
    held.claudeLogout = () => rmSync(file);
    expect((await disconnect("anthropic")).status).toBe(200);
    expect(ranLogout()).toBe(3);
  });

  it("leaves no Claude process ready that started on it", async () => {
    store("anthropic", "old");
    expect((await disconnect("anthropic")).status).toBe(200);
    expect(held.retired).toHaveBeenCalledOnce();
  });

  it("cannot be disconnected where Claude Code is not there to do it, and nothing is touched", async () => {
    await resolveNpmGlobalBin();
    held.hasClaudeCode = false;
    store("anthropic", "old");
    login("made-up-cli-8", Date.now() + HOUR);
    expect(await row()).toMatchObject({ state: "connected", disconnect: false });
    expect(await disconnect("anthropic")).toMatchObject({ status: 409, json: { error: expect.stringContaining("wasn't found") } });
    expect(stored.anthropic()).toMatchObject({ accessToken: "old" });
  });

  it("nor where a token is set for the whole computer", async () => {
    store("anthropic", "old");
    vi.stubEnv("ANTHROPIC_OAUTH_TOKEN", "made-up-env");
    expect(await row()).toMatchObject({ state: "connected", disconnect: false });
    expect(await disconnect("anthropic")).toMatchObject({ status: 409, json: { error: expect.stringContaining("ANTHROPIC_OAUTH_TOKEN") } });
    expect(stored.anthropic()).toMatchObject({ accessToken: "old" });
  });

  it("carries on beside a sign-in that is lost", async () => {
    saveAnthropicTokens({ accessToken: "old", refreshToken: "old-refresh", expiresAt: Date.now() - 1, method: "oauth", provider: "anthropic" });
    provider = () => Response.json({ error: "invalid_grant" }, { status: 400 });
    await tickAnthropic();
    expect(await row()).toMatchObject({ state: "sign_in_again" });
    login("made-up-cli-5", Date.now() + HOUR);
    expect(await getAnthropicApiKey()).toBe("oauth:made-up-cli-5");
    expect(await row()).toMatchObject({ state: "connected" });
  });
});

describe("what changes them without a sign-in route", () => {
  const changed = vi.fn();
  let stop: () => void;
  let vault: SecretsStore;
  beforeEach(() => { changed.mockReset(); vault = new SecretsStore(dir); stop = watchAiConnections(vault, changed); });
  afterEach(() => { stop(); vault.destroy(); });

  it.each(["GEMINI_API_KEY", "XAI_API_KEY", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OLLAMA_CLOUD_API_KEY", "CUSTOM_API_KEY"])("%s saved and removed is announced, another secret is not", (name) => {
    vault.set("SOME_LOGIN", "made-up");
    expect(changed).not.toHaveBeenCalled();
    vault.set(name, "made-up");
    vault.delete(name);
    expect(changed).toHaveBeenCalledTimes(2);
  });

  it.each(SUBSCRIPTIONS)("a lost %s sign-in is announced, and read as lost by then", async (id) => {
    store(id, "old");
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 1e7 });
    provider = () => Response.json({ error: "invalid_grant" }, { status: 400 });
    const seen: Promise<Record<string, AiConnection>>[] = [];
    changed.mockImplementation(() => { seen.push(rows()); });
    await tick[id]();
    expect(seen).toHaveLength(1);
    expect((await seen[0]!)[id]).toMatchObject({ state: "sign_in_again" });
  });

  it("the running app listens", () => {
    expect(readFileSync(join(import.meta.dirname, "../server/bootstrap-services.ts"), "utf8")).toMatch(/watchAiConnections\(secretsStore, \(\) => aiConnectionsChanged\(\{ broadcastAll \}\)\)/);
  });
});
