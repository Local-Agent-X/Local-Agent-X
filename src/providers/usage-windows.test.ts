// Every provider either reports its usage windows or says why it has none.
//
// The windows feed a theme's "usage left" gauge (GET /api/usage/limits). The
// owner's rule is that a model-path change lands for every provider
// (AGENTS.md), so each file that opens a provider stream is listed here with
// where its usage comes from, and a new one fails this test until it is added.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { streamViaAPI } from "../anthropic-client/stream-api.js";
import type { StreamEvent } from "../anthropic-client/types.js";
import { fetchCodexOnce } from "../codex-client/fetch-once.js";
import {
  _resetProviderUsageForTests, anthropicUsageWindows, codexUsageWindows, latestProviderUsage, recordProviderUsage,
} from "./usage-windows.js";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..");

const USAGE_SOURCES: Record<string, { reads: string } | { none: string }> = {
  "canonical-loop/adapters/anthropic-transport.ts": { reads: "anthropic-client/stream-api.ts records the unified-* headers; the CLI route sees no headers" },
  "canonical-loop/adapters/codex-transport.ts": { reads: "relays providers/adapters/codex-cli.ts" },
  "providers/adapters/codex-cli.ts": { reads: "codex-client/fetch-once.ts records the x-codex-* headers" },
  "providers/adapters/openai-http.ts": { none: "Grok, the GPT API and local servers send per-minute rate buckets, not a usage window; xai-usage.ts asks xAI for a Grok subscription's" },
  "canonical-loop/adapters/gemini-native-transport.ts": { none: "the Gemini API sends no usage-window headers" },
  "providers/adapters/ollama-native.ts": { none: "a model on this machine has no usage window" },
};

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return sourceFiles(p);
    return e.name.endsWith(".ts") && !e.name.endsWith(".test.ts") ? [p] : [];
  });
}

afterEach(() => {
  _resetProviderUsageForTests();
  vi.unstubAllGlobals();
});

