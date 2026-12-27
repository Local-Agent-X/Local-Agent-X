/**
 * The composer chip and the turn must answer "is this provider available?"
 * with the SAME code. This route used to hand-roll its own credential chain
 * (secretsStore.has(...) plus direct loadTokens/loadAnthropicTokens/loadXaiTokens
 * calls) while the turn asked PROVIDERS[id].auth.hasCredential — which reads
 * secretsStore.get(). `has` answers "an entry exists", `get` answers "a usable
 * value exists"; those are different questions, so the UI could confidently
 * name a provider the turn refuses to run on.
 *
 * These tests assert the route's answer against the canonical probe's answer
 * directly, so the two cannot drift apart again by hand-maintained coincidence.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Readable } from "node:stream";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ProviderId } from "../../providers/provider-ids.js";
import type { SecretsStore } from "../../secrets.js";
import type { ServerContext } from "../../server-context.js";

const authMocks = vi.hoisted(() => ({
  loadTokens: vi.fn<() => unknown>(() => null),
  loadAnthropicTokens: vi.fn<() => unknown>(() => null),
  isAnthropicCliAuthenticated: vi.fn<() => boolean>(() => false),
  loadXaiTokens: vi.fn<() => unknown>(() => null),
}));

let settingsBag: Record<string, unknown> = {};
const savedSettings: Record<string, unknown>[] = [];

vi.mock("../../settings.js", () => ({
  loadSettings: () => settingsBag,
  saveSettings: (s: Record<string, unknown>) => { savedSettings.push(s); settingsBag = s; },
}));
vi.mock("../../config.js", () => ({
  getRuntimeConfig: () => ({ ollamaUrl: "http://127.0.0.1:11434", maxRequestBodyBytes: 1_000_000 }),
}));
vi.mock("../../local-only-policy.js", () => ({
  isLocalOnlyMode: () => false,
  isLoopbackUrl: () => true,
  localProviderDecision: () => ({ allowed: true }),
  LOCAL_ONLY_BLOCK_MESSAGE: "blocked",
}));
vi.mock("../../local-runtimes/index.js", () => ({
  getLocalRuntimes: () => [],
  localRuntimesStale: () => false,
  localRuntimesSettling: () => false,
  refreshLocalRuntimes: async () => [],
  invalidateLocalRuntimes: () => {},
  manualRuntimeEntries: () => [],
  endpointHostPort: (u: string) => u,
  lmStudioAutoStartedAt: () => null,
  certifyLocalModel: async () => { throw new Error("unused"); },
  hasPublishedCertification: () => false,
}));
vi.mock("../../ollama-cloud.js", () => ({
  refreshCloudOllama: async () => ({ reachable: false, models: [] }),
  getCachedCloudModels: () => [],
  fetchLocalOllamaTags: async () => ({ reachable: false, models: [] }),
}));
// The auth loaders the canonical adapters wrap. Mocked at the module the
// adapters import from, so the probe and the route see identical inputs.
vi.mock("../../auth/index.js", () => ({
  loadTokens: authMocks.loadTokens,
  getApiKey: async () => "",
}));
vi.mock("../../auth/anthropic.js", () => ({
  loadAnthropicTokens: authMocks.loadAnthropicTokens,
  isAnthropicCliAuthenticated: authMocks.isAnthropicCliAuthenticated,
  getAnthropicApiKey: async () => "",
}));
vi.mock("../../auth/xai.js", () => ({
  loadXaiTokens: authMocks.loadXaiTokens,
  getXaiApiKey: async () => "",
}));
const broadcasts = vi.hoisted(() => [] as unknown[]);
vi.mock("../../chat-ws/index.js", () => ({ broadcastAll: (frame: unknown) => { broadcasts.push(frame); } }));
// Each chat's own model (session/model-pin.ts), kept in a temp file per run.
const pinFile = vi.hoisted(() => ({ path: "" }));
vi.mock("../../session/model-pin.js", async (orig) => {
  const real = await orig<typeof import("../../session/model-pin.js")>();
  return { ...real, sessionModelPins: () => real.createModelPinStore(pinFile.path) };
});
// The route kicks a background catalog refresh for a stale key-based provider;
// these tests are about the credential gate, so the refresh is a no-op here.
vi.mock("../../providers/model-catalog.js", async (orig) => ({
  ...(await orig<typeof import("../../providers/model-catalog.js")>()),
  refreshProviderCatalog: async () => ({ models: [], refreshedAt: Date.now() }),
}));

import { handleProvidersRoutes } from "./providers.js";
import { PROVIDERS } from "../../providers/registry.js";

/** Entries the route gates on a credential. `local` is gated on runtime
 *  discovery and `ollama-cloud` is listed keyless as a connect affordance —
 *  both are documented divergences in providers.ts, so neither belongs here. */
