// Every place that sends a model request refuses first when the work is a
// private chat's (session/private-session.ts). A new send site fails here
// until it calls refuseCloudModelSend, or says why it carries no chat.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { scanNetworkPrimitiveUsers } from "../net/network-primitives.js";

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
