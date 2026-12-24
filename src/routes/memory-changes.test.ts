import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from "vitest";
import { Readable } from "node:stream";
import { mkdtempSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryIndex } from "../memory/index.js";
import { authorizeTestFactMutations } from "../memory/test-promotion.test-helper.js";
import { createFactsTools } from "../memory/tools/facts.js";
import { setAriRequired } from "../ari-kernel/state.js";
import { clearSessionProfile, setSessionProfile } from "../autonomy/profile-store.js";
import { getMemoryCanaryStatus, makeRunMemoryCanary, MEMORY_CANARY_SESSION } from "../server/background-jobs/memory-canary.js";
import { handleMemoryChangeRoutes } from "./memory-changes.js";
import type { FactEvent } from "../memory/fact-events.js";
import type { Role } from "../rbac.js";
import type { ServerContext } from "../server-context.js";
import type { ToolDefinition } from "../types.js";

let tempDir: string;
let memory: MemoryIndex;
const broadcastAll = vi.fn();

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "lax-changes-route-"));
  mkdirSync(join(tempDir, "memory", "bank", "entities"), { recursive: true });
  memory = new MemoryIndex(tempDir, { minScore: -1 });
  authorizeTestFactMutations(memory);
  broadcastAll.mockReset();
});

afterEach(() => {
  try { memory.close(); } catch {}
  try { rmSync(tempDir, { recursive: true, force: true }); } catch {}
});

async function call(method: string, path: string, role: Role = "operator") {
  const req = Readable.from([]) as Readable & { headers: Record<string, string> };
  req.headers = {};
  const res = { statusCode: 0, body: "", writeHead(s: number) { res.statusCode = s; return res; }, setHeader() {}, end(b?: string) { if (b) res.body = b; return res; } };
  const ctx = { memoryIndex: memory, broadcastAll } as unknown as ServerContext;
  const handled = await handleMemoryChangeRoutes(method, new URL(`http://x${path}`), req as never, res as never, ctx, role);
  return { handled, status: res.statusCode, body: res.body ? JSON.parse(res.body) : null };
}

describe("/api/memory/changes", () => {
  it("lists what changed, by whom and why, and undoes it for the operator", async () => {
    const id = memory.rememberFact("@Reta vial is 50 mg with 2 mL bac water", { kind: "world", sourceFile: "agent-tool:user-statement" }).fact!.id!;
    memory.invalidateFact(id, { by: "agent", reason: "agent forget" });

    const list = await call("GET", "/api/memory/changes?q=reta");
    expect(list.status).toBe(200);
    const [change] = list.body.items;
    expect(change).toMatchObject({ factId: id, op: "end", actor: "agent", reason: "agent forget", undoable: true });
    expect(change.text).toContain("50 mg");

    expect((await call("POST", `/api/memory/changes/${change.id}/undo`, "viewer" as Role)).status).toBe(403);
    const undo = await call("POST", `/api/memory/changes/${change.id}/undo`);
    expect(undo).toMatchObject({ status: 200, body: { ok: true, factId: id } });
    expect(broadcastAll).toHaveBeenCalledWith({ type: "settings_changed", settings: { memoryChanges: true } });
    expect((await call("POST", `/api/memory/changes/${change.id}/undo`)).status).toBe(409);
  });

  it("leaves other paths alone", async () => {
    expect((await call("GET", "/api/memory/stats")).handled).toBe(false);
  });
});

describe("the app's own memory self-test", () => {
  beforeAll(() => {
    setAriRequired(false);
    setSessionProfile(MEMORY_CANARY_SESSION, "Power");
  });
  afterAll(() => {
    clearSessionProfile(MEMORY_CANARY_SESSION);
    setAriRequired(true);
  });

  /** The real background job, over the same store the route reads. */
  async function runSelfTest(times: number): Promise<void> {
    const store = new MemoryIndex(tempDir, { minScore: -1 });
    try {
      const run = makeRunMemoryCanary({
        security: undefined as never,
        toolPolicy: undefined as never,
        allAgentTools: createFactsTools(store) as unknown as ToolDefinition[],
        broadcast: () => {},
      });
      for (let i = 0; i < times; i++) {
        await run();
        const status = getMemoryCanaryStatus();
        expect(status.state, status.failure).toBe("ok");
      }
    } finally {
      store.close();
    }
  }

  function retire(content: string): number {
    const id = memory.rememberFact(content, { kind: "world", sourceFile: "agent-tool:user-statement" }).fact!.id!;
    memory.invalidateFact(id, { by: "agent", reason: "agent forget" });
    return id;
  }

  const selfTestEvents = (): FactEvent[] => memory.memoryChanges({ contains: "memory-canary-", ops: ["create", "end"] });

  it("is not in the list, by default or by search", async () => {
    await runSelfTest(1);
    expect(selfTestEvents().map((e) => e.op)).toEqual(["end", "create"]);
    expect((await call("GET", "/api/memory/changes")).body.items).toEqual([]);
    expect((await call("GET", "/api/memory/changes?q=memory-canary")).body.items).toEqual([]);
  });

  it("does not use up the newest-N window", async () => {
    const older = retire("The user parks on level 2");
    const newer = retire("The user parks on level 3");
    await runSelfTest(2);
    const list = await call("GET", "/api/memory/changes?limit=2");
    expect(list.body.items.map((i: { factId: number }) => i.factId)).toEqual([newer, older]);
    expect(list.body.items[0]).toMatchObject({ op: "end", actor: "agent", undoable: true });
    const next = await call("GET", `/api/memory/changes?limit=2&before=${list.body.items[0].id}`);
    expect(next.body.items.map((i: { factId: number }) => i.factId)).toEqual([older]);
  });

  it("does not hide a change behind weeks of self-tests", async () => {
    const real = retire("The user parks on level 2");
    // The job's exact text, written straight to the store: 501 real runs are slow.
    for (let i = 0; i < 501; i++) retire(`Internal self-test fact memory-canary-mb${i.toString(36)}-x${i} (auto-removed)`);
    const list = await call("GET", "/api/memory/changes?limit=1");
    expect(list.body.items.map((i: { factId: number }) => i.factId)).toEqual([real]);
  }, 60_000);

  it("cannot be undone, neither its save nor its removal", async () => {
    await runSelfTest(1);
    for (const event of selfTestEvents()) {
      const undo = await call("POST", `/api/memory/changes/${event.id}/undo`);
      expect(undo.status, event.op).toBe(409);
      expect(undo.body.error).toMatch(/self-test/);
    }
    expect(memory.recallByKind("observation")).toHaveLength(0);
    expect(selfTestEvents().every((e) => e.undoneBy === null)).toBe(true);
    expect(broadcastAll).not.toHaveBeenCalled();
  });

  it("does not hide a user's memory that only mentions it", async () => {
    const id = retire("The user saw 'Internal self-test fact memory-canary-abc-def (auto-removed)' in Settings");
    const { items } = (await call("GET", "/api/memory/changes")).body;
    expect(items.map((i: { factId: number }) => i.factId)).toEqual([id]);
    expect((await call("POST", `/api/memory/changes/${items[0].id}/undo`)).status).toBe(200);
  });
});
