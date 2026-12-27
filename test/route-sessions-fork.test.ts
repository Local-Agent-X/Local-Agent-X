/**
 * POST /api/sessions/fork — a fork copies the transcript up to a message; with
 * mode "code" it is a code session in the source's project folder, which is
 * how a chat continues as coding work (a session's mode is fixed at creation,
 * src/session/mode.ts).
 */
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { handleSessionRoutes } from "../src/routes/sessions.js";
import type { ServerContext } from "../src/server-context.js";
import type { Session } from "../src/types.js";
import { mockJsonRequest, mockResponse } from "./helpers/http-mocks.js";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { getRuntimeConfig, setRuntimeConfig } from "../src/config.js";
import { getLaxDir } from "../src/lax-data-dir.js";
import { SecurityLayer, type FileAccessMode } from "../src/security/layer/index.js";

/** What the chat's running turn has recorded; undefined when none is running. */
const live = vi.hoisted(() => ({ rows: undefined as unknown[] | undefined }));
vi.mock("../src/canonical-loop/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/canonical-loop/index.js")>()),
  liveConversationOf: () => live.rows,
}));

function makeCtx(source: Session) {
  const saved: Session[] = [];
  const ctx = {
    flushSession: vi.fn(async () => {}),
    getOrCreateSession: vi.fn(() => source),
    saveSession: vi.fn((s: Session) => { saved.push(s); }),
  } as unknown as ServerContext;
  return { ctx, saved };
}

const source: Session = {
  id: "chat-abc123", title: "recipes", projectId: "proj-1",
  messages: [
    { role: "user", content: "build the recipe library" },
    { role: "assistant", content: "on it" },
    { role: "user", content: "now the seed script" },
  ],
  createdAt: 1, updatedAt: 2,
};

async function fork(body: Record<string, unknown>) {
  const { ctx, saved } = makeCtx(source);
  const cap = mockResponse();
  const handled = await handleSessionRoutes("POST", new URL("http://test/api/sessions/fork"), mockJsonRequest(body), cap.res, ctx, "user");
  expect(handled).toBe(true);
  return { status: cap.status, body: JSON.parse(cap.body), saved };
}

describe("POST /api/sessions/fork", () => {
  it("a plain fork stays a chat, carrying the project", async () => {
    const { status, body, saved } = await fork({ sessionId: source.id, atIndex: 2 });
    expect(status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.mode).toBe("chat");
    expect(saved).toHaveLength(1);
    expect(saved[0].mode).toBeUndefined();
    expect(saved[0].projectId).toBe("proj-1");
    expect(saved[0].title).toBe("Fork: recipes");
    expect(saved[0].messages).toHaveLength(3);
    expect(saved[0].forkedFrom).toBe(source.id);
  });

  it("mode \"code\" makes the fork a code session in the source's project", async () => {
    const { body, saved } = await fork({ sessionId: source.id, atIndex: 2, mode: "code" });
    expect(body.mode).toBe("code");
    expect(body.projectId).toBe("proj-1");
    expect(saved[0].mode).toBe("code");
    expect(saved[0].projectId).toBe("proj-1");
    expect(saved[0].title).toBe("Code: recipes");
    expect(saved[0].messages).toEqual(source.messages);
  });

  it("an unknown mode is ignored, not stored", async () => {
    const { saved } = await fork({ sessionId: source.id, atIndex: 1, mode: "turbo" });
    expect(saved[0].mode).toBeUndefined();
    expect(saved[0].messages).toHaveLength(2);
  });
});

/** `from` with the agent's code_handoff call on record, as its turn stored it. */
function offering(folder: string, brief: string, from: Session = source): Session {
  const call = { id: "h1", type: "function" as const, function: { name: "code_handoff", arguments: JSON.stringify({ folder, brief }) } };
  return { ...from, messages: [...from.messages, { role: "assistant", content: "", tool_calls: [call] }] };
}

