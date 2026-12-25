// A project document's text goes only to an embedder on this machine, on
// every path that embeds (first index and the background re-embed), and the
// memory sync never sweeps project documents away as missing files.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalOnlyEmbeddingGuard } from "../embedding-providers/local-only-guard.js";
import type { ExtendedEmbeddingProvider } from "../embedding-providers/types.js";
import { markSessionPrivate, runForSession } from "../session/private-session.js";
import { MemoryIndex } from "./index.js";
import { _createUniversalIndexForTest, type UniversalIndex } from "./universal-index.js";
import { countChunksMissingEmbedding, reembedMissingChunks } from "./index-embedding.js";
import { DEFAULT_MEMORY_CONFIG, type Chunk, type EmbeddingProvider } from "./types.js";

function recordingProvider(onBox: boolean | undefined): EmbeddingProvider & { seen: string[] } {
  const seen: string[] = [];
  return {
    name: onBox ? "local" : "cloud", model: "m", dimensions: 4, onBox, seen,
    embed: async (t: string) => { seen.push(t); return [0.1, 0.2, 0.3, 0.4]; },
    embedBatch: async (texts: string[]) => { seen.push(...texts); return texts.map(() => [0.1, 0.2, 0.3, 0.4]); },
  };
}

const chunk = (text: string): Chunk => ({ path: "", source: "", startLine: 1, endLine: 1, text, hash: `h-${text}` });

let tempDir: string;
let memory: MemoryIndex;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "lax-embed-reach-"));
  mkdirSync(join(tempDir, "memory", "bank", "entities"), { recursive: true });
  memory = new MemoryIndex(tempDir);
});

afterEach(() => {
  try { memory.close(); } catch {}
  try { rmSync(tempDir, { recursive: true, force: true }); } catch {}
});

const embeddedCount = (path: string) =>
  (memory["db"].prepare("SELECT COUNT(*) AS n FROM chunks WHERE path = ? AND embedding IS NOT NULL").get(path) as { n: number }).n;

describe("which embedder sees a project document", () => {
  it("a cloud or unmarked provider never receives its text; the document is still keyword-searchable", async () => {
    for (const onBox of [false, undefined]) {
      const cloud = recordingProvider(onBox);
      await memory.setEmbeddingProvider(cloud);
      cloud.seen.length = 0;
      const path = `project/proj-a/pricing-${String(onBox)}.md`;
      await memory.indexChunksIdempotent([chunk(`quarterly pricing review ${String(onBox)}`)], path, "project-doc");
      await memory.indexChunks([chunk(`renewal terms ${String(onBox)}`)], `${path}.2`, "project-doc");
      expect(cloud.seen.join("\n")).not.toMatch(/pricing review|renewal terms/);
      expect(embeddedCount(path)).toBe(0);
      const hits = await memory.search("quarterly pricing review", { projectId: "proj-a" });
      expect(hits.some((h) => h.path === path)).toBe(true);
    }
  });

  it("an on-box provider embeds it", async () => {
    const local = recordingProvider(true);
    await memory.setEmbeddingProvider(local);
    await memory.indexChunksIdempotent([chunk("quarterly pricing review")], "project/proj-a/pricing.md", "project-doc");
    expect(local.seen).toContain("quarterly pricing review");
    expect(embeddedCount("project/proj-a/pricing.md")).toBe(1);
  });

  it("the background re-embed after a switch to a cloud provider skips it and does not count it missing", async () => {
    await memory.setEmbeddingProvider(recordingProvider(true));
    await memory.indexChunksIdempotent([chunk("quarterly pricing review")], "project/proj-a/pricing.md", "project-doc");
    memory["db"].prepare("UPDATE chunks SET embedding = NULL").run();
    const cloud = recordingProvider(false);
    expect(countChunksMissingEmbedding(memory["db"], cloud)).toBe(0);
    await reembedMissingChunks(memory["db"], cloud, DEFAULT_MEMORY_CONFIG, false);
    expect(cloud.seen).toEqual([]);
    expect(countChunksMissingEmbedding(memory["db"], recordingProvider(true))).toBe(1);
  });
});

