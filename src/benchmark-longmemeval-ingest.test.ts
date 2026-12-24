import { describe, expect, it } from "vitest";
import { ingestHaystackSessions } from "./benchmark-longmemeval-ingest.js";
import type { ChunkData } from "./memory/chunking.js";

function recordingIndex(failOn?: string) {
  const calls: Array<{ chunks: ChunkData[]; path: string; source: string }> = [];
  return {
    calls,
    memory: {
      indexChunks: async (chunks: ChunkData[], path: string, source: string) => {
        calls.push({ chunks, path, source });
        if (path === failOn) throw new Error("index failed");
      },
    },
  };
}

const turns = (user: string, assistant: string) => ({
  "0": { role: "user", content: user },
  "1": { role: "assistant", content: assistant },
});

describe("ingestHaystackSessions", () => {
  it("indexes each session under its real id, in order, and returns the indexed paths", async () => {
    const { calls, memory } = recordingIndex();
    const paths = await ingestHaystackSessions(memory, {
      question_id: "q1",
      haystack_dates: ["2023/05/20"],
      haystack_session_ids: ["answer_1"],
      haystack_sessions: [turns("first question", "first answer"), turns("second question", "second answer")],
    });

    expect(paths).toEqual(["bench/q1/answer_1", "bench/q1/s1"]);
    expect(calls.map(c => [c.path, c.source])).toEqual([["bench/q1/answer_1", "import"], ["bench/q1/s1", "import"]]);
    expect(calls[0].chunks[0].metadata).toMatchObject({ source_type: "import", session_id: "answer_1", date: "2023/05/20" });
    expect(calls[1].chunks[0].metadata).toMatchObject({ session_id: "s1", date: undefined });
  });

  it("orders turns numerically and skips sessions with fewer than two usable messages", async () => {
    const { calls, memory } = recordingIndex();
    const paths = await ingestHaystackSessions(memory, {
      question_id: "q2",
      haystack_sessions: [
        { "0": { role: "user", content: "alone" }, "1": { role: "system", content: "ignored" }, "2": { role: "assistant", content: "" } },
        { "10": { role: "assistant", content: "late answer" }, "9": { role: "user", content: "early question" } },
      ],
    });

    expect(paths).toEqual(["bench/q2/s1"]);
    expect(calls).toHaveLength(1);
    expect(calls[0].chunks).toHaveLength(1);
    expect(calls[0].chunks[0].text).toMatch(/early question[\s\S]*late answer/);
  });

  it("stops at the first indexing failure and lets it reach the caller", async () => {
    const { calls, memory } = recordingIndex("bench/q3/s0");
    await expect(ingestHaystackSessions(memory, {
      question_id: "q3",
      haystack_sessions: [turns("a question", "an answer"), turns("b question", "b answer")],
    })).rejects.toThrow("index failed");
    expect(calls).toHaveLength(1);
  });
});
