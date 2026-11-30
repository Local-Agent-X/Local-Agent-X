// A request a provider refuses for its images is repaired in place and sent
// again, on every provider (AGENTS.md: a model-path change lands for every
// provider in the same change).
//
// Every provider is listed with the adapter call site that serves it and the
// image limits its wire documents (image-repair/limits.ts), so a new provider
// fails until it has a row. Every file that opens the in-call retry seam must
// hand it its adapter's repair. Then each call site is driven through its real
// adapter with a provider that refuses a request carrying the original image
// in that provider's own words, and takes the repaired one: the turn answers,
// the refusal never reaches the turn loop, and the user is told what changed.
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { PROVIDER_IDS, type ProviderId } from "../../providers/provider-ids.js";
import type { AdapterReport, TurnInput } from "../adapter-contract.js";
import { IMAGE_LIMITS, type ImageWire } from "./image-repair/index.js";
import type { TransportMessage } from "./anthropic/types.js";

vi.mock("../../context-manager/model-windows.js", () => ({
  resolveContextWindow: () => ({ tokens: 128_000, provenance: "probed" as const }),
}));

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

type CallSite = "anthropic stream-consume" | "codex" | "gemini-native" | "openai-compat stream-once";
const CALL_SITE_FILES: Record<CallSite, string> = {
  "anthropic stream-consume": "canonical-loop/adapters/anthropic/stream-consume.ts",
  codex: "canonical-loop/adapters/codex.ts",
  "gemini-native": "canonical-loop/adapters/gemini-native.ts",
  "openai-compat stream-once": "canonical-loop/adapters/openai-compat/stream-once.ts",
};

/**
 * Each provider: the call site that sends its requests, and the wire whose
 * limits its images are repaired to. The Claude subscription lane is the same
 * adapter as the API key; over its CLI proxy images are not sent inline at
 * all (images-to-openai-parts.ts), so there is nothing for it to refuse, and
 * over its direct HTTP path they are, and are repaired like the API's.
 */
const PROVIDER_IMAGE_REPAIR: Record<ProviderId, { site: CallSite; wire: ImageWire }> = {
  codex: { site: "codex", wire: "openai" },
  xai: { site: "openai-compat stream-once", wire: "xai" },
  openai: { site: "openai-compat stream-once", wire: "openai" },
  anthropic: { site: "anthropic stream-consume", wire: "anthropic" },
  "anthropic-api": { site: "anthropic stream-consume", wire: "anthropic" },
  // Ollama's native /api/chat and LM Studio, vLLM, llama.cpp read the same
  // Chat Completions messages (ollama-native.ts converts image_url parts).
  local: { site: "openai-compat stream-once", wire: "openai-compatible" },
  "ollama-cloud": { site: "openai-compat stream-once", wire: "openai-compatible" },
  gemini: { site: "gemini-native", wire: "gemini" },
  cerebras: { site: "openai-compat stream-once", wire: "openai-compatible" },
  custom: { site: "openai-compat stream-once", wire: "openai-compatible" },
};

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return sourceFiles(p);
    return e.name.endsWith(".ts") && !e.name.endsWith(".test.ts") ? [p] : [];
  });
}

