/**
 * A Codex turn records the cached part of its input, the way openai-compat
 * records Grok's and GPT's (`promptCachedTokens`, inside usageInputTokens), so
 * op-usage.ts and cost-recording.ts price it as cached. Before, the Codex path
 * dropped the figure at the parser and every Codex step read as uncached.
 */
import { describe, it, expect } from "vitest";
import { CodexAdapter } from "./codex.js";
import type { CodexTransport } from "./codex-transport.js";

function transportYielding(events: Array<Record<string, unknown>>): CodexTransport {
  return { async *stream() { for (const e of events) yield e; } } as unknown as CodexTransport;
}

async function payloadFor(usage: Record<string, unknown>) {
  const adapter = new CodexAdapter({ transport: transportYielding([{ type: "text", delta: "ok" }, { type: "done", stopReason: "completed", usage }]), model: "gpt-6.2-sol" });
  const result = await adapter.runTurn({ opId: "op-c", turnIdx: 1, messages: [], tools: [] }, () => {});
  return result.providerState.providerPayload as Record<string, unknown>;
}

describe("Codex turn usage", () => {
  it("stores the cached tokens as promptCachedTokens beside the input they are part of", async () => {
    const p = await payloadFor({ inputTokens: 52_000, outputTokens: 300, cachedTokens: 48_640 });
    expect(p).toMatchObject({ usageInputTokens: 52_000, usageOutputTokens: 300, promptCachedTokens: 48_640 });
  });

  it("stores no promptCachedTokens when the stream did not report any", async () => {
    const p = await payloadFor({ inputTokens: 900, outputTokens: 10 });
    expect(p.usageInputTokens).toBe(900);
    expect("promptCachedTokens" in p).toBe(false);
  });
});
