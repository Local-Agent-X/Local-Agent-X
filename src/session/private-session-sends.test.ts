// Every place that sends a model request refuses first when the work is a
// private chat's (session/private-session.ts). A new send site fails here
// until it calls refuseCloudModelSend, or says why it carries no chat.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { callOllama } from "../llm-dispatch/ollama.js";
import { scanNetworkPrimitiveUsers } from "../net/network-primitives.js";
import type { ProviderRequest, StreamChunk } from "../providers/adapter/types.js";
import { OllamaNativeAdapter } from "../providers/adapters/ollama-native.js";
import { markSessionPrivate, PrivateSessionRefusal, runForSession } from "./private-session.js";

/** Each file that sends a model request, and the check it makes first. */
const SENDS: Record<string, string> = {
  "src/anthropic-client/stream-api.ts": "refuseCloudModelSend(",
  "src/anthropic-client/stream-cli.ts": "refuseCloudModelSend(",
  "src/anthropic-client/cache-keep-alive.ts": "isPrivateSession(",
  "src/codex-client/fetch-once.ts": "refuseCloudModelSend(",
  "src/canonical-loop/adapters/gemini-native-transport.ts": "refuseCloudModelSend(",
  "src/providers/adapters/openai-http.ts": "refuseCloudModelSend(",
  "src/providers/adapters/ollama-native.ts": "refuseCloudModelSend(",
  "src/llm-dispatch/hosted.ts": "refuseCloudModelSend(",
  "src/llm-dispatch/ollama.ts": "refuseCloudModelSend(",
  "src/embedding-providers/local-only-guard.ts": "privateSessionInScope(",
  "src/voice/stt-providers/openai.ts": "refuseCloudModelSend(",
  "src/voice/stt-providers/groq.ts": "refuseCloudModelSend(",
  "src/voice/stt-providers/mistral.ts": "refuseCloudModelSend(",
  "src/voice/tts-xai.ts": "refuseCloudModelSend(",
  "src/voice/realtime/openai-realtime-client.ts": "refuseCloudModelSend(",
  "src/voice/tier4/edge-tts-adapter.ts": "refuseCloudModelSend(",
  "src/tools/image-tools/shared.ts": "refuseCloudModelSend(",
  "src/self-edit/surgeon.ts": "refuseCloudModelSend(",
};

/** Network files that name a model endpoint but send no chat's content. */
const NO_CHAT_CONTENT: Record<string, string> = {
  "src/embedding-providers/helpers.ts": "the retrying fetch the cloud embedding providers share; the guard wraps every provider (local-only-guard.ts)",
  "src/embedding-providers/ollama.ts": "embeddings, under the same guard; its own loopback check is for strict local-only mode",
  "src/local-runtimes/residency.ts": "loads, unloads or renews a local model (an empty prompt, or one token while a build holds it)",
  "src/local-runtimes/certification-transport.ts": "certifies a local runtime with fixed test prompts",
  "src/local-runtimes/context-sizing.ts": "reads a local model's context size",
  "src/local-runtimes/ollama-probe.ts": "probes the local Ollama",
  "src/local-runtimes/openai-compat-probe.ts": "probes a local runtime",
  "src/providers/model-catalog.ts": "lists a provider's models",
  "src/providers/ollama-capability-probe.ts": "asks Ollama what a model supports",
  "src/providers/tool-capability-probe.ts": "probes an endpoint for tool-call support with a fixed prompt",
  "src/ollama-cloud.ts": "lists the user's Ollama Cloud models",
  "src/doctor.ts": "checks a provider key",
  "src/startup-test.ts": "reachability of the API roots",
  "src/server/bootstrap-services.ts": "asks the local Ollama to pull the embedding model",
  "src/server/lifecycle.ts": "this server's own chat WebSocket route, not a model endpoint",
  "src/self-edit/sandbox-gates.ts": "smoke-tests this app's own /api/chat on a sandboxed copy",
  "src/self-edit/smoke-suite.ts": "smoke-tests this app's own /api/chat",
  "src/self-edit/scripted-model.ts": "the loopback stand-in that answers the smoke test's chat; it receives requests and sends none",
  "src/screen-stream/ffmpeg-capture.ts": "screen capture; 'realtime' is an ffmpeg flag",
  "src/voice/keep-ready.ts": "the local voice sidecar",
  "src/voice/tts-model-fetch.ts": "downloads a TTS model file",
};

/** What a model request's URL looks like in source. */
const MODEL_ENDPOINT = /\/v1\/messages|\/chat\/completions|\/api\/chat\b|\/api\/generate\b|\/api\/embed|streamGenerateContent|\/audio\/transcriptions|\/v1\/tts|realtime|backend-api\/codex|\/responses\b/;