/** Every request gets this reply, as the provider's own server would send it. */
function stubReply(status: number, headers: Record<string, string>, body: string) {
  const fetchMock = vi.fn(async () => new Response(body, { status, headers }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("usage windows", () => {
  it("are accounted for by every file that opens a provider stream", () => {
    const opens = ["providers", "canonical-loop/adapters", "anthropic-client", "codex-client"]
      .flatMap((d) => sourceFiles(join(SRC, d)))
      .filter((f) => /\*\s*stream\(/.test(readFileSync(f, "utf8")))
      .map((f) => relative(SRC, f).split("\\").join("/"));
    expect(opens.sort()).toEqual(Object.keys(USAGE_SOURCES).sort());
  });

  it("are recorded where each reading provider's reply arrives", () => {
    expect(readFileSync(join(SRC, "anthropic-client/stream-api.ts"), "utf8")).toMatch(/recordProviderUsage\("anthropic", response\.headers, Date\.now\(\), sentAt\)/);
    expect(readFileSync(join(SRC, "codex-client/fetch-once.ts"), "utf8")).toMatch(/recordProviderUsage\("codex", res\.headers, Date\.now\(\), sentAt\)/);
  });

  it("reads Claude's five-hour and weekly windows (this install's logged headers, 2026-12-10)", () => {
    const headers = new Headers({
      "anthropic-ratelimit-unified-5h-utilization": "1.0",
      "anthropic-ratelimit-unified-5h-reset": "1797400000",
      "anthropic-ratelimit-unified-7d-utilization": "0.26",
      "anthropic-ratelimit-unified-status": "rejected",
    });
    expect(anthropicUsageWindows(headers)).toEqual([
      { id: "5h", label: "5-hour", lengthMs: 5 * 3_600_000, usedFraction: 1, resetsAt: 1_797_400_000_000 },
      { id: "7d", label: "weekly", lengthMs: 7 * 86_400_000, usedFraction: 0.26 },
    ]);
  });

  it("reads Codex's primary and secondary windows", () => {
    const headers = new Headers({
      "x-codex-primary-used-percent": "23",
      "x-codex-primary-window-minutes": "300",
      "x-codex-primary-reset-after-seconds": "600",
      "x-codex-secondary-used-percent": "41.5",
      "x-codex-secondary-window-minutes": "10080",
    });
    expect(codexUsageWindows(headers, 1_000)).toEqual([
      { id: "300m", label: "5-hour", lengthMs: 5 * 3_600_000, usedFraction: 0.23, resetsAt: 601_000 },
      { id: "10080m", label: "weekly", lengthMs: 7 * 86_400_000, usedFraction: 0.415 },
    ]);
  });

  // The Codex CLI reads -reset-at (openai/codex codex-api/src/rate_limits.rs, 2027-01-01).
  it("reads Codex's reset as a time, before the seconds older replies counted", () => {
    const of = (h: Record<string, string>) => codexUsageWindows(new Headers({ "x-codex-primary-used-percent": "12.5", "x-codex-primary-window-minutes": "60", ...h }), 1_000)[0].resetsAt;
    expect(of({ "x-codex-primary-reset-at": "1704069000" })).toBe(1_704_069_000_000);
    expect(of({ "x-codex-primary-reset-at": "1704069000", "x-codex-primary-reset-after-seconds": "600" })).toBe(1_704_069_000_000);
    expect(of({ "x-codex-primary-reset-at": "soon", "x-codex-primary-reset-after-seconds": "600" })).toBe(601_000);
    expect(of({})).toBeUndefined();
  });

  it.each([[299, "5-hour"], [305, "5-hour"], [10_079, "weekly"], [1_437, "daily"], [20_162, "2-week"], [61, "1-hour"], [290, "290-minute"], [30, "30-minute"]])("calls a window of %i minutes %s", (minutes, label) => {
    expect(codexUsageWindows(new Headers({ "x-codex-primary-used-percent": "5", "x-codex-primary-window-minutes": String(minutes) }))).toEqual([{ id: `${minutes}m`, label, lengthMs: minutes * 60_000, usedFraction: 0.05 }]);
  });

  it("leaves out a Codex window the plan does not have", () => {
    expect(codexUsageWindows(new Headers({
      "x-codex-primary-used-percent": "0", "x-codex-primary-window-minutes": "10080",
      "x-codex-secondary-used-percent": "0", "x-codex-secondary-window-minutes": "0",
    }))).toEqual([{ id: "10080m", label: "weekly", lengthMs: 7 * 86_400_000, usedFraction: 0 }]);
  });

  describe("reach the gauge from a real ChatGPT request", () => {
    const headers = {
      "x-codex-primary-used-percent": "23",
      "x-codex-primary-window-minutes": "300",
      "x-codex-primary-reset-after-seconds": "600",
      "x-codex-secondary-used-percent": "41.5",
      "x-codex-secondary-window-minutes": "10080",
    };
    const send = () => fetchCodexOnce({ url: "https://example.test", headers: {}, body: { model: "gpt-test" } });

    function expectGauge() {
      expect(latestProviderUsage().map((p) => p.provider)).toEqual(["codex"]);
      const [usage] = latestProviderUsage();
      expect(usage).toEqual({
        provider: "codex",
        at: expect.any(Number),
        windows: [
          { id: "300m", label: "5-hour", lengthMs: 5 * 3_600_000, usedFraction: 0.23, resetsAt: usage.at + 600_000 },
          { id: "10080m", label: "weekly", lengthMs: 7 * 86_400_000, usedFraction: 0.415 },
        ],
      });
    }

    it("when the request succeeds", async () => {
      const fetchMock = stubReply(200, headers, "");
      expect((await send()).status).toBe(200);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expectGauge();
    });

    it("when the request is refused", async () => {
      const fetchMock = stubReply(429, headers, "usage limit reached");
      await expect(send()).rejects.toThrow("429");
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expectGauge();
    });
  });

  describe("reach the gauge from a real Claude subscription request", () => {
    const headers = {
      "anthropic-ratelimit-unified-5h-utilization": "1.0",
      "anthropic-ratelimit-unified-5h-reset": "1797400000",
      "anthropic-ratelimit-unified-7d-utilization": "0.26",
    };

    async function send(): Promise<StreamEvent[]> {
      const events: StreamEvent[] = [];
      for await (const ev of streamViaAPI({
        token: "direct-oauth:made-up", model: "claude-sonnet-4-6", messages: [{ role: "user", content: "hi" }], systemPrompt: "test",
      })) events.push(ev);
      return events;
    }

    function expectGauge() {
      expect(latestProviderUsage()).toEqual([{
        provider: "anthropic",
        at: expect.any(Number),
        windows: [
          { id: "5h", label: "5-hour", lengthMs: 5 * 3_600_000, usedFraction: 1, resetsAt: 1_797_400_000_000 },
          { id: "7d", label: "weekly", lengthMs: 7 * 86_400_000, usedFraction: 0.26 },
        ],
      }]);
    }

    it("when the request succeeds", async () => {
      const reply = [
        { type: "content_block_delta", delta: { type: "text_delta", text: "hello" } },
        { type: "message_delta", usage: { output_tokens: 1 }, delta: { stop_reason: "end_turn" } },
      ].map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
      const fetchMock = stubReply(200, headers, reply);
      expect((await send()).map((e) => e.type)).toEqual(["text", "done"]);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expectGauge();
    });

    it("when the request is refused", async () => {
      const fetchMock = stubReply(429, { ...headers, "anthropic-ratelimit-unified-status": "rejected" }, "rate limited");
      expect(await send()).toMatchObject([{ type: "error", statusCode: 429 }]);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expectGauge();
    });
  });

  it("keeps nothing from a reply without usage windows (an API key's per-minute limits)", () => {
    recordProviderUsage("anthropic", new Headers({ "anthropic-ratelimit-requests-remaining": "49" }));
    recordProviderUsage("codex", new Headers({}));
    expect(latestProviderUsage()).toEqual([]);
  });

  it("keeps the latest report per provider, newest first", () => {
    recordProviderUsage("anthropic", new Headers({ "anthropic-ratelimit-unified-5h-utilization": "0.1" }), 1);
    recordProviderUsage("codex", new Headers({ "x-codex-primary-used-percent": "5" }), 2);
    recordProviderUsage("anthropic", new Headers({ "anthropic-ratelimit-unified-5h-utilization": "0.4" }), 3);
    expect(latestProviderUsage().map((p) => [p.provider, p.windows[0].usedFraction])).toEqual([["anthropic", 0.4], ["codex", 0.05]]);
  });

  it("never reads a nonsense value as usage", () => {
    expect(anthropicUsageWindows(new Headers({ "anthropic-ratelimit-unified-5h-utilization": "lots" }))).toEqual([]);
    expect(anthropicUsageWindows(new Headers({ "anthropic-ratelimit-unified-5h-utilization": "1.7" }))[0].usedFraction).toBe(1);
  });
});