const CREDENTIAL_GATED: ProviderId[] = ["xai", "gemini", "codex", "anthropic", "anthropic-api", "openai", "custom"];

/** A SecretsStore with the real `has`/`get` split: `has` is entry presence,
 *  `get` is the stored value. An entry holding "" is present but unusable. */
function makeStore(entries: Record<string, string>): SecretsStore {
  const map = new Map(Object.entries(entries));
  return {
    has: (name: string) => map.has(name),
    get: (name: string) => map.get(name),
  } as unknown as SecretsStore;
}

function makeReq(body?: unknown): Readable & { headers: Record<string, string> } {
  const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
  const req = Readable.from(chunks) as Readable & { headers: Record<string, string> };
  req.headers = {};
  return req;
}

function makeRes() {
  const res = {
    statusCode: 0,
    body: "",
    writeHead(status: number) { res.statusCode = status; return res; },
    end(chunk?: string) { if (chunk) res.body = chunk; return res; },
  };
  return res;
}

async function request(
  method: "GET" | "POST",
  path: string,
  store: SecretsStore,
  body?: unknown,
  openaiApiKey?: string,
) {
  const req = makeReq(body);
  const res = makeRes();
  const ctx = { secretsStore: store, config: { openaiApiKey } } as unknown as ServerContext;
  const handled = await handleProvidersRoutes(
    method,
    new URL(`http://127.0.0.1${path}`),
    req as unknown as Parameters<typeof handleProvidersRoutes>[2],
    res as unknown as Parameters<typeof handleProvidersRoutes>[3],
    ctx,
    "operator",
  );
  return { handled, status: res.statusCode, body: JSON.parse(res.body) as Record<string, unknown> };
}

async function listedProviders(store: SecretsStore, openaiApiKey?: string): Promise<Set<string>> {
  const result = await request("GET", "/api/providers", store, undefined, openaiApiKey);
  const providers = result.body.providers as Array<{ id: string }>;
  return new Set(providers.map(p => p.id));
}

const probe = (id: ProviderId, store: SecretsStore, openaiApiKey?: string) =>
  PROVIDERS[id].auth.hasCredential({ secretsStore: store, configOpenAIKey: openaiApiKey });

beforeEach(() => {
  pinFile.path = join(mkdtempSync(join(tmpdir(), "lax-pins-")), "pins.json");
  broadcasts.length = 0;
  settingsBag = {};
  savedSettings.length = 0;
  authMocks.loadTokens.mockReset().mockReturnValue(null);
  authMocks.loadAnthropicTokens.mockReset().mockReturnValue(null);
  authMocks.isAnthropicCliAuthenticated.mockReset().mockReturnValue(false);
  authMocks.loadXaiTokens.mockReset().mockReturnValue(null);
});

describe("GET /api/providers — availability comes from the canonical probe", () => {
  it("drops a provider whose secret entry exists but holds no usable value", async () => {
    // The exact drift: the vault has a GEMINI_API_KEY entry, but its value is
    // unusable. `has` says yes, `hasCredential` (and therefore the turn) says
    // no — the chip would have named Gemini and every turn on it would fail.
    const store = makeStore({ GEMINI_API_KEY: "" });

    expect(probe("gemini", store)).toBe(false);
    expect(await listedProviders(store)).not.toContain("gemini");
  });

  it("matches the canonical probe for every credential-gated provider", async () => {
    const states: Array<Record<string, string>> = [
      {},
      { GEMINI_API_KEY: "" },
      { GEMINI_API_KEY: "gem-key", XAI_API_KEY: "" },
      { XAI_API_KEY: "xai-key", CUSTOM_API_KEY: "custom-key" },
      { OPENAI_API_KEY: "", CUSTOM_API_KEY: "" },
      { ANTHROPIC_API_KEY: "sk-ant-api03-saved" },
      { ANTHROPIC_API_KEY: "" },
    ];
    for (const entries of states) {
      const store = makeStore(entries);
      const listed = await listedProviders(store);
      for (const id of CREDENTIAL_GATED) {
        expect({ state: entries, id, listed: listed.has(id) })
          .toEqual({ state: entries, id, listed: probe(id, store) });
      }
    }
  });

  it("matches the canonical probe when the OAuth-only providers are signed in", async () => {
    authMocks.loadTokens.mockReturnValue({ accessToken: "codex" });
    authMocks.isAnthropicCliAuthenticated.mockReturnValue(true);
    authMocks.loadXaiTokens.mockReturnValue({ accessToken: "xai" });
    const store = makeStore({});

    const listed = await listedProviders(store);
    for (const id of CREDENTIAL_GATED) {
      expect({ id, listed: listed.has(id) }).toEqual({ id, listed: probe(id, store) });
    }
    expect(listed.has("codex")).toBe(true);
    expect(listed.has("anthropic")).toBe(true);
    expect(listed.has("xai")).toBe(true);
  });

  // The picker decides the credential: a saved Anthropic key is the
  // "Anthropic API" entry, and the subscription entry never appears for it.
  it("lists the Anthropic API entry for a saved key, and only that entry", async () => {
    const listed = await listedProviders(makeStore({ ANTHROPIC_API_KEY: "sk-ant-api03-saved" }));
    expect(listed.has("anthropic-api")).toBe(true);
    expect(listed.has("anthropic")).toBe(false);
  });

  it("lists the subscription entry for a sign-in, and not the API entry", async () => {
    authMocks.isAnthropicCliAuthenticated.mockReturnValue(true);
    const listed = await listedProviders(makeStore({}));
    expect(listed.has("anthropic")).toBe(true);
    expect(listed.has("anthropic-api")).toBe(false);
  });

  it("honors the config OpenAI key through the probe's configOpenAIKey input", async () => {
    const store = makeStore({});
    expect(await listedProviders(store, "sk-from-config")).toContain("openai");
    expect(probe("openai", store, "sk-from-config")).toBe(true);
  });
});

