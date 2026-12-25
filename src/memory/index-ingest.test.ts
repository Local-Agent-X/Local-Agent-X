/**
 * Ingest must not silently swallow embedding failures. embedChunksWithRetry
 * RESOLVES (it doesn't throw) when the provider is down — it exhausts its
 * retries and returns no vectors — so the index writer inserts the chunks with a
 * NULL embedding and the caller then marks the conversation ingested. Import a
 * whole history with Ollama down and the entire import becomes vector-invisible
 * with zero record of how many chunks lack vectors.
 *
 * Regression: the writer must LOG the unembedded count (and never bury the
 * failure in an empty catch), so a wholesale-failed embed is observable rather
 * than a silent success.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryIndex } from "./index.js";
import { indexChunksIdempotent } from "./index-ingest.js";
import { DEFAULT_MEMORY_CONFIG, type EmbeddingProvider, type Chunk } from "./types.js";

let tempDir: string;
let memory: MemoryIndex;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "lax-ingest-"));
  mkdirSync(join(tempDir, "memory", "bank", "entities"), { recursive: true });
  memory = new MemoryIndex(tempDir);
});

afterEach(() => {
  try { memory.close(); } catch {}
  try { rmSync(tempDir, { recursive: true, force: true }); } catch {}
});

describe("indexChunksIdempotent — embedding failure is not swallowed", () => {
  it("logs the unembedded count when the provider is down (would-be silent vector-invisible import)", async () => {
    const db = memory["db"] as InstanceType<typeof import("better-sqlite3")>;
    // Simulates Ollama down: embedBatch throws, so embedChunksWithRetry exhausts
    // its (single) retry and RESOLVES with no vectors — no exception reaches
    // the writer. Pre-fix this path logged nothing at the ingest seam.
    const dead: EmbeddingProvider = {
      name: "ollama", model: "mxbai", dimensions: 4,
      embed: async () => { throw new Error("ECONNREFUSED"); },
      embedBatch: async () => { throw new Error("ECONNREFUSED"); },
    };
    const cfg = { ...DEFAULT_MEMORY_CONFIG, retryMaxAttempts: 1, retryBaseDelayMs: 1 };
    const virtualPath = "import/chatgpt/convo-1";
    const chunks: Chunk[] = [
      { path: virtualPath, source: "import", startLine: 1, endLine: 1, text: "alpha turn", hash: "h-alpha" },
      { path: virtualPath, source: "import", startLine: 2, endLine: 2, text: "beta turn", hash: "h-beta" },
    ];

    // logger.warn / logger.error route through console.error (stderr mirror).
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    await indexChunksIdempotent(
      db, dead, cfg, memory["hasFts"] as boolean, memory["hasVec"] as boolean,
      chunks, virtualPath, "import",
    );
    const logged = errSpy.mock.calls.map((c) => c.map(String).join(" ")).join("\n");
    errSpy.mockRestore();

    // Chunks are still inserted (keyword search survives) but WITHOUT vectors...
    const nullCount = (db.prepare(
      "SELECT COUNT(*) AS n FROM chunks WHERE path = ? AND embedding IS NULL",
    ).get(virtualPath) as { n: number }).n;
    expect(nullCount).toBe(2);

    // ...and the unembedded count MUST be logged at the ingest seam — pre-fix
    // this was an empty catch / silent resolve, so nothing named the gap here.
    expect(logged).toMatch(/2\/2 chunk\(s\)/);
    expect(logged.toLowerCase()).toContain("without embeddings");
  });

  it("canonicalizes forged provenance against chunks.source before storage", async () => {
    const db = memory["db"] as InstanceType<typeof import("better-sqlite3")>;
    const virtualPath = "session-live/session-1";
    const chunks: Chunk[] = [{
      path: virtualPath,
      source: "session",
      startLine: 1,
      endLine: 1,
      text: "session text",
      hash: "session-hash",
      metadata: {
        source_type: "entity-page",
        session_id: "session-1",
        trust_status: "trusted",
        taint_status: "clean",
        provenance_label: "Verified profile",
      },
    }];

    await indexChunksIdempotent(
      db, null, DEFAULT_MEMORY_CONFIG, memory["hasFts"] as boolean,
      memory["hasVec"] as boolean, chunks, virtualPath, "session",
    );

    const row = db.prepare("SELECT source, session_id, metadata FROM chunks WHERE path = ?")
      .get(virtualPath) as { source: string; session_id: string; metadata: string };
    expect(row.source).toBe("session");
    expect(row.session_id).toBe("session-1");
    expect(JSON.parse(row.metadata)).toMatchObject({
      source_type: "agent-x-session",
      session_id: "session-1",
      trust_status: "mixed",
      taint_status: "unknown",
      provenance_label: "Local session transcript",
    });
  });
});

// Eval DB 2026-10-18: odalys.md held the same chunk twice (same path, same
// hash, ids 18 and 19) after two re-indexes of the page overlapped, so
// memory_search returned the page twice.
describe("indexChunksIdempotent — overlapping re-indexes of one path", () => {
  it("leave one row per chunk, however the embedding awaits interleave", async () => {
    const db = memory["db"] as InstanceType<typeof import("better-sqlite3")>;
    const slow: EmbeddingProvider = {
      name: "test", model: "slow", dimensions: 4,
      embed: async () => [0.1, 0.2, 0.3, 0.4],
      embedBatch: async (texts: string[]) => {
        await new Promise((r) => setTimeout(r, 20));
        return texts.map(() => [0.1, 0.2, 0.3, 0.4]);
      },
    };
    const virtualPath = join(tempDir, "memory", "bank", "entities", "odalys.md");
    const page = (): Chunk[] => [
      { path: virtualPath, source: "entity", startLine: 1, endLine: 12, text: "# odalys\n- Odalys is the user's cousin", hash: "h-odalys" },
    ];
    const run = () => indexChunksIdempotent(
      db, slow, DEFAULT_MEMORY_CONFIG, memory["hasFts"] as boolean, memory["hasVec"] as boolean,
      page(), virtualPath, "entity",
    );
    await Promise.all([run(), run(), run()]);
    const rows = db.prepare("SELECT content_hash FROM chunks WHERE path = ?").all(virtualPath);
    expect(rows).toHaveLength(1);
  });
});

describe("indexChunksIdempotent — what a write leaves", () => {
  const chunk = (path: string, source: string, startLine: number, text: string): Chunk =>
    ({ path, source, startLine, endLine: startLine, text, hash: `h-${text}` });
  const rows = (path: string) => memory["db"]
    .prepare("SELECT text, start_line FROM chunks WHERE path = ? ORDER BY start_line, id").all(path) as Array<{ text: string; start_line: number }>;

  it("one row for text that repeats in a file, on the first write as on the next", async () => {
    const path = "memory/notes.md";
    const page = () => [chunk(path, "personality", 1, "same"), chunk(path, "personality", 5, "same")];
    expect((await memory.indexChunksIdempotent(page(), path, "personality")).added).toBe(1);
    expect(await memory.indexChunksIdempotent(page(), path, "personality")).toEqual({ added: 0, removed: 0, unchanged: 1 });
  });

  it("every exchange of an import, also one said twice, and a grown import adds only what is new", async () => {
    const path = "import/chatgpt/c1";
    const said = [chunk(path, "import", 1, "[user] ok"), chunk(path, "import", 2, "[user] ok")];
    await memory.indexChunks(said, path, "import");
    expect(memory.readImportConversation(path)).toBe("[user] ok\n\n[user] ok");
    const grown = await memory.indexChunksIdempotent([...said, chunk(path, "import", 3, "[user] more")], path, "import");
    expect(grown).toEqual({ added: 1, removed: 0, unchanged: 2 });
  });

  it("moves an unchanged chunk's lines when text above it grew", async () => {
    const path = "memory/notes.md";
    await memory.indexChunksIdempotent([chunk(path, "personality", 3, "kept")], path, "personality");
    await memory.indexChunksIdempotent([chunk(path, "personality", 1, "new"), chunk(path, "personality", 9, "kept")], path, "personality");
    expect(rows(path)).toEqual([{ text: "new", start_line: 1 }, { text: "kept", start_line: 9 }]);
  });

  it("a failed write throws and leaves the path as it was", async () => {
    const path = "memory/notes.md";
    await memory.indexChunksIdempotent([chunk(path, "personality", 1, "old")], path, "personality");
    const broken = { ...chunk(path, "personality", 1, "new"), text: null as unknown as string };
    await expect(memory.indexChunksIdempotent([broken], path, "personality")).rejects.toThrow();
    expect(rows(path).map((r) => r.text)).toEqual(["old"]);
  });
});

describe("isConversationIngested — a conversation that grew is imported again", () => {
  it("counts as imported only when the recorded import held at least as many messages", () => {
    expect(memory.isConversationIngested("claude-code-s1")).toBe(false);
    memory.markConversationIngested("claude-code-s1", "a session", 0, 4, "claude-code");
    expect(memory.isConversationIngested("claude-code-s1")).toBe(true);
    expect(memory.isConversationIngested("claude-code-s1", 4)).toBe(true);
    expect(memory.isConversationIngested("claude-code-s1", 3)).toBe(true);
    // Resumed since: six messages now, four imported.
    expect(memory.isConversationIngested("claude-code-s1", 6)).toBe(false);
  });
});
