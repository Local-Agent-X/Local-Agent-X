// The phone's list of connected AIs, and its sign-ins, through the real route, the
// real sign-in flows and the real encrypted store (in a throwaway folder). Only the
// providers are stand-ins: no request leaves, and the codes and tokens are made up.
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LoopbackCallback, LoopbackCallbackOptions } from "../auth/loopback-callback.js";

const held = vi.hoisted(() => ({ logged: [] as unknown[][], port: 0, runtimes: [] as unknown[], opened: [] as unknown[] }));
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
vi.mock("../auth/xai.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  fetchOidcDiscovery: async () => ({ authorizationEndpoint: "https://accounts.x.ai/oauth2/auth", tokenEndpoint: "https://auth.x.ai/oauth2/token" }),
}));
vi.mock("../local-runtimes/index.js", async (importOriginal) => ({ ...(await importOriginal<object>()), getLocalRuntimes: () => held.runtimes }));
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  execFile: (...args: unknown[]) => { held.opened.push(args); return { on: () => undefined }; },
}));

import { _resetAbandonedRefreshTokens, tickAnthropic, tickCodex, tickXai } from "../auth/refresh.js";
import { loadTokens, saveTokens } from "../auth/index.js";
import { loadAnthropicTokens, saveAnthropicTokens } from "../auth/anthropic.js";
import { loadXaiTokens, saveXaiTokens } from "../auth/xai.js";
import { MAX_SIGN_IN_TRIES, SIGN_IN_TTL_MS } from "../auth/pending-sign-ins.js";
import { _resetMasterKeyCacheForTests, _setMasterKeyCacheForTests } from "../auth/storage.js";
import { aiSignInFinishPath, aiSignInPath, parseAiConnections, parseAiSignInStart, type AiConnection, type AiConnectStep } from "../broker-transport/vendor/index.js";
import { PHONE_TUNNEL_HEADER } from "../broker-transport/phone-tunnel-marker.js";
import { listInbox } from "../inbox/index.js";
import { PROVIDER_IDS, type ProviderId } from "../providers/provider-ids.js";
import { handleAiConnectionRoutes } from "./ai-connections.js";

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

/** What the user copies at the end of this sign-in. */
function copied(id: Subscription, authUrl: string, code = CODE): string {
  const query = new URL(authUrl).searchParams;
  const state = query.get("state")!;
  return id === "anthropic" ? `${code}#${state}` : `${query.get("redirect_uri")}?${new URLSearchParams({ code, state })}`;
}

const finish = (id: string, signInId: string, pasted: string, opts?: Parameters<typeof ask>[3]) => ask("POST", aiSignInFinishPath(id), { signInId, pasted }, opts);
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

  it("is offered again once its sign-in is lost, and closes the notice", async () => {
    const old = { accessToken: "old", refreshToken: "old-refresh", expiresAt: Date.now() - 1 };
    if (id === "codex") saveTokens(old);
    else if (id === "anthropic") saveAnthropicTokens({ ...old, method: "oauth", provider: "anthropic" });
    else saveXaiTokens({ ...old, tokenEndpoint: "https://auth.x.ai/oauth2/token", authorizationEndpoint: "https://accounts.x.ai/oauth2/auth", provider: "xai" });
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

  it("is not for the agent", async () => {
    for (const [method, path] of [["GET", "/api/ai-connections"], ["POST", aiSignInPath(id)], ["POST", aiSignInFinishPath(id)]] as const) {
      expect((await ask(method, path, undefined, { role: "agent" })).status, path).toBe(403);
    }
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
