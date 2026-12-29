// A model whose server cannot be reached says so in words: which server, and
// what to do. A phone with Ollama off on the computer showed only
// "transport_error: Connection error." (2026-12-28). Every provider is listed,
// so a new one fails until it has its name here.
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Op } from "../../ops/types.js";
import type { Adapter, AdapterReport, TurnInput, TurnResult } from "../adapter-contract.js";
import type { LocalRuntimeInfo } from "../../local-runtimes/types.js";
import { PROVIDER_IDS, type ProviderId } from "../../providers/provider-ids.js";

const previousDataDir = process.env.LAX_DATA_DIR;
const dataDir = mkdtempSync(join(tmpdir(), "unreachable-provider-"));
process.env.LAX_DATA_DIR = dataDir;
afterAll(() => {
  if (previousDataDir === undefined) delete process.env.LAX_DATA_DIR;
  else process.env.LAX_DATA_DIR = previousDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

const world = vi.hoisted(() => ({ runtimes: [] as unknown[], cloud: "", customUrl: "" }));
vi.mock("../../local-runtimes/discovery.js", () => ({ discoverLocalRuntimes: async () => ({ runtimes: world.runtimes, inconclusive: [] }) }));
vi.mock("../../local-runtimes/lmstudio-autostart.js", () => ({ maybeAutostartLmStudio: async () => false }));
vi.mock("../../local-runtimes/certification-runner.js", () => ({ restorePublishedCertifications: async () => 0 }));
vi.mock("../../ollama-cloud.js", async (orig) => ({ ...(await orig<object>()), isCloudModel: (m: string) => m === world.cloud }));
vi.mock("../../settings.js", async (orig) => {
  const real = await orig<typeof import("../../settings.js")>();
  return { ...real, getSetting: (key: string) => (key === "customBaseUrl" ? world.customUrl : real.getSetting(key)) };
});

const { unreachableNotice, wordsForPeople } = await import("./unreachable-provider.js");
const { REFUSED_TO_OTHERS, TROUBLE_TO_OTHERS, UNREACHABLE_TO_OTHERS } = await import("../public/others-words.js");
const { refusalError } = await import("../adapters/model-stop.js");
const { runModelCall } = await import("./model-call.js");
const { recoverAdapterThrow } = await import("./adapter-throw-recovery.js");
const { recoverProviderOutage } = await import("./provider-recovery-ladder.js");
const { extractText } = await import("./content-extract.js");
const { invalidateLocalRuntimes, refreshLocalRuntimes } = await import("../../local-runtimes/cache.js");
const { writeOp, readOp } = await import("../../ops/op-store.js");
const { readCanonicalEvents } = await import("../store.js");
const { shownError } = await import("../public/shown-error.js");
const { classify } = await import("../../resilience-policy.js");

const runtime = (label: string, port: number, model: string): LocalRuntimeInfo => ({
  kind: label === "Ollama" ? "ollama" : "openai-compat", id: `${label}@127.0.0.1:${port}`, label,
  endpoint: { baseUrl: `http://127.0.0.1:${port}`, origin: "auto" }, chatBaseUrl: `http://127.0.0.1:${port}/v1`,
  models: [{ id: model, contextWindow: null, tools: null }], refreshedAt: 0,
});

let seq = 0;
function makeOp(provider: ProviderId | undefined, model = "some-model", lane: Op["lane"] = "interactive"): Op {
  const id = `op_unreachable_${seq++}_${process.hrtime.bigint().toString(36)}`;
  return {
    id, type: "freeform", task: "t", lane, model, retryPolicy: { maxRecoveryAttempts: 3, backoffMs: [1] },
    ownerId: "local-user", visibility: "private", status: "running", createdAt: new Date().toISOString(), attemptCount: 0,
    canonical: { state: "running", flagValue: true, sessionId: `s-${id}` },
    contextPack: { routing: { lane, ...(provider ? { preferredProvider: provider } : {}) } },
  } as unknown as Op;
}

beforeEach(async () => {
  invalidateLocalRuntimes();
  world.cloud = "";
  world.customUrl = "http://user:pw@127.0.0.1:9000/v1";
  world.runtimes = [];
});

/** What each provider's failure says when its server cannot be reached. */
const SAYS: Record<ProviderId, string> = {
  codex: "Couldn't reach OpenAI Codex. Check your computer's internet connection, then send your message again.",
  xai: "Couldn't reach xAI Grok. Check your computer's internet connection, then send your message again.",
  openai: "Couldn't reach OpenAI API. Check your computer's internet connection, then send your message again.",
  anthropic: "Couldn't reach Anthropic Claude. Check your computer's internet connection, then send your message again.",
  "anthropic-api": "Couldn't reach Anthropic API. Check your computer's internet connection, then send your message again.",
  gemini: "Couldn't reach Google Gemini. Check your computer's internet connection, then send your message again.",
  "ollama-cloud": "Couldn't reach Ollama Turbo (cloud). Check your computer's internet connection, then send your message again.",
  local: "Couldn't reach Ollama: it isn't running on your computer (127.0.0.1:11434). Start it, then send your message again.",
  custom: "Couldn't reach your custom provider: it isn't running on your computer (127.0.0.1:9000). Start it, then send your message again.",
};
const failureOf = (p: ProviderId) => (p === "local" || p === "custom" ? { refusedOnLoopback: true } : { unreachable: true });

describe("a model server that cannot be reached", () => {
  it.each(PROVIDER_IDS)("%s is named, with what to do", async (provider) => {
    world.runtimes = [runtime("Ollama", 11434, "qwen3")];
    await refreshLocalRuntimes();
    const notice = unreachableNotice(makeOp(provider, "qwen3"), failureOf(provider));
    expect(notice).toBe(SAYS[provider]);
    // An autonomous build reads the kept error back: not one to give up on as a sign-in or a missing model.
    expect(["auth", "billing", "modelNotFound", "contentFilter"]).not.toContain(classify(new Error(notice)));
  });

  // A dead proxy on this computer refuses the connection here, whoever it was for.
  it.each(PROVIDER_IDS)("%s, elsewhere, refused on this computer: what the connection goes through is down, not the internet", async (provider) => {
    world.customUrl = "https://models.example.com/v1";
    world.runtimes = [{ ...runtime("Ollama", 11434, "qwen3"), endpoint: { baseUrl: "http://192.168.1.20:11434", origin: "auto" } }];
    await refreshLocalRuntimes();
    const notice = unreachableNotice(makeOp(provider, "qwen3"), { refusedOnLoopback: true })!;
    const name = SAYS[provider].match(/^Couldn't reach (.+?)(?:\. Check|: it isn't)/)![1];
    expect(notice).toBe(`Couldn't reach ${name}: the connection to it goes through something on your computer, such as a proxy, and that isn't running. Start it, or stop using it, then send your message again.`);
    expect(["auth", "billing", "modelNotFound", "contentFilter"]).not.toContain(classify(new Error(notice)));
  });

  it.each([...PROVIDER_IDS, undefined])("%s: someone who isn't the owner is told no address, server or setup", async (provider) => {
    world.runtimes = [runtime("Ollama", 11434, "qwen3")];
    await refreshLocalRuntimes();
    for (const failure of [{ refusedOnLoopback: true }, { unreachable: true }]) {
      const shown = shownError({ code: "transport_error", message: "connect ECONNREFUSED 127.0.0.1:11434", ...wordsForPeople(makeOp(provider, "qwen3"), { ...failure, message: "x" }) });
      expect(shown.othersMessage).toBe(UNREACHABLE_TO_OTHERS);
    }
    expect(UNREACHABLE_TO_OTHERS).not.toMatch(/\d|localhost|Ollama|your computer/);
    expect(wordsForPeople(makeOp(provider), { statusCode: 503, message: "x" })).toEqual({ othersMessage: TROUBLE_TO_OTHERS });
  });

  it("names the program that last served the model, once a sweep no longer finds it", async () => {
    world.runtimes = [runtime("LM Studio", 1234, "gemma")];
    await refreshLocalRuntimes();
    world.runtimes = [];
    await refreshLocalRuntimes();
    expect(unreachableNotice(makeOp("local", "gemma"), { refusedOnLoopback: true }))
      .toBe("Couldn't reach LM Studio: it isn't running on your computer (127.0.0.1:1234). Start it, then send your message again.");
  });

  it("does not claim a model it has never seen lives in Ollama", () => {
    expect(unreachableNotice(makeOp("local", "never-seen"), { refusedOnLoopback: true }))
      .toMatch(/^Couldn't reach the server for the local model never-seen: nothing answered at [^,]+:11434, Ollama's address\. Start Ollama, or the program you run this model in, then/);
  });

  it("names the cloud for a cloud model picked among the local ones", () => {
    world.cloud = "big:cloud";
    expect(unreachableNotice(makeOp("local", "big:cloud"), { unreachable: true })).toMatch(/^Couldn't reach Ollama Turbo \(cloud\)\. /);
  });

  it("is not said of any other failure, or where the op names no provider", () => {
    expect(unreachableNotice(makeOp("xai"), { statusCode: 503 })).toBeUndefined();
    expect(unreachableNotice(makeOp(undefined), { unreachable: true })).toBeUndefined();
    expect(unreachableNotice(makeOp("xai", "m", "background"), { unreachable: true })).toMatch(/then run this again\.$/);
  });
});

describe("what the chat shows", () => {
  const deps = (emit: ReturnType<typeof vi.fn>) => ({
    emit: emit as never, publishStreamChunk: vi.fn(), extractText,
    createIdleWatchdog: vi.fn(() => ({ noteActivity: vi.fn(), disarm: vi.fn() })), readIdleTimeoutMs: vi.fn(() => 600_000),
  });
  const adapter = (r: AdapterReport): Adapter => ({
    name: "scripted", version: "0", abort: async () => {},
    runTurn: async (_in: TurnInput, report: (x: AdapterReport) => void) => { report(r); return { providerState: {} } as TurnResult; },
  });

  it.each(["Connection error.", "fetch failed"])("a refused local server ends the turn at once, in one error (%s)", async (message) => {
    world.runtimes = [runtime("Ollama", 11434, "qwen3")];
    await refreshLocalRuntimes();
    const op = makeOp("local", "qwen3");
    const emit = vi.fn();
    const out = await runModelCall(op, adapter({ kind: "error", code: "transport_error", message, retryable: false, refusedOnLoopback: true }),
      { opId: op.id, turnIdx: 0, messages: [], tools: [] }, 0, deps(emit));
    expect(out.kind).toBe("returned");
    expect(emit).toHaveBeenCalledTimes(1);
    const body = emit.mock.calls[0][2];
    expect(body).toMatchObject({ code: "transport_error", message });
    expect(shownError(body)).toEqual({ message: SAYS.local, code: "transport_error", othersMessage: UNREACHABLE_TO_OTHERS });
  });

  // What a provider says of its own trouble can hold a path or an address.
  const BLOB = "unable to load model: C:\\Users\\sam\\.ollama\\models\\blobs\\sha256-6a0746";
  it.each([...PROVIDER_IDS, undefined])("%s: an error the adapter reports has words for others, and the owner's are its own", async (provider) => {
    const op = makeOp(provider);
    const emit = vi.fn();
    await runModelCall(op, adapter({ kind: "error", code: "http_400", message: BLOB, retryable: false }), { opId: op.id, turnIdx: 0, messages: [], tools: [] }, 0, deps(emit));
    expect(emit.mock.calls.map((c) => shownError(c[2]))).toEqual([{ message: `http_400: ${BLOB}`, othersMessage: TROUBLE_TO_OTHERS }]);
  });

  it.each(PROVIDER_IDS)("%s: a refusal, reported or thrown, tells others to rephrase, and the owner what they may do", async (provider) => {
    const op = makeOp(provider), thrown = makeOp(provider), refusal = refusalError("refusal")!;
    const emit = vi.fn();
    await runModelCall(op, adapter({ kind: "error", ...refusal, retryable: false }), { opId: op.id, turnIdx: 0, messages: [], tools: [] }, 0, deps(emit));
    expect(emit.mock.calls.map((c) => shownError(c[2]))).toEqual([{ message: `model_refusal: ${refusal.message}`, othersMessage: REFUSED_TO_OTHERS }]);
    writeOp(thrown);
    recoverAdapterThrow(thrown, new Error("content_filter: blocked at 10.0.0.7"), 0);
    const errors = readCanonicalEvents(thrown.id).filter((e) => e.type === "error");
    expect(errors.map((e) => shownError(e.body).othersMessage)).toEqual([REFUSED_TO_OTHERS]);
  });

  it.each(PROVIDER_IDS)("%s: so has one waited out in vain, and one over the window", (provider) => {
    const nothing = { streamed: false, finalized: 0, toolCalls: 0, observedTools: 0 };
    const down = makeOp(provider), full = makeOp(provider);
    down.canonical!.providerWait = { attempt: 3, of: 3, waitedMs: 105_000, reason: "overload" };
    writeOp(down);
    writeOp(full);
    expect(recoverProviderOutage(down, { code: "http_503", message: "upstream 10.0.0.7:8443 overloaded", retryable: false, statusCode: 503 }, nothing)).toMatchObject({ terminalReason: "error" });
    recoverAdapterThrow(full, new Error("prompt is too long at http://10.0.0.7:8443: 210000 tokens > 200000 maximum"), 0);
    for (const [op, code] of [[down, "adapter_error_exhausted"], [full, "context_overflow_compacting"]] as const) {
      const shown = readCanonicalEvents(op.id).filter((e) => e.type === "error").map((e) => shownError(e.body, 1_000));
      expect(shown).toEqual([{ message: expect.stringMatching(new RegExp(`^${code}: .*10\\.0\\.0\\.7`)), othersMessage: TROUBLE_TO_OTHERS }]);
    }
  });

  it("the same when the adapter threw it", async () => {
    world.runtimes = [runtime("Ollama", 11434, "qwen3")];
    await refreshLocalRuntimes();
    const op = makeOp("local", "qwen3");
    writeOp(op);
    const cause = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:11434"), { code: "ECONNREFUSED", address: "127.0.0.1" });
    expect(recoverAdapterThrow(op, new TypeError("fetch failed", { cause }), 0)).toMatchObject({ terminalReason: "error" });
    expect(readOp(op.id)?.canonical?.state).toBe("failed");
    const errors = readCanonicalEvents(op.id).filter((e) => e.type === "error");
    expect(errors.map((e) => shownError(e.body))).toEqual([{ message: SAYS.local, code: "adapter_error_permanent", othersMessage: UNREACHABLE_TO_OTHERS }]);
  });

  it("a retry of a connection never made has words for others too", () => {
    const op = makeOp("local", "qwen3");
    writeOp(op);
    const cause = Object.assign(new Error("connect EHOSTUNREACH 192.168.1.20:11434"), { code: "EHOSTUNREACH", address: "192.168.1.20" });
    recoverAdapterThrow(op, new TypeError("fetch failed: 192.168.1.20", { cause }), 0);
    const errors = readCanonicalEvents(op.id).filter((e) => e.type === "error");
    expect(errors.map((e) => shownError(e.body).othersMessage)).toEqual([UNREACHABLE_TO_OTHERS]);
  });

  it("a cloud provider is waited for, whatever the client called it, then named", () => {
    const nothing = { streamed: false, finalized: 0, toolCalls: 0, observedTools: 0 };
    const offline = { code: "transport_error", message: "Connection error.", retryable: false, unreachable: true };
    const op = makeOp("xai");
    expect(recoverProviderOutage(op, offline, nothing)).toMatchObject({ providerWait: { attempt: 1, reason: "network" } });
    op.canonical!.providerWait = { attempt: 3, of: 3, waitedMs: 105_000, reason: "network" };
    writeOp(op);
    expect(recoverProviderOutage(op, offline, nothing)).toMatchObject({ terminalReason: "error" });
    const body = readCanonicalEvents(op.id).find((e) => e.type === "error")?.body;
    expect(shownError(body)).toEqual({ message: SAYS.xai, code: "adapter_error_exhausted", othersMessage: UNREACHABLE_TO_OTHERS });
    expect(body?.message).toMatch(/^xAI Grok stayed unavailable for about 2 minutes/);
  });

  it("any other error keeps its code and message", () => {
    expect(shownError({ code: "http_400", message: "bad" })).toEqual({ message: "http_400: bad" });
    expect(shownError({})).toEqual({ message: "error: (no message)" });
  });
});
