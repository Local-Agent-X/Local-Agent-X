import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";

const dataDir = mkdtempSync(join(tmpdir(), "lax-hook-route-"));
process.env.LAX_DATA_DIR = dataDir;

const { AgentTemplateStore } = await import("../../agent-store/index.js");
const personal = await import("../../agents/personal.js");
const { handleJobTriggerRoutes, HOOK_BODY_MAX } = await import("./job-triggers.js");
type Args = Parameters<typeof handleJobTriggerRoutes>;
type Role = Args[5];

// A webhook's call: only POST, only to an address a job has, at most 64 KB,
// and never from an agent's own role. With no agent able to start (no chat
// binding in this test), a known hook still answers 202: what came is kept
// for the job's next run.

async function call(method: string, path: string, body: string, role: Role = "operator") {
  const req = Readable.from([Buffer.from(body)]) as Readable & { headers: Record<string, string> };
  req.headers = { "content-type": "application/json" };
  const res = { status: 0, body: "", writeHead(s: number) { res.status = s; return res; }, setHeader() { return res; }, end(c?: string) { if (c) res.body = c; return res; } };
  const handled = await handleJobTriggerRoutes(method, new URL(`http://127.0.0.1${path}`), req as unknown as Args[2], res as unknown as Args[3], {} as Args[4], role);
  return { handled, status: res.status };
}

function hookOfNewAgent(): string {
  const agent = personal.createPersonalAgent({ name: "Hooked", job: "React to the shop.", chatId: "chat-hooked" });
  const updated = personal.updatePersonalAgent(agent.id, { jobs: [{ ...agent.jobs[0], triggers: [{ kind: "webhook" }] }] });
  return updated.jobs[0].triggers![0].id;
}

afterEach(() => { for (const t of AgentTemplateStore.getInstance().list()) if (t.personal) AgentTemplateStore.getInstance().delete(t.id); });

describe("webhook route", () => {
  it("accepts a POST to a job's hook", async () => {
    expect(await call("POST", `/api/hooks/${hookOfNewAgent()}`, '{"order":1}')).toMatchObject({ handled: true, status: 202 });
  });

  it("refuses another method, an agent's role, a body over the cap, and an address no job has", async () => {
    const id = hookOfNewAgent();
    expect((await call("GET", `/api/hooks/${id}`, "")).status).toBe(405);
    expect((await call("POST", `/api/hooks/${id}`, "{}", "agent")).status).toBe(403);
    expect((await call("POST", `/api/hooks/${id}`, "x".repeat(HOOK_BODY_MAX + 1))).status).toBe(413);
    expect((await call("POST", "/api/hooks/hook-00000000000000000000000000000000", "{}")).status).toBe(404);
  });

  it("leaves every other path alone", async () => {
    expect((await call("POST", "/api/hooks/../settings", "{}")).handled).toBe(false);
    expect((await call("POST", "/api/hooks/trg-0000000000000000", "{}")).handled).toBe(false);
  });
});

process.on("exit", () => rmSync(dataDir, { recursive: true, force: true }));
