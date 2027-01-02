// A reply that refused a request can quote it, key included. Code that calls a
// provider therefore reads such a body through readErrorBody (provider-error.ts),
// which masks it before it becomes an error, a log line or a tool's result.
//
// What this can see: a `.text()` on something in the modules that call model,
// speech, image and sign-in providers. What it cannot: a provider's words that
// arrive another way. Those are masked, each at its own place: a chat model's
// stream error frame or SDK error (openai-http.ts, ollama-native-stream.ts,
// codex-cli.ts) at the retry seam (canonical-loop/adapters/transport-retry.ts);
// a voice provider's or engine's error, websocket messages included, where the
// voice socket sends an event (voice/audio-ws.ts maskEventErrors); an xAI video
// job's JSON reason in generate-video.ts; a failed image or video call's thrown
// error in image-tools/shared.ts mediaCallFailed; and every log line in logger.ts.
// A new path of that kind is not caught here.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { readErrorBody } from "./provider-error.js";

const SRC = dirname(fileURLToPath(import.meta.url));
const CALLS_PROVIDERS = [
  "anthropic-client", "codex-client", "providers", "canonical-loop/adapters", "llm-dispatch", "classifiers",
  "embedding-providers", "voice", "auth", "local-runtimes", "tools/image-tools",
];

/** Every raw body read there, how many, and why it never becomes text anyone reads. */
const RAW_READS: Record<string, { count: number; why: string }> = {
  "anthropic-client/stream-api.ts": { count: 2, why: "one is matched against known refusals, one is drained before a re-send" },
  "canonical-loop/adapters/gemini-native-transport.ts": { count: 1, why: "drained before a re-send" },
  "canonical-loop/adapters/app-build-smoke-gate.ts": { count: 1, why: "drained; the built app's own page, not a provider's reply" },
  "llm-dispatch/hosted.ts": { count: 1, why: "matched against the max_tokens refusal" },
};

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    return e.isDirectory() ? sources(path) : e.name.endsWith(".ts") && !e.name.endsWith(".test.ts") ? [path] : [];
  });
}

describe("a provider's refusal body", () => {
  it("is read raw nowhere it could be shown", () => {
    const found: Record<string, number> = {};
    for (const file of CALLS_PROVIDERS.flatMap((d) => sources(join(SRC, d)))) {
      const reads = readFileSync(file, "utf8").match(/\.text\(\)/g)?.length ?? 0;
      if (reads > 0) found[relative(SRC, file).split("\\").join("/")] = reads;
    }
    expect(found).toEqual(Object.fromEntries(Object.entries(RAW_READS).map(([file, { count }]) => [file, count])));
  });

  it("comes back masked whole, before a caller cuts it", async () => {
    const body = JSON.stringify({ error: { code: "invalid_api_key", message: "Incorrect API key provided: sk-Zq8Rk2Wm5Tn9. Authorization: Bearer Zq8R%2Fk2" } });
    const read = await readErrorBody(new Response(body, { status: 401 }));
    expect(JSON.parse(read.text)).toEqual({ error: { code: "invalid_api_key", message: "Incorrect API key provided: [REDACTED]. Authorization: Bearer [REDACTED]" } });
    expect(read.message).toBe("Incorrect API key provided: [REDACTED]. Authorization: Bearer [REDACTED]");
    expect(read.fields).toEqual({ statusCode: 401, providerCode: "invalid_api_key" });
  });

  it("comes back without what the request sent, however the reply writes it", async () => {
    const code = 'one+time/co"de';
    const body = JSON.stringify({ error: { message: `bad code ${code} (${encodeURIComponent(code)}, ${new URLSearchParams({ code })})` } });
    const read = await readErrorBody(new Response(body, { status: 400 }), [code, ""]);
    expect(read.message).toBe("bad code [removed] ([removed], code=[removed])");
    expect(JSON.parse(read.text)).toEqual({ error: { message: read.message } });
  });

  // Masking can take the backslash of an escaped quote, and the masked text is
  // then no longer JSON: the fields must have been read from the raw body.
  it.each(['sent "api_key=ab@cdefgh12" here', 'sent "token=ab@cdefgh1234\\" here'])("keeps the wait and the code when masking breaks the body's JSON: %s", async (message) => {
    const body = JSON.stringify({ error: { type: "usage_limit_reached", resets_in_seconds: 60, message } });
    const { text, fields } = await readErrorBody(new Response(body, { status: 429 }));
    expect(text).not.toContain("cdefgh12");
    expect(fields).toEqual({ statusCode: 429, retryAfterMs: 60_000, providerCode: "usage_limit_reached" });
  });

  it("is empty when it cannot be read", async () => {
    const res = new Response("x", { status: 500 });
    await res.text();
    expect(await readErrorBody(res)).toMatchObject({ text: "", fields: { statusCode: 500 } });
  });
});
