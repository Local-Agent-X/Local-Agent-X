import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleCronRoutes } from "../cron.js";
import type { ServerContext } from "../../../server-context.js";

type Args = Parameters<typeof handleCronRoutes>;

const agency = vi.hoisted(() => ({ getInstance: vi.fn() }));
vi.mock("../../../agency/handler.js", () => ({ Handler: { getInstance: agency.getInstance } }));

const JOB = { id: "job1", name: "Nightly Scan!" };
let root = "";
let reportDir = "";
let mirrorDir = "";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "cron-reports-"));
  reportDir = join(root, "cron", "reports", JOB.id);
  mirrorDir = join(root, "ws", "missions", "nightly-scan");
  mkdirSync(reportDir, { recursive: true });
  mkdirSync(mirrorDir, { recursive: true });
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

async function call(method: string, path: string) {
  const res = {
    status: 0,
    type: "",
    body: "",
    setHeader() { return res; },
    writeHead(status: number, headers?: Record<string, string>) { res.status = status; res.type = headers?.["Content-Type"] ?? ""; return res; },
    end(chunk?: string) { if (chunk) res.body = chunk; return res; },
  };
  const ctx = {
    dataDir: root,
    config: { workspace: join(root, "ws") },
    cronService: {
      get: (id: string) => (id === JOB.id ? JOB : undefined),
      isRunning: () => true,
      list: () => [JOB],
      getSettings: () => ({}),
      getNextRunAt: () => "2026-01-01T00:00:00.000Z",
    },
  } as unknown as ServerContext;
  const handled = await handleCronRoutes(method, new URL(`http://127.0.0.1${path}`), { headers: {} } as unknown as Args[2], res as unknown as Args[3], ctx, "operator");
  return { handled, status: res.status, type: res.type, body: res.body };
}

describe("a mission's reports", () => {
  it("lists the markdown files newest name first, and none for a job without a folder", async () => {
    for (const f of ["a.md", "b.md", "c.txt"]) writeFileSync(join(reportDir, f), f);
    expect(JSON.parse((await call("GET", "/api/cron/job1/reports")).body)).toEqual({
      reports: [{ name: "b.md", path: "/api/cron/job1/reports/b.md" }, { name: "a.md", path: "/api/cron/job1/reports/a.md" }],
    });
    expect(JSON.parse((await call("GET", "/api/cron/other/reports")).body)).toEqual({ reports: [] });
  });

  it("reads one, refuses an odd name, and says when it is missing", async () => {
    writeFileSync(join(reportDir, "a.md"), "hello");
    expect(JSON.parse((await call("GET", "/api/cron/job1/reports/a.md")).body)).toEqual({ content: "hello" });
    expect((await call("GET", "/api/cron/job1/reports/a.b.md")).status).toBe(400);
    expect((await call("GET", "/api/cron/job1/reports/gone.md")).status).toBe(404);
  });

  it("opens the most recently written one as an escaped page", async () => {
    expect(await call("GET", "/api/cron/job1/reports/latest")).toMatchObject({ handled: true, status: 404, type: "text/html; charset=utf-8" });
    writeFileSync(join(reportDir, "z-old.md"), "old");
    utimesSync(join(reportDir, "z-old.md"), 1000, 1000);
    writeFileSync(join(reportDir, "a-new.md"), "# Title\n\n**bold** `x` <script>");
    const page = await call("GET", "/api/cron/job1/reports/latest");
    expect(page).toMatchObject({ status: 200, type: "text/html; charset=utf-8" });
    expect(page.body).toContain("<title>a-new.md</title>");
    expect(page.body).toContain("<body><p><h1>Title</h1></p><p><strong>bold</strong> <code>x</code> &lt;script&gt;</p>");
  });

  it("deletes a report and its workspace copy", async () => {
    for (const dir of [reportDir, mirrorDir]) writeFileSync(join(dir, "a.md"), "x");
    expect(JSON.parse((await call("DELETE", "/api/cron/job1/reports/a.md")).body)).toEqual({ ok: true, deleted: 2 });
    expect(existsSync(join(reportDir, "a.md")) || existsSync(join(mirrorDir, "a.md"))).toBe(false);
    expect((await call("DELETE", "/api/cron/job1/reports/a.b.md")).status).toBe(400);
  });
});

describe("a mission's live status", () => {
  it("names the sub-agents its runs started, with their last five tools, and no one else's", async () => {
    const agent = (id: string, parentSessionId: string) => ({
      id, name: id, role: "r", status: "running", tokensUsed: 3, startedAt: Date.now(), parentSessionId,
      output: ["text", ...[1, 2, 3, 4, 5, 6].map((n) => `[tool] t${n}...`)],
    });
    agency.getInstance.mockReturnValue({ agents: new Map([["mine", agent("mine", "cron-job1-1")], ["theirs", agent("theirs", "cron-job2-1")]]) });
    const body = JSON.parse((await call("GET", "/api/cron/job1/status")).body);
    expect(body).toMatchObject({ running: true, job: JOB, nextRunAt: "2026-01-01T00:00:00.000Z" });
    expect(body.subAgents).toHaveLength(1);
    expect(body.subAgents[0]).toMatchObject({ id: "mine", tokensUsed: 3, recentTools: ["t2", "t3", "t4", "t5", "t6"] });
  });

  it("still answers when the agents cannot be read, and 404s an unknown mission", async () => {
    agency.getInstance.mockImplementation(() => { throw new Error("down"); });
    expect(JSON.parse((await call("GET", "/api/cron/job1/status")).body)).toMatchObject({ running: true, subAgents: [] });
    expect((await call("GET", "/api/cron/nope/status")).status).toBe(404);
  });
});

it("a path none of the mission routes own is left to the next handler", async () => {
  expect((await call("GET", "/api/cron/job1/unknown")).handled).toBe(false);
});

describe("what a mission's last run said", () => {
  const KEY = "ghp_" + "a1B2".repeat(10);

  it("is masked in the list, the status and its reports; what the page edits is not", async () => {
    Object.assign(JOB, { prompt: `use ${KEY}`, lastResult: `result ${KEY}`, lastErrorMessage: `failed ${KEY}` });
    agency.getInstance.mockReturnValue({ getAgentStatus: () => [] });
    writeFileSync(join(reportDir, "2026-01-01.md"), `# Report\n${KEY}\n`);
    try {
      for (const path of ["/api/cron", `/api/cron/${JOB.id}/status`]) {
        const body = JSON.parse((await call("GET", path)).body);
        const job = body.job ?? body.missions[0];
        expect(job.lastResult, path).toMatch(/^result ghp_/);
        expect(job.lastResult + job.lastErrorMessage, path).not.toContain(KEY);
        expect(job.prompt, path).toBe(`use ${KEY}`);
      }
      for (const path of ["2026-01-01.md", "latest"]) {
        const { status, body } = await call("GET", `/api/cron/${JOB.id}/reports/${path}`);
        expect(status).toBe(200);
        expect(body).toContain("Report");
        expect(body).not.toContain(KEY);
      }
    } finally {
      for (const key of ["prompt", "lastResult", "lastErrorMessage"]) delete (JOB as Record<string, unknown>)[key];
    }
  });
});
