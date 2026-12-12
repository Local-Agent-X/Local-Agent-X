import { describe, it, expect, vi } from "vitest";
import { refusalError } from "../../canonical-loop/public/model-stop.js";
import type { SessionTranscript } from "../../memory/dream.js";
import type { AgentTurn } from "../../types.js";
import { runDreamBatch } from "./dream-batch-run.js";

const session = (id: string): SessionTranscript => ({
  sessionId: id, date: undefined, title: undefined, pairs: [], earlier: [], approxTokens: 1,
  mark: { mtime: 1, messages: 2, lastHash: "h" },
});
const ok: AgentTurn = { messages: [], usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }, stopReason: "end_turn" };
const failed = (code: string, message: string): AgentTurn => ({ ...ok, stopReason: "error", errorCode: code, errorMessage: `${code}: ${message}` });

/** The stop each provider's adapter turns into a refusal. A provider added
 *  without a row here is a provider whose refusals were never checked. */
const PROVIDER_REFUSAL_STOPS: Record<string, string> = {
  anthropic: "refusal",
  codex: "content_filter",
  "openai-compat (Grok, GPT, local, Ollama)": "content_filter",
  gemini: "SAFETY",
};

describe("runDreamBatch", () => {
  for (const [provider, stop] of Object.entries(PROVIDER_REFUSAL_STOPS)) {
    it(`skips only the session ${provider} refuses (stop "${stop}") and reads the rest`, async () => {
      const refusal = refusalError(stop)!;
      const batch = ["a", "b", "bad", "c", "d"].map(session);
      const sent: string[][] = [];
      const outcome = await runDreamBatch(batch, async (b) => {
        sent.push(b.map((t) => t.sessionId));
        return b.some((t) => t.sessionId === "bad") ? failed(refusal.code, refusal.message) : ok;
      });
      expect(outcome.skipped.map((t) => t.sessionId)).toEqual(["bad"]);
      expect(outcome.read.map((t) => t.sessionId).sort()).toEqual(["a", "b", "c", "d"]);
      expect(outcome.failures).toEqual([]);
      expect(sent).toContainEqual(["bad"]);
    });
  }

  it("marks nothing read when a run fails for any other reason", async () => {
    const batch = ["a", "b"].map(session);
    const run = vi.fn(async () => failed("network_error", "socket hang up"));
    const outcome = await runDreamBatch(batch, run);
    expect(outcome.read).toEqual([]);
    expect(outcome.skipped).toEqual([]);
    expect(outcome.failures).toHaveLength(1);
    expect(run).toHaveBeenCalledTimes(1); // not split: only a refusal is narrowed down
  });

  it("counts a run stopped at its step limit as read", async () => {
    const batch = ["a"].map(session);
    const outcome = await runDreamBatch(batch, async () => ({ ...ok, stopReason: "max_iterations" }));
    expect(outcome.read).toEqual(batch);
  });
});
