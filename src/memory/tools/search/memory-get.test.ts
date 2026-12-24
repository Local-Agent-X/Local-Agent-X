// memory_recall / memory_search hand out `import/<source>/<id>` paths for
// imported conversations ("full conversation via memory_get(...)"). Those
// live in the chunk store alone, so memory_get used to answer "not found" for
// every one of them. It now reads them from the index.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MemoryIndex } from "../../../memory/index.js";
import type { Chunk } from "../../types.js";
import { memoryGetTool } from "./memory-get.js";

// tempDir is the data folder; it sits one level down so a path two levels above
// the memory folder is still inside this test's own rootDir.
let rootDir: string;
let tempDir: string;
let memory: MemoryIndex;

beforeEach(() => {
  rootDir = mkdtempSync(join(tmpdir(), "lax-memory-get-"));
  tempDir = join(rootDir, "data");
  mkdirSync(join(tempDir, "memory", "bank", "entities"), { recursive: true });
  memory = new MemoryIndex(tempDir);
});

afterEach(() => {
  try { memory.close(); } catch {}
  try { rmSync(rootDir, { recursive: true, force: true }); } catch {}
});

describe("memory_get on an imported conversation path", () => {
  it("returns the conversation's chunks in order", async () => {
    const path = "import/chatgpt/convo-1";
    const chunks: Chunk[] = [
      { path, source: "import", startLine: 3, endLine: 4, text: "second exchange", hash: "h2", metadata: { source_type: "import", date: "2025-03-01" } },
      { path, source: "import", startLine: 1, endLine: 2, text: "first exchange", hash: "h1", metadata: { source_type: "import", date: "2025-03-01" } },
    ];
    await memory.indexChunks(chunks, path, "import");

    const res = await memoryGetTool(memory).execute({ path });
    expect(res.isError).toBeFalsy();
    expect(res.content).toBe("first exchange\n\nsecond exchange");
  });

  it("reports an unknown import path as not found and still reads real files", async () => {
    const tool = memoryGetTool(memory);
    expect((await tool.execute({ path: "import/chatgpt/missing" })).content).toContain("Memory file not found");

    writeFileSync(join(tempDir, "memory", "2026-04-16.md"), "## April 16\nShipped it.");
    expect((await tool.execute({ path: "2026-04-16.md" })).content).toContain("Shipped it.");
  });
});

describe("memory_get on a path that leaves the memory folder", () => {
  const MARKER = "decoy-marker-7f3a";

  beforeEach(() => {
    writeFileSync(join(tempDir, "settings.json"), `{"note":"${MARKER}"}`);
    writeFileSync(join(rootDir, "outer.txt"), MARKER);
  });

  async function expectRefused(path: string): Promise<void> {
    // The path does lead to a decoy, so the refusal is what keeps it from the model.
    expect(readFileSync(resolve(tempDir, "memory", path), "utf-8")).toContain(MARKER);

    const res = await memoryGetTool(memory).execute({ path });
    expect(JSON.stringify(res)).not.toContain(MARKER);
    expect(res.isError).toBe(true);
    expect(res.content).toMatch(/blocked|traversal/i);
  }

  it.each([
    ["beside the folder", "../settings.json"],
    ["two levels up", "../../outer.txt"],
    ["down and back up", "bank/../../settings.json"],
  ])("refuses a file %s (%s)", async (_where, path) => {
    await expectRefused(path);
  });

  // These two spellings reach the decoy on Windows; elsewhere a backslash is an
  // ordinary file-name character and they name nothing that exists.
  async function expectNoLeak(path: string): Promise<void> {
    const res = await memoryGetTool(memory).execute({ path });
    expect(JSON.stringify(res)).not.toContain(MARKER);
    if (process.platform === "win32") await expectRefused(path);
  }

  it("leaks nothing through the same escape written with backslashes", async () => {
    await expectNoLeak("..\\settings.json");
  });

  it("leaks nothing through an absolute path with the Windows long-path prefix", async () => {
    await expectNoLeak(`\\\\?\\${join(tempDir, "settings.json")}`);
  });

  it("refuses an absolute path", async () => {
    await expectRefused(join(tempDir, "settings.json"));
  });

  it("returns a file inside the folder, also through a .. that stays inside", async () => {
    writeFileSync(join(tempDir, "memory", "notes.md"), "inside the folder");
    const tool = memoryGetTool(memory);

    for (const path of ["notes.md", "bank/../notes.md"]) {
      const res = await tool.execute({ path });
      expect(res.isError).toBeFalsy();
      expect(res.content).toBe("inside the folder");
    }
  });
});
