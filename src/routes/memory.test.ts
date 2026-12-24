import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerContext } from "../server-context.js";

const calls: string[] = [];
const logged: string[] = [];
let ingested: { dir: string; files: Record<string, string> } | null = null;
let ingestError: Error | null = null;

vi.mock("../logger.js", async (original) => ({
  ...(await original<typeof import("../logger.js")>()),
  createLogger: (namespace: string) => {
    const log = (m: string) => { logged.push(`${namespace}: ${m}`); };
    return { debug: log, info: log, warn: log, error: log, child: () => ({}) };
  },
}));
vi.mock("../memory/consolidation-pipeline.js", () => ({
  runConsolidation: async () => { calls.push("consolidate"); return { extraction: { factsExtracted: 3 } }; },
}));
vi.mock("../memory/dream.js", () => ({
  triggerDream: async (o: { force: boolean }) => { calls.push(`dream force=${o.force}`); return null; },
}));
vi.mock("../server/bootstrap-services.js", () => ({
  initOrRefreshEmbeddingProvider: async (o: { dataDir: string }) => { calls.push(`reinit ${o.dataDir}`); return { degraded: false }; },
}));
vi.mock("../orchestrator/orchestrator.js", () => ({
  MemoryOrchestrator: { getInstance: () => ({
    getSystemHealth: () => ({ healthy: true }),
    runBackground: () => { throw new Error("no store"); },
  }) },
}));
vi.mock("../memory/identity-profile.js", () => ({
  readIdentityProfile: async (dir: string) => ({ name: `from ${dir}` }),
  humanizeSlug: (slug: string) => slug.toUpperCase(),
}));
vi.mock("../conversation/ingest.js", () => ({
  ingestConversations: async (_index: unknown, dir: string) => {
    if (ingestError) throw ingestError;
    ingested = { dir, files: Object.fromEntries(readdirSync(dir).map((f) => [f, f.endsWith(".json") ? readFileSync(join(dir, f), "utf8") : ""])) };
    return { imported: 1 };
  },
}));
vi.mock("./memory-ingest-root.js", () => ({
  resolveIngestRoot: (path: string) =>
    path === "gone" ? { refused: "not-accessible" } : path === "secret" ? { refused: "sensitive" } : { root: import.meta.dirname },
}));

const { handleMemoryRoutes } = await import("./memory.js");

let layout: unknown = null;
const memoryIndex = {
  search: async (q: string) => [{ q }],
  getStats: () => ({ totalEntities: 5, totalChunks: 9 }),
  atlasRecords: (limit: number) => { calls.push(`atlas ${limit}`); return { total: 2, items: [{ id: 1 }, { id: 2 }] }; },
  atlasLayout: async () => layout,
  atlasChunk: (id: number) => (id === 1 ? { id } : null),
  topEntities: () => [{ slug: "ada", mentions: 4 }],
  getMemoryDir: () => "mem",
  reflect: async (days: number) => ({ days }),
  indexChunks: async () => { calls.push("indexChunks"); },
  recallByEntity: (e: string) => [e],
};

async function call(method: string, path: string, body = "", contentType?: string, maxUploadBytes = 10_000) {
  const req = Readable.from(body ? [Buffer.from(body)] : []) as Readable & { headers: Record<string, string> };
  req.headers = contentType ? { "content-type": contentType } : {};
  const res = { statusCode: 0, body: "", writeHead(s: number) { res.statusCode = s; return res; }, setHeader() {}, end(b?: string) { if (b) res.body = b; return res; } };
  const ctx = { memoryIndex, dataDir: "data", config: { maxUploadBytes } } as unknown as ServerContext;
  const handled = await handleMemoryRoutes(method, new URL(`http://x${path}`), req as never, res as never, ctx, "operator");
  return { handled, status: res.statusCode, body: res.body ? JSON.parse(res.body) : null };
}

beforeEach(() => {
  calls.length = 0;
  logged.length = 0;
  ingested = null;
  ingestError = null;
  layout = null;
});

describe("memory routes", () => {
  it("leaves other paths and methods to the next handler", async () => {
    for (const [method, path] of [["GET", "/api/memory/changes"], ["GET", "/api/memory/dream"], ["POST", "/api/memory/atlas"], ["GET", "/api/memory/ingest"]]) {
      expect(await call(method, path)).toEqual({ handled: false, status: 0, body: null });
    }
  });

  it("answers search and recall", async () => {
    expect(await call("GET", "/api/memory/search?q=tea")).toMatchObject({ handled: true, status: 200, body: [{ q: "tea" }] });
    expect(await call("GET", "/api/memory/search")).toMatchObject({ handled: true, status: 400 });
    expect((await call("GET", "/api/memory/recall?entity=ada")).body).toEqual(["ada"]);
    expect((await call("GET", "/api/memory/recall")).status).toBe(400);
  });
});

