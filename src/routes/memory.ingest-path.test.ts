// POST /api/memory/ingest-path, driven through its real handler: a folder of
// credentials or the app's data dir gets a 403 and nothing in it reaches
// searchable memory, however the path names it. memory-ingest-root.test.ts
// covers the decision; this covers that the route acts on it.
//
// The home folder here is the throwaway one test/setup/test-env.ts makes, and
// every credentials folder is a decoy this file puts in it. The scan, the parse
// and the memory index are real; only fact extraction, which asks a model, is
// stood in.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getLaxDir } from "../lax-data-dir.js";
import { ingestConversations } from "../conversation/ingest.js";
import { MemoryIndex } from "../memory/index.js";
import type { ServerContext } from "../server-context.js";
import { realpathDeep } from "../workspace/paths.js";
import { handleMemoryRoutes } from "./memory.js";

vi.mock("../conversation/ingest.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../conversation/ingest.js")>();
  return { ...real, ingestConversations: vi.fn(real.ingestConversations) };
});
vi.mock("../memory/extract.js", () => ({
  runExtraction: async () => ({ sessionsAnalyzed: 0, factsExtracted: 0, operations: { add: 0, update: 0, delete: 0, noop: 0 } }),
}));

const WINDOWS = process.platform === "win32";
const DECOY = "decoymarkerzebraquartz";
const EXPORTED = "exportmarkerlanternfig";
const REFUSAL = { error: "Refusing to ingest a sensitive or app-internal directory" };
const CREDENTIAL_FOLDERS = [".aws", ".ssh", ".gnupg", ".kube", ".azure", join(".config", "gcloud")];

let root: string;
let exportsDir: string;
let memory: MemoryIndex;
let written: string[] = [];

/** Fails before anything is written or requested unless the home folder and
 *  data dir the code resolves are throwaway ones under the OS temp folder. */
function assertThrowawayHome(): void {
  const temp = realpathSync.native(tmpdir());
  for (const dir of [homedir(), getLaxDir()]) {
    const rel = relative(temp, realpathSync.native(dir));
    const inside = rel !== "" && rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
    if (!inside) throw new Error(`refusing to run: ${dir} is not under the temp folder ${temp}`);
  }
}

function writeConversation(file: string, marker: string): void {
  written.push(file);
  writeFileSync(file, JSON.stringify([
    { role: "user", content: `Please remember the made-up word ${marker} for this test.` },
    { role: "assistant", content: `Noted, the made-up word is ${marker}.` },
  ]));
}

/** A folder holding one conversation the importer accepts, so that a folder
 *  wrongly let through does land in memory. */
function conversationFolder(dir: string, marker: string): string {
  mkdirSync(dir, { recursive: true });
  writeConversation(join(dir, "conversation.json"), marker);
  return dir;
}

async function postRaw(raw: string) {
  assertThrowawayHome();
  const req = Object.assign(Readable.from([Buffer.from(raw)]), { headers: { "content-type": "application/json" } });
  const answer = { status: 0, text: "" };
  const res = {
    writeHead: (status: number) => { answer.status = status; },
    end: (text: string) => { answer.text = text; },
  } as unknown as ServerResponse;
  const ctx = { memoryIndex: memory } as unknown as ServerContext;
  const url = new URL("http://localhost/api/memory/ingest-path");
  const handled = await handleMemoryRoutes("POST", url, req as unknown as IncomingMessage, res, ctx, "operator");
  expect(handled).toBe(true);
  return { ...answer, body: JSON.parse(answer.text) as Record<string, unknown> };
}
const post = (path: string) => postRaw(JSON.stringify({ path }));

const remembers = async (marker: string) => (await memory.search(marker)).some((hit) => JSON.stringify(hit).includes(marker));

async function expectRefused(path: string): Promise<void> {
  const r = await post(path);
  expect(r.status, path).toBe(403);
  expect(r.body, path).toEqual(REFUSAL);
  expect(r.text, path).not.toContain(DECOY);
  expect(ingestConversations, path).not.toHaveBeenCalled();
  expect(await remembers(DECOY), path).toBe(false);
}

/** A link to a folder: a junction on Windows, which needs no privilege. Null
 *  where this machine does not permit one. */