describe("which embedder sees a private chat's transcript", () => {
  const before = process.env.LAX_DATA_DIR;
  beforeEach(() => { process.env.LAX_DATA_DIR = tempDir; markSessionPrivate("chat-private"); });
  afterEach(() => { if (before === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = before; });

  const said = (sessionId: string): Chunk => ({ ...chunk(`said in ${sessionId}`), metadata: { session_id: sessionId } as Chunk["metadata"] });

  it("a cloud one never does, on first index or re-embed; another chat's it does", async () => {
    const cloud = recordingProvider(false);
    await memory.setEmbeddingProvider(cloud);
    for (const id of ["chat-private", "chat-plain"]) {
      await memory.indexChunks([said(id)], `session-live/${id}`, "session");
      await memory.indexChunksIdempotent([said(id)], `session-live/${id}-2`, "session");
    }
    expect(cloud.seen).toContain("said in chat-plain");
    expect(cloud.seen).not.toContain("said in chat-private");

    memory["db"].prepare("UPDATE chunks SET embedding = NULL").run();
    memory["db"].prepare("DELETE FROM embedding_cache").run();
    cloud.seen.length = 0;
    expect(countChunksMissingEmbedding(memory["db"], cloud)).toBe(2);
    await reembedMissingChunks(memory["db"], cloud, DEFAULT_MEMORY_CONFIG, false);
    expect(new Set(cloud.seen)).toEqual(new Set(["said in chat-plain"]));
    expect(countChunksMissingEmbedding(memory["db"], recordingProvider(true))).toBe(2);
  });

  it("nor when the sync reads it from the sessions folder", async () => {
    const cloud = recordingProvider(false);
    await memory.setEmbeddingProvider(cloud);
    mkdirSync(join(tempDir, "sessions"), { recursive: true });
    for (const id of ["chat-private", "chat-plain"]) {
      const row = (role: string, content: string) => JSON.stringify({ kind: "msg", message: { role, content } });
      writeFileSync(join(tempDir, "sessions", `${id}.jsonl`), [
        JSON.stringify({ kind: "meta", id, title: id, createdAt: 1, updatedAt: 2 }),
        row("user", `a long enough question asked in ${id}`), row("assistant", `a long enough answer given in ${id}`),
      ].join("\n") + "\n");
    }
    memory["dirty"] = true;
    await memory.sync();
    expect(cloud.seen.join("\n")).toContain("asked in chat-plain");
    expect(cloud.seen.join("\n")).not.toContain("asked in chat-private");
  });

  // Every way a file of a chat reaches the index: as it is saved, on the boot
  // backfill, on a forced reindex, when it grew, on a sync pass and queued to be
  // cut again (schema v23). All end in the one writer (index-ingest.ts).
  it.each<[string, (uni: UniversalIndex) => Promise<unknown>]>([
    ["saved", async (u) => { for (const id of ["chat-private", "chat-plain"]) { await u.indexSessionTranscript(id); await u.indexSessionSummary(id); } }],
    ["backfill", (u) => u.backfillAll()],
    ["forced reindex", (u) => u.backfillAll({ force: true })],
    ["sync", async () => { memory.markDirty(); await memory.sync(); }],
    ["cut again", async () => { memory["db"].prepare("UPDATE files SET hash = ''").run(); memory.markDirty(); await memory.sync(); }],
  ])("nor by any way a transcript or a summary is indexed: %s", async (_way, index) => {
    const cloud = recordingProvider(false);
    await memory.setEmbeddingProvider(cloud);
    mkdirSync(join(tempDir, "sessions"), { recursive: true });
    mkdirSync(join(tempDir, "memory", "session-summaries"), { recursive: true });
    const save = (turns: number) => {
      for (const id of ["chat-private", "chat-plain"]) {
        const row = (role: string, content: string) => JSON.stringify({ kind: "msg", message: { role, content } });
        const said = Array.from({ length: turns }, (_, i) => [row("user", `question ${i} asked in ${id}`), row("assistant", `answer ${i} given in ${id}`)]).flat();
        writeFileSync(join(tempDir, "sessions", `${id}.jsonl`), [JSON.stringify({ kind: "meta", id, title: id, createdAt: 1, updatedAt: 2 }), ...said].join("\n") + "\n");
        writeFileSync(join(tempDir, "memory", "session-summaries", `${id}.md`), `# ${id}\n\n## Key Exchanges\n- User: summary ${turns} of ${id}\n`);
      }
    };
    const uni = _createUniversalIndexForTest(memory);
    for (const turns of [1, 3]) { save(turns); await index(uni); }
    const sent = cloud.seen.join("\n");
    expect(sent).toContain("asked in chat-plain");
    expect(sent).toContain("of chat-plain");
    expect(sent).not.toContain("chat-private");
    // Not lost: kept for keyword search, without a vector.
    const kept = memory["db"].prepare("SELECT embedding FROM chunks WHERE session_id = 'chat-private'").all() as Array<{ embedding: unknown }>;
    expect(kept.length).toBeGreaterThan(1);
    expect(kept.every((c) => c.embedding === null)).toBe(true);
  });
});

describe("work done for a private chat, with a cloud embedder that refuses it", () => {
  const before = process.env.LAX_DATA_DIR;
  beforeEach(() => { process.env.LAX_DATA_DIR = tempDir; markSessionPrivate("chat-private"); });
  afterEach(() => { if (before === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = before; });
  const forPrivateChat = <T>(work: () => Promise<T>) => runForSession("chat-private", work);
  const guarded = (cloud: EmbeddingProvider) =>
    new LocalOnlyEmbeddingGuard({ ...cloud, maxBatchSize: 100, embedQuery: cloud.embed } as ExtendedEmbeddingProvider);
  const page = () => join(tempDir, "memory", "note.md");

  it("a search of its does not cut the memory files again without their vectors; the next chat's does, with them", async () => {
    const cloud = recordingProvider(false);
    await memory.setEmbeddingProvider(guarded(cloud));
    writeFileSync(page(), "# Note\n\n- likes tea\n");
    await memory.indexFile(page(), "personality");
    expect(embeddedCount(page())).toBe(1);
    const db = memory["db"];
    db.prepare("UPDATE chunks SET content_hash = 'old-cut'").run();
    db.prepare("UPDATE files SET hash = ''").run();
    db.prepare("DELETE FROM embedding_cache").run();
    cloud.seen.length = 0;

    memory.markDirty();
    const hits = await forPrivateChat(() => memory.search("tea", { minScore: -1 }));
    await memory.sync(); // the pass that search started, if it still runs
    expect(hits.some((h) => h.path === page())).toBe(true);
    await memory.sync();
    expect(cloud.seen.filter((t) => t.includes("likes tea"))).toEqual(["# Note\n\n- likes tea"]);
    expect(embeddedCount(page())).toBe(1);
    expect(db.prepare("SELECT hash FROM files WHERE hash = ''").all()).toEqual([]);
  });

  it("sends nothing, and is not taken for an outage to retry; another chat's outage is", async () => {
    const cloud = recordingProvider(false);
    await memory.setEmbeddingProvider(guarded(cloud));
    writeFileSync(page(), "# Note\n\n- likes tea\n");
    await forPrivateChat(() => memory.indexFile(page(), "personality"));
    expect(cloud.seen).toEqual([]);
    expect(memory["reembed"]["deferredKick"]).toBeNull();

    cloud.embedBatch = async (texts) => texts.map(() => [0, 0, 0, 0]);
    await memory.setEmbeddingProvider(guarded(cloud));
    writeFileSync(page(), "# Note\n\n- likes tea and boats\n");
    await memory.indexFile(page(), "personality");
    expect(memory["reembed"]["deferredKick"]).not.toBeNull();
  });

  it("the pass that goes back for missing vectors leaves a private transcript out", async () => {
    const cloud = recordingProvider(false);
    await memory.setEmbeddingProvider(cloud);
    for (const id of ["chat-private", "chat-plain"]) {
      await memory.indexChunks([{ ...chunk(`said in ${id}`), metadata: { session_id: id } as Chunk["metadata"] }], `sessions/${id}.jsonl`, "session");
    }
    memory["db"].prepare("UPDATE chunks SET embedding = NULL").run();
    memory["db"].prepare("DELETE FROM embedding_cache").run();
    cloud.seen.length = 0;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      memory["reembed"].retryLater();
      await vi.advanceTimersByTimeAsync(61_000);
      await vi.waitFor(() => expect(countChunksMissingEmbedding(memory["db"], cloud)).toBe(0));
    } finally {
      vi.useRealTimers();
    }
    expect(cloud.seen).toEqual(["said in chat-plain"]);
  });
});

describe("the memory sync", () => {
  it("keeps project documents, which live outside the memory dir", async () => {
    await memory.indexChunksIdempotent([chunk("quarterly pricing review")], "project/proj-a/pricing.md", "project-doc");
    memory["dirty"] = true;
    await memory.sync();
    const n = (memory["db"].prepare("SELECT COUNT(*) AS n FROM chunks WHERE path = 'project/proj-a/pricing.md'").get() as { n: number }).n;
    expect(n).toBe(1);
  });
});