describe("GET /api/providers — a saved provider LAX does not have", () => {
  it("reports the choice as it is stored, connected to nothing, and changes neither it nor its key", async () => {
    settingsBag = { provider: "cerebras", model: "gpt-oss-120b" };
    const vault = { CEREBRAS_API_KEY: "saved-key", XAI_API_KEY: "xai-key" };
    const store = makeStore(vault);
    const { status, body } = await request("GET", "/api/providers", store);

    expect(status).toBe(200);
    expect(body.current).toMatchObject({ provider: "cerebras", model: "gpt-oss-120b" });
    const listed = body.providers as Array<{ id: string; active: boolean }>;
    expect(listed.map((p) => p.id)).not.toContain("cerebras");
    expect(listed.filter((p) => p.active)).toEqual([]);
    expect(savedSettings).toEqual([]);
    expect(store.get("CEREBRAS_API_KEY")).toBe("saved-key");
  });

  it("shows a stored \"ollama\" as local, the provider it names", async () => {
    settingsBag = { provider: "ollama", model: "llama3:8b" };
    const { body } = await request("GET", "/api/providers", makeStore({}));
    expect(body.current).toMatchObject({ provider: "local", model: "llama3:8b" });
    expect(savedSettings).toEqual([]);
  });

  it("shows a chat pinned to one the same way, not as a chat on the default", async () => {
    settingsBag = { provider: "xai", model: "grok-4.3" };
    writeFileSync(pinFile.path, JSON.stringify({ pins: { "chat-a": { provider: "cerebras", model: "gpt-oss-120b", setAt: "2026-12-01T00:00:00.000Z" } } }));
    const { body } = await request("GET", "/api/providers?session=chat-a", makeStore({ XAI_API_KEY: "xai-key" }));
    expect(body.current).toMatchObject({ provider: "cerebras", model: "gpt-oss-120b", pinned: true });
    expect((body.providers as Array<{ active: boolean }>).filter((p) => p.active)).toEqual([]);
  });
});

describe("POST /api/providers/switch — the openai→codex alias uses the same probe", () => {
  it("aliases to codex when the OPENAI_API_KEY entry exists but is unusable", async () => {
    // Same drift on the write path: `has` used to report the dead entry as a
    // real key, so the switch persisted provider=openai and every turn 401'd
    // instead of routing to the Codex OAuth the user actually has.
    authMocks.loadTokens.mockReturnValue({ accessToken: "codex" });
    const store = makeStore({ OPENAI_API_KEY: "" });

    expect(probe("openai", store)).toBe(false);
    const result = await request("POST", "/api/providers/switch", store, { provider: "openai" });

    expect(result).toMatchObject({ status: 200, body: { provider: "codex", model: PROVIDERS.codex.defaultModel } });
    expect(savedSettings.at(-1)).toMatchObject({ provider: "codex" });
  });

  it("keeps openai when the key is real", async () => {
    authMocks.loadTokens.mockReturnValue({ accessToken: "codex" });
    const store = makeStore({ OPENAI_API_KEY: "sk-real" });

    expect(probe("openai", store)).toBe(true);
    const result = await request("POST", "/api/providers/switch", store, { provider: "openai" });

    expect(result.body).toMatchObject({ provider: "openai" });
    expect(savedSettings.at(-1)).toMatchObject({ provider: "openai" });
  });
});