describe("memory upkeep", () => {
  it("consolidates, then forces the dream, and logs the outcome", async () => {
    const r = await call("POST", "/api/memory/dream");
    expect(calls).toEqual(["consolidate", "dream force=true"]);
    expect(logged).toEqual(["routes.memory: [memory] manual dream trigger: ran=no-runner batches=0"]);
    expect(r).toMatchObject({ handled: true, status: 200, body: { consolidation: { factsExtracted: 3, merged: 0, reflectedEntities: 0 }, dream: { ran: false, reason: "no runner registered" } } });
  });

  it("re-initializes embeddings, reports health, and reports a failed background run", async () => {
    expect((await call("POST", "/api/memory/reinit")).body).toEqual({ ok: true, degraded: false });
    expect(calls).toEqual(["reinit data"]);
    expect((await call("GET", "/api/memory/health")).body).toEqual({ healthy: true });
    expect(await call("POST", "/api/memory/background")).toEqual({ handled: true, status: 500, body: { error: "Memory background run failed: no store" } });
  });

  it("reflects over the days asked for, a week by default", async () => {
    expect((await call("POST", "/api/memory/reflect", '{"since_days":2}')).body).toEqual({ days: 2 });
    expect((await call("POST", "/api/memory/reflect", "{}")).body).toEqual({ days: 7 });
    expect((await call("POST", "/api/memory/reflect", "{")).status).toBe(400);
  });

  it("indexes a test conversation", async () => {
    const r = await call("POST", "/api/memory/test-index");
    expect(r).toMatchObject({ handled: true, status: 200, body: { ok: true, totalChunks: 9 } });
    expect(calls).toEqual(["indexChunks"]);
    expect(logged).toHaveLength(2);
  });
});

describe("memory atlas", () => {
  it("returns bare records without a layout, and clustered ones with it", async () => {
    expect((await call("GET", "/api/memory/atlas?limit=5")).body).toEqual({ total: 2, clusters: [], items: [{ id: 1 }, { id: 2 }], edges: [] });
    layout = { ids: [2, 99], cluster: [7, 8], clusters: ["c"], edges: ["e"] };
    expect((await call("GET", "/api/memory/atlas")).body).toEqual({ total: 2, clusters: ["c"], items: [{ id: 2, cluster: 7 }], edges: ["e"] });
    expect(calls).toEqual(["atlas 5", "atlas 40000"]);
  });

  it("returns the identity card and a single record", async () => {
    expect((await call("GET", "/api/memory/identity")).body).toEqual({ name: "from mem", network: { associates: [{ name: "ADA", mentions: 4 }], total: 5 }, memories: 9 });
    expect((await call("GET", "/api/memory/chunk?id=1")).body).toEqual({ id: 1 });
    expect((await call("GET", "/api/memory/chunk?id=3")).status).toBe(404);
    expect((await call("GET", "/api/memory/chunk")).status).toBe(400);
  });
});

describe("memory ingest", () => {
  const TYPE = "multipart/form-data; boundary=BB";
  const upload = '--BB\r\nContent-Disposition: form-data; name="f"; filename="my chat.json"\r\n\r\n[1,2]\r\n--BB--\r\n';

  it("ingests uploaded files from a temp folder and removes it", async () => {
    expect(await call("POST", "/api/memory/ingest", upload, TYPE)).toEqual({ handled: true, status: 200, body: { imported: 1 } });
    expect(ingested?.files).toEqual({ "my_chat.json": "[1,2]" });
    expect(existsSync(ingested!.dir)).toBe(false);
  });

  it("refuses an upload that is not multipart, is too large, or holds no file", async () => {
    expect((await call("POST", "/api/memory/ingest", "x")).status).toBe(400);
    expect(await call("POST", "/api/memory/ingest", upload, TYPE, 10)).toEqual({ handled: true, status: 413, body: { error: "Upload too large" } });
    expect((await call("POST", "/api/memory/ingest", upload, "multipart/form-data")).body).toEqual({ error: "No boundary in content-type" });
    expect((await call("POST", "/api/memory/ingest", "--BB--", TYPE)).body).toEqual({ error: "No files found in upload" });
    expect(ingested).toBeNull();
  });

  it("ingests a folder the ingest root allows and refuses the rest", async () => {
    const post = (path?: string) => call("POST", "/api/memory/ingest-path", JSON.stringify({ path }));
    expect((await post("ok")).body).toEqual({ imported: 1 });
    expect(ingested?.dir).toBe(import.meta.dirname);
    expect((await post()).body).toEqual({ error: "path required" });
    expect(await post("gone")).toEqual({ handled: true, status: 400, body: { error: "path not accessible" } });
    expect((await post("secret")).status).toBe(403);
    ingestError = new Error("bad export");
    expect(await post("ok")).toMatchObject({ handled: true, status: 500 });
  });
});