// A chat that turned into repo work continues in Code mode from the brief the
// agent wrote (code_handoff), on the repo it worked in — not on the whole chat.
describe("POST /api/sessions/fork with a handoff", () => {
  async function forkWithStore(body: Record<string, unknown>, from: Session = source, mode: FileAccessMode = "unrestricted") {
    const created: Array<{ name: string; workspace: string }> = [];
    const { ctx, saved } = makeCtx({ ...from, projectId: undefined });
    (ctx as unknown as { security: unknown }).security = new SecurityLayer(getRuntimeConfig().workspace, mode);
    (ctx as unknown as { projectStore: unknown }).projectStore = {
      list: () => [],
      findByName: () => undefined,
      create: (p: { name: string; workspace: string }) => { created.push(p); return { id: "proj-repo", ...p }; },
    };
    const cap = mockResponse();
    await handleSessionRoutes("POST", new URL("http://test/api/sessions/fork"), mockJsonRequest(body), cap.res, ctx, "user");
    return { status: cap.status, body: JSON.parse(cap.body), saved, created };
  }

  it("opens a code session on the repo's folder, starting from the brief", async () => {
    const repo = mkdtempSync(join(tmpdir(), "lax-handoff-"));
    try {
      mkdirSync(join(repo, "docs", "handoff"), { recursive: true });
      writeFileSync(join(repo, "docs", "handoff", "planner.md"), "# Goal\nWeek grid\n# Left\n1. grocery list");
      const { status, body, saved, created } = await forkWithStore({
        sessionId: source.id, atIndex: 2, mode: "code", handoff: { folder: repo, brief: "docs/handoff/planner.md" },
      }, offering(repo, join(repo, "docs", "handoff", "planner.md")));
      expect(status).toBe(200);
      expect(body.projectId).toBe("proj-repo");
      expect(created[0].workspace).toBe(repo);
      expect(saved[0].mode).toBe("code");
      expect(saved[0].projectId).toBe("proj-repo");
      expect(saved[0].messages).toHaveLength(1);
      expect(saved[0].messages[0].role).toBe("system");
      expect(String(saved[0].messages[0].content)).toContain("# Left\n1. grocery list");
      expect(String(saved[0].messages[0].content)).not.toContain("now the seed script");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("opens the folder that was offered, though the reloaded chat showed its name masked", async () => {
    const root = mkdtempSync(join(tmpdir(), "lax-handoff-"));
    try {
      const repo = join(root, "vercel_dashboard_redesign_2026");
      mkdirSync(repo);
      writeFileSync(join(repo, "plan.md"), "# Left\n1. header");
      const offered = offering(repo, join(repo, "plan.md"));
      for (const handoff of [{ toolCallId: "h1", folder: "verc...[REDACTED]", brief: "p...[REDACTED]" }, { toolCallId: "h1" }]) {
        const { status, body, created } = await forkWithStore({ sessionId: source.id, atIndex: 3, mode: "code", handoff }, offered);
        expect(status).toBe(200);
        expect(created[0].workspace).toBe(repo);
        expect(body.handoffBrief).toBe("plan.md");
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses a brief outside the folder, and a folder that is not there", async () => {
    const repo = mkdtempSync(join(tmpdir(), "lax-handoff-"));
    try {
      for (const [folder, brief] of [[repo, join(repo, "..", "secrets.md")], [join(repo, "nope"), "a.md"]]) {
        const r = await forkWithStore({ sessionId: source.id, atIndex: 2, mode: "code", handoff: { toolCallId: "h1" } }, offering(folder, brief));
        expect(r.status).toBe(409);
        expect(r.saved).toEqual([]);
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  // A paired phone may send this request, so what it names must never be what is read.
  describe("reads only an offer the agent made, and only a file the agent may read", () => {
    const MODES: FileAccessMode[] = ["workspace", "common", "unrestricted"];
    const SECRET = "authToken-in-the-clear";
    const savedConfig = getRuntimeConfig();
    let root: string;
    let workspace: string;

    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), "lax-handoff-reach-"));
      workspace = join(root, "project", "workspace");
      mkdirSync(workspace, { recursive: true });
      setRuntimeConfig({ ...savedConfig, workspace });
      vi.stubEnv("HOME", join(root, "home"));
      vi.stubEnv("USERPROFILE", join(root, "home"));
      vi.stubEnv("LAX_DATA_DIR", join(root, "agent-data"));
    });
    afterEach(() => {
      vi.unstubAllEnvs();
      setRuntimeConfig(savedConfig);
      rmSync(root, { recursive: true, force: true });
    });

    function file(...parts: string[]): string {
      const path = join(root, ...parts);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, SECRET);
      return path;
    }
    const request = (handoff: unknown) => ({ sessionId: source.id, atIndex: 0, mode: "code", handoff });
    async function expectNothingRead(r: Awaited<ReturnType<typeof forkWithStore>>, status: number, label: string) {
      expect({ status: r.status, saved: r.saved, created: r.created }, label).toEqual({ status, saved: [], created: [] });
      expect(JSON.stringify(r.body), label).not.toContain(SECRET);
    }
    /** The offer on record, asked for by its call and by its own words. */
    async function expectOfferRefused(folder: string, brief: string, mode: FileAccessMode) {
      for (const handoff of [{ toolCallId: "h1" }, { folder, brief: brief.slice(folder.length + 1).replace(/\\/g, "/") }]) {
        await expectNothingRead(await forkWithStore(request(handoff), offering(folder, brief), mode), 400, `${mode} ${brief}`);
      }
    }

    it("refuses a file the request names that no offer in the chat does, wherever it is", async () => {
      for (const path of [file("agent-data", "config.json"), file("home", ".ssh", "config"), file("outside", "diary.txt"), file("project", "workspace", "plan.md")]) {
        for (const mode of MODES) {
          for (const toolCallId of [undefined, "made-up"]) {
            const r = await forkWithStore(request({ folder: dirname(path), brief: path.slice(dirname(path).length + 1), toolCallId }), source, mode);
            await expectNothingRead(r, 409, `${mode} ${path}`);
          }
        }
      }
    });

    it("never reads another file beside an offered one", async () => {
      const plan = file("project", "workspace", "repo", "plan.md");
      file("project", "workspace", "repo", "diary.txt");
      const r = await forkWithStore(request({ folder: dirname(plan), brief: "diary.txt" }), offering(dirname(plan), plan));
      await expectNothingRead(r, 409, "diary.txt");
    });

    it("refuses an offer of the app's own data, in every File Access mode", async () => {
      expect(getLaxDir()).toBe(join(root, "agent-data"));
      for (const path of [file("agent-data", "config.json"), file("agent-data", "sessions", "chat.jsonl")]) {
        for (const mode of MODES) await expectOfferRefused(dirname(path), path, mode);
      }
    });

    it("refuses it though the workspace is the app's data folder, or holds it", async () => {
      const path = file("agent-data", "config.json");
      for (const around of [dirname(path), root]) {
        setRuntimeConfig({ ...savedConfig, workspace: around });
        for (const mode of MODES) await expectOfferRefused(dirname(path), path, mode);
      }
    });

    it("refuses an offer of a credential file, in every File Access mode", async () => {
      for (const path of [file("project", "workspace", ".ssh", "config"), file("project", "workspace", "repo", ".env"), file("project", "workspace", "repo", "audit-key")]) {
        for (const mode of MODES) await expectOfferRefused(dirname(path), path, mode);
      }
    });

    it("follows the File Access setting", async () => {
      const outside = file("outside", "plan.md");
      const documents = file("home", "Documents", "plan.md");
      const inside = file("project", "workspace", "repo", "plan.md");
      const reads: Record<FileAccessMode, string[]> = { workspace: [inside], common: [inside, documents], unrestricted: [inside, documents, outside] };
      for (const mode of MODES) {
        for (const path of [inside, documents, outside]) {
          if (!reads[mode].includes(path)) { await expectOfferRefused(dirname(path), path, mode); continue; }
          const r = await forkWithStore(request({ toolCallId: "h1" }), offering(dirname(path), path), mode);
          expect(r.status, `${mode} ${path}`).toBe(200);
          expect(String(r.saved[0].messages[0].content)).toContain(SECRET);
        }
      }
    });

    it("judges a link by where it leads", async () => {
      const outside = file("outside", "plan.md");
      const data = file("agent-data", "config.json");
      const repo = dirname(file("project", "workspace", "repo", "own.md"));
      symlinkSync(dirname(outside), join(repo, "docs"), "junction");
      symlinkSync(dirname(data), join(repo, "data"), "junction");
      await expectOfferRefused(repo, join(repo, "docs", "plan.md"), "workspace");
      for (const mode of MODES) await expectOfferRefused(repo, join(repo, "data", "config.json"), mode);
    });

    it("reads the offer of a turn that is still running", async () => {
      const plan = file("project", "workspace", "repo", "plan.md");
      live.rows = offering(dirname(plan), plan).messages;
      try {
        expect((await forkWithStore(request({ toolCallId: "h1" }))).status).toBe(200);
      } finally {
        live.rows = undefined;
      }
    });
  });
});