describe("each chat keeps its own model (ADR 0007 §8)", () => {
  const store = () => makeStore({ XAI_API_KEY: "xai-real" });
  beforeEach(() => { authMocks.isAnthropicCliAuthenticated.mockReturnValue(true); });

  it("a chat's pick changes that chat, not the default or another chat", async () => {
    settingsBag = { provider: "anthropic", model: "claude-opus-5-5" };
    const set = await request("POST", "/api/providers/session-model", store(), { sessionId: "chat-a", provider: "xai", model: "grok-4.3", effort: "high" });
    expect(set).toMatchObject({ status: 200, body: { sessionId: "chat-a", provider: "xai", model: "grok-4.3", effort: "high" } });
    expect(savedSettings).toEqual([]);

    const a = await request("GET", "/api/providers?session=chat-a", store());
    expect(a.body.current).toMatchObject({ provider: "xai", model: "grok-4.3", effort: "high", pinned: true });
    expect(a.body.default).toMatchObject({ provider: "anthropic", model: "claude-opus-5-5", pinned: false });
    expect((a.body.providers as Array<{ id: string; active: boolean }>).find(p => p.active)?.id).toBe("xai");

    const b = await request("GET", "/api/providers?session=chat-b", store());
    expect(b.body.current).toMatchObject({ provider: "anthropic", model: "claude-opus-5-5", pinned: false });
  });

  it("tells every tab which chat changed, and clear puts it back on the default", async () => {
    settingsBag = { provider: "anthropic", model: "claude-opus-5-5" };
    await request("POST", "/api/providers/session-model", store(), { sessionId: "chat-a", provider: "xai" });
    expect(broadcasts.at(-1)).toEqual({ type: "settings_changed", settings: { sessionModel: { sessionId: "chat-a", provider: "xai", model: "", effort: null } } });

    const cleared = await request("POST", "/api/providers/session-model", store(), { sessionId: "chat-a", clear: true });
    expect(cleared.body).toMatchObject({ sessionId: "chat-a", provider: null });
    const a = await request("GET", "/api/providers?session=chat-a", store());
    expect(a.body.current).toMatchObject({ provider: "anthropic", pinned: false });
  });

  it("an empty model means the provider's default model", async () => {
    await request("POST", "/api/providers/session-model", store(), { sessionId: "chat-a", provider: "xai" });
    const a = await request("GET", "/api/providers?session=chat-a", store());
    expect(a.body.current).toMatchObject({ provider: "xai", model: PROVIDERS.xai.defaultModel });
  });

  // A private chat sends nothing to a cloud AI model (session/private-session.ts).
  it("makes a chat private for good, tells every tab, and its picker then offers local models only", async () => {
    settingsBag = { provider: "anthropic", model: "claude-opus-5-5" };
    const made = await request("POST", "/api/providers/session-private", store(), { sessionId: "chat-p" });
    expect(made).toMatchObject({ status: 200, body: { sessionId: "chat-p", private: true } });
    expect(broadcasts.at(-1)).toEqual({ type: "settings_changed", settings: { sessionPrivate: { sessionId: "chat-p", private: true } } });
    const view = await request("GET", "/api/providers?session=chat-p", store());
    expect(view.body.privateSession).toBe(true);
    expect(view.body.localOnlyMode).toBe(true);
    const other = await request("GET", "/api/providers?session=chat-q", store());
    expect(other.body.privateSession).toBe(false);
  });

  it("refuses a cloud model for a private chat and takes a local one", async () => {
    await request("POST", "/api/providers/session-private", store(), { sessionId: "chat-p" });
    const cloud = await request("POST", "/api/providers/session-model", store(), { sessionId: "chat-p", provider: "xai", model: "grok-4.3" });
    expect(cloud).toMatchObject({ status: 403, body: { code: "PRIVATE_SESSION" } });
    const local = await request("POST", "/api/providers/session-model", store(), { sessionId: "chat-p", provider: "local", model: "qwen3.8:27b" });
    expect(local.status).toBe(200);
  });

  it("refuses an unknown provider, a bad effort and a path-shaped session id", async () => {
    expect((await request("POST", "/api/providers/session-model", store(), { sessionId: "chat-a", provider: "nope" })).status).toBe(400);
    expect((await request("POST", "/api/providers/session-model", store(), { sessionId: "chat-a", provider: "xai", effort: "huge" })).status).toBe(400);
    expect((await request("POST", "/api/providers/session-model", store(), { sessionId: "../etc", provider: "xai" })).status).toBe(400);
  });
});
