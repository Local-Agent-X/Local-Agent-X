// A reply that refused a request can quote it, key included. Code that calls a
// provider therefore reads such a body through readErrorBody (provider-error.ts),
// which masks it before it becomes an error, a log line or a tool's result.
//
// What this can see: a `.text()` on something in the modules that call model,
// speech, image and sign-in providers. What it cannot: a provider's words that
// arrive another way, as a JSON field (generate-video.ts masks xAI's by hand),
// an error frame inside a stream, a websocket message, or an SDK's own error
// (openai-http.ts). Those are masked where they leave: the retry seam
// (canonical-loop/adapters/transport-retry.ts) and the logger.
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
    expect(JSON.parse(read)).toEqual({ error: { code: "invalid_api_key", message: "Incorrect API key provided: [REDACTED]. Authorization: Bearer [REDACTED]" } });
  });

  it("is empty when it cannot be read", async () => {
    const res = new Response("x", { status: 500 });
    await res.text();
    expect(await readErrorBody(res)).toBe("");
  });
});