describe("image repair on every provider", () => {
  it("lists every provider with its call site and a wire with documented limits", () => {
    expect(Object.keys(PROVIDER_IMAGE_REPAIR).sort()).toEqual([...PROVIDER_IDS].sort());
    for (const { wire } of Object.values(PROVIDER_IMAGE_REPAIR)) expect(IMAGE_LIMITS[wire].formats.length).toBeGreaterThan(0);
  });

  it("hands its adapter's repair to every retry seam a provider stream is opened through", () => {
    const callers = sourceFiles(SRC)
      .filter((f) => !f.endsWith("transport-retry.ts") && /withTransportRetry\(/.test(readFileSync(f, "utf8")))
      .map((f) => relative(SRC, f).split("\\").join("/"));
    expect(callers.sort()).toEqual(Object.values(CALL_SITE_FILES).sort());
    for (const file of callers) expect(readFileSync(join(SRC, file), "utf8"), file).toMatch(/repair: send\??\.repair/);
  });
});

const previousDataDir = process.env.LAX_DATA_DIR;
const dataDir = mkdtempSync(join(tmpdir(), "image-repair-providers-"));
beforeAll(() => { process.env.LAX_DATA_DIR = dataDir; });
afterEach(() => vi.unstubAllGlobals());
afterAll(() => {
  if (previousDataDir === undefined) delete process.env.LAX_DATA_DIR;
  else process.env.LAX_DATA_DIR = previousDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

/** An image that does not decode, the kind a model writes by hand. */
const BROKEN = "data:image/png;base64,QlJPS0VO";

/** Each call site's provider, refusing that image in its own words. */
const REFUSAL: Record<CallSite, { statusCode: number; message: string; providerCode?: string }> = {
  "anthropic stream-consume": { statusCode: 400, providerCode: "invalid_request_error", message: '{"type":"error","error":{"type":"invalid_request_error","message":"messages.0.content.0.image.source.base64: Could not process image"}}' },
  codex: { statusCode: 400, providerCode: "invalid_image_format", message: "You uploaded an unsupported image. Please make sure your image is below 20 MB in size and is of one the following formats: ['png', 'jpeg', 'gif', 'webp']." },
  "gemini-native": { statusCode: 400, providerCode: "INVALID_ARGUMENT", message: 'HTTP 400: {"error":{"code":400,"message":"Unable to process input image. Please retry or report in https://developers.generativeai.google/guide/troubleshooting","status":"INVALID_ARGUMENT"}}' },
  "openai-compat stream-once": { statusCode: 400, message: "Invalid content type. image_url is only supported by certain models." },
};

const turnWith = (url: string): TurnInput => ({
  opId: "op-image", turnIdx: 1, tools: [],
  messages: [{ messageId: "m0", role: "user", content: { text: "what does this show?", images: [{ url, name: "shot.png" }] } }],
});

/** A transport that refuses any request still carrying `refused`. */
function refusingTransport(site: CallSite, refused: string) {
  const sent: TransportMessage[][] = [];
  return {
    sent,
    transport: {
      async *stream(req: { messages: TransportMessage[] }) {
        sent.push(req.messages);
        if (JSON.stringify(req.messages).includes(refused)) {
          yield { type: "error", code: "http_400", retryable: false, ...REFUSAL[site] };
          yield { type: "done" };
          return;
        }
        yield { type: "text", delta: "A chart." };
        yield { type: "done", stopReason: site === "gemini-native" ? "STOP" : "end_turn" };
      },
    },
  };
}

const SSE_OK = 'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"role":"assistant","content":"A chart."},"finish_reason":null}]}\n\n'
  + 'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';

/** The reports one call site makes, and the requests its provider saw. */
async function drive(site: CallSite, url: string): Promise<{ reports: AdapterReport[]; sent: string[] }> {
  const reports: AdapterReport[] = [];
  const report = (r: AdapterReport) => { reports.push(r); };
  if (site === "openai-compat stream-once") {
    const sent: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (target: unknown, init?: { body?: unknown }) => {
      const href = typeof target === "string" ? target : target instanceof URL ? target.href : (target as Request).url;
      if (!href.endsWith("/chat/completions")) throw new Error("offline");
      const body = String(init?.body ?? "");
      sent.push(body);
      if (body.includes(url)) {
        return new Response(JSON.stringify({ error: { message: REFUSAL[site].message, type: "invalid_request_error", code: null } }), { status: 400, headers: { "content-type": "application/json" } });
      }
      return new Response(SSE_OK, { status: 200, headers: { "content-type": "text/event-stream" } });
    }));
    const { createOpenAICompatAdapter } = await import("./openai-compat.js");
    await createOpenAICompatAdapter({ model: "gpt-text-only", baseURL: "https://api.openai.com/v1", apiKey: "sk-test" }).runTurn(turnWith(url), report);
    return { reports, sent };
  }
  const { sent, transport } = refusingTransport(site, url);
  if (site === "anthropic stream-consume") {
    const { AnthropicAdapter } = await import("./anthropic.js");
    await new AnthropicAdapter({ transport: transport as never, model: "claude-sonnet-4-6" }).runTurn(turnWith(url), report);
  } else if (site === "codex") {
    const { CodexAdapter } = await import("./codex.js");
    await new CodexAdapter({ transport: transport as never, model: "gpt-5.5" }).runTurn(turnWith(url), report);
  } else {
    const { GeminiNativeAdapter } = await import("./gemini-native.js");
    await new GeminiNativeAdapter({ transport: transport as never, model: "gemini-3.1-pro-preview", apiKey: "k" }).runTurn(turnWith(url), report);
  }
  return { reports, sent: sent.map((m) => JSON.stringify(m)) };
}

describe.each(Object.keys(CALL_SITE_FILES) as CallSite[])("a provider at %s that refuses the request's image", (site) => {
  it("gets the request again without it, the turn answers, and the user is told", async () => {
    const { reports, sent } = await drive(site, BROKEN);
    expect(sent).toHaveLength(2);
    expect(sent[0]).toContain(BROKEN);
    expect(sent[1]).not.toContain(BROKEN);
    expect(sent[1]).toContain("was removed by Local Agent X before sending");
    expect(reports.some((r) => r.kind === "error")).toBe(false);
    const notice = reports.find((r) => r.kind === "retry_notice");
    expect(notice).toMatchObject({ kind: "retry_notice", waitMs: 0, repair: expect.stringContaining("removed 1 image") });
    expect(reports.filter((r) => r.kind === "stream_chunk").map((r) => (r as { body: { delta: string } }).body.delta).join("")).toBe("A chart.");
  });
});

describe("a provider that refuses an image as too large", () => {
  it("gets it again smaller, within its wire's limits, from the same adapter", async () => {
    const big = `data:image/png;base64,${(await sharp({ create: { width: 3000, height: 1500, channels: 3, background: "#225588" } }).png().toBuffer()).toString("base64")}`;
    const sent: TransportMessage[][] = [];
    const transport = {
      async *stream(req: { messages: TransportMessage[] }) {
        sent.push(req.messages);
        if (JSON.stringify(req.messages).includes(big)) {
          yield { type: "error", code: "http_400", retryable: false, statusCode: 400, message: "image dimensions exceed max allowed size: 3000x1500 pixels" };
          yield { type: "done" };
          return;
        }
        yield { type: "text", delta: "ok" };
        yield { type: "done", stopReason: "end_turn" };
      },
    };
    const { CodexAdapter } = await import("./codex.js");
    const reports: AdapterReport[] = [];
    await new CodexAdapter({ transport: transport as never, model: "gpt-5.5" }).runTurn(turnWith(big), (r) => { reports.push(r); });
    const [image] = sent[1].flatMap((m) => m.images ?? []);
    const meta = await sharp(Buffer.from(image.url.split(",")[1], "base64")).metadata();
    expect(Math.max(meta.width!, meta.height!)).toBeLessThanOrEqual(IMAGE_LIMITS.openai.maxEdge);
    expect(reports.find((r) => r.kind === "retry_notice")).toMatchObject({ repair: expect.stringContaining("made 1 image smaller") });
  });
});