describe("private chat: every model send refuses first", () => {
  it("each send site makes its check", () => {
    for (const [file, check] of Object.entries(SENDS)) {
      expect(readFileSync(file, "utf8").includes(check), `${file} must call ${check}`).toBe(true);
    }
  });

  // Parses every source file with the compiler (scanNetworkPrimitiveUsers): a few
  // seconds alone, past the 15 s default on ubuntu CI under coverage with the rest
  // of the suite (15.1 s, 2026-12-14), like network-primitive-registry.test.ts.
  it("a network file naming a model endpoint is a checked send site or says why it carries no chat", () => {
    const unlisted = scanNetworkPrimitiveUsers(process.cwd())
      .map((u) => u.file)
      .filter((f) => MODEL_ENDPOINT.test(readFileSync(f, "utf8")))
      .filter((f) => !(f in SENDS) && !(f in NO_CHAT_CONTENT));
    expect(unlisted).toEqual([]);
  }, 120_000);
});

// The scan above sees that a file makes its check, not what it passes. These
// send for real, with fetch replaced: Ollama relays a "-cloud" model off the
// machine from a loopback address, so the check needs the model's name too.
describe("private chat: what an Ollama send does", () => {
  const LOOPBACK = "http://127.0.0.1:11434";
  const OTHER_MACHINE = "http://192.168.1.20:11434";
  const CLOUD_MODEL = "gpt-oss:120b-cloud";
  const LOCAL_MODEL = "qwen3.8:27b";
  const PROMPT = "the words of this private chat";
  const PRIVATE_CHAT = "chat-private";
  const PLAIN_CHAT = "chat-plain";

  const dataDirBefore = process.env.LAX_DATA_DIR;
  let dir: string;
  let requests: Array<{ url: string; body: string }>;
  let warnings: string[];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "lax-private-sends-"));
    process.env.LAX_DATA_DIR = dir;
    markSessionPrivate(PRIVATE_CHAT);
    requests = [];
    warnings = [];
    vi.spyOn(console, "error").mockImplementation((line: unknown) => { warnings.push(String(line)); });
    vi.stubGlobal("fetch", vi.fn(async (url: unknown, init?: RequestInit) => {
      requests.push({ url: String(url), body: String(init?.body ?? "") });
      switch (new URL(String(url)).pathname) {
        case "/api/ps": return Response.json({ models: [] });
        case "/api/generate": return Response.json({ response: "a title" });
        case "/api/chat": return Response.json({ message: { role: "assistant", content: "hello" }, done: true, done_reason: "stop" });
        default: return new Response("no such route", { status: 404 });
      }
    }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    if (dataDirBefore === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = dataDirBefore;
    rmSync(dir, { recursive: true, force: true });
  });

  /** Where the chat's words were sent, by any request. */
  const promptSentTo = () => requests.filter((r) => r.body.includes(PROMPT)).map((r) => r.url);

  const LEAVES_THE_MACHINE = [
    { what: "an Ollama cloud model at a loopback address", base: LOOPBACK, model: CLOUD_MODEL },
    { what: "an ordinary model on another machine", base: OTHER_MACHINE, model: LOCAL_MODEL },
  ];
  const ALLOWED = [
    { what: "a private chat on a local model", chat: PRIVATE_CHAT, model: LOCAL_MODEL },
    { what: "a chat that is not private on a cloud model", chat: PLAIN_CHAT, model: CLOUD_MODEL },
  ];

  describe("side work", () => {
    const sideWork = (chat: string, base: string, model: string) =>
      runForSession(chat, () => callOllama(PROMPT, model, 0, 64, 1_000, base));

    // callOllama turns every failure into null for its callers; the reason is in its warning.
    it.each(LEAVES_THE_MACHINE)("never reaches $what", async ({ base, model }) => {
      expect(await sideWork(PRIVATE_CHAT, base, model)).toBeNull();
      expect(requests, "refused before the server is asked anything, its loaded models included").toEqual([]);
      expect(requests.map((r) => r.url)).not.toContain(`${base}/api/generate`);
      expect(promptSentTo()).toEqual([]);
      expect(warnings.join("\n")).toContain(new PrivateSessionRefusal("Side work", { provider: "ollama", baseUrl: base, model }).message);
    });

    it.each(ALLOWED)("is sent for $what", async ({ chat, model }) => {
      expect(await sideWork(chat, LOOPBACK, model)).toBe("a title");
      expect(promptSentTo()).toEqual([`${LOOPBACK}/api/generate`]);
    });
  });

  describe("the chat model", () => {
    const chatTurn = (chat: string, base: string, model: string) => runForSession(chat, async () => {
      const req: ProviderRequest = {
        apiKey: "ollama", model, baseURL: `${base}/v1`, systemPrompt: "", messages: [{ role: "user", content: PROMPT }], tools: [],
      };
      const chunks: StreamChunk[] = [];
      for await (const chunk of new OllamaNativeAdapter().stream(req)) chunks.push(chunk);
      return chunks;
    });

    it.each(LEAVES_THE_MACHINE)("never reaches $what", async ({ base, model }) => {
      await expect(chatTurn(PRIVATE_CHAT, base, model)).rejects.toThrow(PrivateSessionRefusal);
      expect(requests).toEqual([]);
    });

    it.each(ALLOWED)("is sent for $what", async ({ chat, model }) => {
      expect((await chatTurn(chat, LOOPBACK, model)).at(-1)).toMatchObject({ type: "done" });
      expect(promptSentTo()).toEqual([`${LOOPBACK}/api/chat`]);
    });
  });
});