function linkTo(target: string, name: string): string | null {
  const link = join(root, name);
  try {
    symlinkSync(target, link, WINDOWS ? "junction" : "dir");
    return link;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EPERM") throw e;
    console.warn(`links are not permitted here, so ${name} is not checked`);
    return null;
  }
}

beforeEach(() => {
  assertThrowawayHome();
  root = mkdtempSync(join(tmpdir(), "lax-ingest-path-"));
  exportsDir = conversationFolder(join(root, "exports"), EXPORTED);
  mkdirSync(join(root, "index"));
  memory = new MemoryIndex(join(root, "index"), { minScore: -1 });
  vi.mocked(ingestConversations).mockClear();
});
afterEach(() => {
  memory.close();
  for (const file of written) rmSync(file, { force: true });
  written = [];
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

describe("POST /api/memory/ingest-path", () => {
  it("refuses each kind of credentials folder in the home folder, and reads nothing from it", async () => {
    for (const name of CREDENTIAL_FOLDERS) await expectRefused(conversationFolder(join(homedir(), name), DECOY));
  });

  it("refuses the app's own data dir and a folder inside it", async () => {
    await expectRefused(conversationFolder(getLaxDir(), DECOY));
    await expectRefused(conversationFolder(join(getLaxDir(), "sessions"), DECOY));
  });

  it("refuses them by any other name: relative, trailing separator, other casing, a link", async () => {
    const before = process.cwd();
    for (const target of [join(homedir(), ".aws"), join(homedir(), ".ssh"), getLaxDir()]) {
      conversationFolder(target, DECOY);
      await expectRefused(target + sep);
      await expectRefused([exportsDir, "..", relative(root, target)].join(sep));
      process.chdir(exportsDir);
      try {
        const typed = relative(process.cwd(), target);
        expect(typed.startsWith("..")).toBe(true);
        await expectRefused(typed);
      } finally {
        process.chdir(before);
      }
      if (WINDOWS) await expectRefused(target.toUpperCase());
      const link = linkTo(target, `photos-${relative(homedir(), target).slice(1)}`);
      if (link) await expectRefused(link);
    }
  });

  // memory-ingest-root.ts: "The folder is scanned non-recursively
  // (conversation/ingest.ts), so the root is the only path that gets read."
  it("reads only the files directly in a folder that contains credentials folders", async () => {
    conversationFolder(join(homedir(), ".aws"), DECOY);
    conversationFolder(join(homedir(), ".ssh"), DECOY);
    conversationFolder(getLaxDir(), DECOY);
    writeConversation(join(homedir(), "my-export.json"), EXPORTED);
    const r = await post(homedir());
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ totalConversations: 1, processed: 1, errors: 0 });
    expect(await remembers(EXPORTED)).toBe(true);
    expect(await remembers(DECOY)).toBe(false);
  });

  it("imports an ordinary folder, from its real path", async () => {
    const r = await post(linkTo(exportsDir, "exports-link") ?? exportsDir + sep);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ totalConversations: 1, processed: 1, errors: 0 });
    expect(ingestConversations).toHaveBeenCalledTimes(1);
    expect(ingestConversations).toHaveBeenCalledWith(memory, realpathDeep(exportsDir));
    expect(await remembers(EXPORTED)).toBe(true);
  });

  it("answers 400 to a path that cannot be resolved, and imports nothing from one that does not exist", async () => {
    const loop = linkTo(join(root, "loop-b"), "loop-a");
    if (loop && linkTo(loop, "loop-b")) {
      expect(await post(loop)).toMatchObject({ status: 400, body: { error: "path not accessible" } });
      expect(ingestConversations).not.toHaveBeenCalled();
    }
    await post(join(root, "missing"));
    expect(memory.getStats().totalChunks).toBe(0);
  });
  it("answers 400 to a body with no path and to one that is not JSON", async () => {
    expect(await postRaw("{}")).toMatchObject({ status: 400, body: { error: "path required" } });
    expect(await postRaw("{ path:")).toMatchObject({ status: 400, body: { error: "Invalid JSON body" } });
    expect(ingestConversations).not.toHaveBeenCalled();
  });
});
