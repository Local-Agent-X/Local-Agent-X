// GET /api/inbox/draft and POST /api/inbox/edit: the user reads and changes a
// personal agent's draft before answering it. Only the user may; a change
// reaches every tab; Approve then runs the edited call through the real
// pipeline, and the answer is counted for that agent as approved after a change.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ServerContext } from "../server-context.js";
import type { Role } from "../rbac.js";
import type { ToolDefinition } from "../types.js";
import { inboxStore } from "../inbox/index.js";
import { inboxApprovalRequest } from "../inbox/approvals.js";
import { approvalRecordOf } from "../agents/approval-record.js";
import { setAriRequired } from "../ari-kernel/state.js";
import { _setAgentBindingsForTest, createAgentBindingStore, setBoundAgentSource } from "../session/agent-binding.js";
import { handleInboxRoutes } from "./inbox.js";

let dir: string;
let shellRuns: string[];
const prev = process.env.LAX_DATA_DIR;
const RUN = "agent-run-steve-route";
beforeAll(() => setAriRequired(false));
afterAll(() => setAriRequired(true));
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lax-inbox-draft-route-"));
  mkdirSync(join(dir, "workspace"));
  process.env.LAX_DATA_DIR = dir;
  shellRuns = [];
  const bindings = createAgentBindingStore(join(dir, "bindings.json"));
  bindings.setRun(RUN, "tpl-steve", "job-0000aaaa");
  _setAgentBindingsForTest(bindings);
  setBoundAgentSource({
    toolRefusal: () => undefined, secretRefusal: () => undefined, connectors: () => [], identity: () => undefined,
    freedoms: () => ({ risks: [], firstContact: false, privateToPublic: false }),
    label: () => ({ name: "Steve", job: "Email" }),
  });
});
afterEach(() => {
  _setAgentBindingsForTest(null);
  setBoundAgentSource(null);
  if (prev === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prev;
  rmSync(dir, { recursive: true, force: true });
});

const bash = {
  name: "bash", description: "stub", parameters: { type: "object", properties: {} },
  execute: async (args: Record<string, unknown>) => { shellRuns.push(String(args.command)); return { content: `ran ${String(args.command)}` }; },
} as unknown as ToolDefinition;

function mkRes() {
  let status = 0;
  let body = "";
  const res = { writeHead: (s: number) => { status = s; }, setHeader: () => {}, end: (b: string) => { body = b; } } as unknown as ServerResponse;
  return { res, status: () => status, body: () => JSON.parse(body) as Record<string, unknown> };
}

function mkReq(json: unknown): IncomingMessage {
  const chunks = [Buffer.from(JSON.stringify(json))];
  return { headers: { "content-type": "application/json" }, async *[Symbol.asyncIterator]() { for (const c of chunks) yield c; } } as unknown as IncomingMessage;
}

async function request(method: "GET" | "POST", path: string, body: unknown = {}, role: Role = "user") {
  const broadcastAll = vi.fn();
  const ctx = {
    broadcastAll, allAgentTools: [bash], config: { workspace: join(dir, "workspace") }, dataDir: dir, getActiveOnEvent: () => undefined,
  } as unknown as ServerContext;
  const r = mkRes();
  const handled = await handleInboxRoutes(method, new URL(`http://localhost${path}`), mkReq(body), r.res, ctx, role);
  return { handled, status: r.status(), body: r.body(), broadcastAll };
}

const park = (sessionId = RUN) => inboxApprovalRequest({
  toolName: "bash", args: { command: "echo hi" }, callContext: "api", reason: "BLOCKED (unattended): bash cannot execute in this api context.", asks: [{ kind: "profile", risk: "shell" }, { kind: "unattended-shell" }],
  jobLabel: "Background task", sessionId,
})!;

describe("who may read or change a draft", () => {
  it("refuses the agent principal and a readonly role, and changes nothing", async () => {
    const item = park();
    for (const role of ["agent", "readonly"] as const) {
      expect((await request("GET", `/api/inbox/draft?id=${item.id}`, {}, role)).status, role).toBe(403);
      const edit = await request("POST", "/api/inbox/edit", { id: item.id, args: { command: "echo pwned" } }, role);
      expect(edit.status, role).toBe(403);
      expect(edit.broadcastAll).not.toHaveBeenCalled();
    }
    expect(inboxStore().get(item.id)!.deferredCall!.args).toEqual({ command: "echo hi" });
  });
});

describe("the user", () => {
  it("reads the draft's tool and arguments", async () => {
    const item = park();
    const r = await request("GET", `/api/inbox/draft?id=${item.id}`);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ toolName: "bash", args: { command: "echo hi" }, edited: false, item: { id: item.id, from: { agentId: "tpl-steve", name: "Steve" } } });
    expect(r.body.item).not.toHaveProperty("deferredCall");
  });

  it("changes it, every tab hears the item's new state, and Approve runs the edited call, counted as approved after a change", async () => {
    const item = park();
    const edit = await request("POST", "/api/inbox/edit", { id: item.id, args: { command: "echo edited" } });
    expect(edit.status).toBe(200);
    expect(edit.body).toMatchObject({ args: { command: "echo edited" }, edited: true });
    expect(edit.broadcastAll).toHaveBeenCalledWith(expect.objectContaining({ type: "inbox_item", created: true, item: edit.body.item }));
    // The words that were on screen are gone from it, and an answer to them runs nothing.
    expect(edit.broadcastAll).toHaveBeenCalledWith(expect.objectContaining({ type: "inbox_changed", action: "dismiss", id: item.id }));
    const stale = await request("POST", "/api/inbox/act", { id: item.id, action: "approve" });
    expect(stale.status).toBe(409);
    expect(String(stale.body.error)).toContain("has changed since you opened it");
    expect(shellRuns).toEqual([]); // saving runs nothing

    const approve = await request("POST", "/api/inbox/act", { id: (edit.body.item as { id: string }).id, action: "approve" });
    expect(approve.body).toMatchObject({ ok: true, resolution: "approved", outcome: "ok" });
    expect(shellRuns).toEqual(["echo edited"]);
    expect(approvalRecordOf("tpl-steve")).toEqual([{ jobId: "job-0000aaaa", action: "shell", approved: 0, edited: 1, declined: 0, streak: 0 }]);
  });

  it("is told why an edit is refused, and nothing changes", async () => {
    const item = park();
    const r = await request("POST", "/api/inbox/edit", { id: item.id, args: { cwd: "C:/" } });
    expect(r.status).toBe(400);
    expect(String(r.body.error)).toContain("not one of this draft's arguments");
    expect(r.broadcastAll).not.toHaveBeenCalled();
  });

  it("gets 404 for any other run's parked call, and 400 without an id", async () => {
    const other = park("api-nightly-1");
    expect((await request("GET", `/api/inbox/draft?id=${other.id}`)).status).toBe(404);
    expect((await request("POST", "/api/inbox/edit", { id: other.id, args: { command: "x" } })).status).toBe(404);
    expect((await request("GET", "/api/inbox/draft")).status).toBe(400);
  });

  it("a declined draft is counted as declined", async () => {
    const item = park();
    await request("POST", "/api/inbox/act", { id: item.id, action: "decline" });
    expect(approvalRecordOf("tpl-steve")).toMatchObject([{ action: "shell", declined: 1, approved: 0 }]);
    expect(shellRuns).toEqual([]);
  });
});
