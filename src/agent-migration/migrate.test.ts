// A user moving in from Hermes Agent or OpenClaw asks the agent to bring
// their data over. These tests build each app's data folder as it is on disk
// and hold the move to what it promises: memory, chats, the user's own skills
// and schedules arrive through their owners; missions arrive switched off;
// keys and sign-ins are never read; a second run changes nothing.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { getRuntimeConfig, setRuntimeConfig } from "../config.js";
import { CronService } from "../cron/cron-service.js";
import type { MemoryIndex } from "../memory/index.js";
import { importedProtocolsDir } from "../protocols/loader.js";
import { deniedInContext } from "../tool-registry.js";
import type { LAXConfig, ToolResult } from "../types.js";
import { findInstalls } from "./locate.js";
import { readHermes } from "./hermes.js";
import { findWorkspace, readOpenClaw } from "./openclaw.js";
import { readJson, readText } from "./read-files.js";
import { createAgentMigrationTool } from "./tool.js";

vi.mock("../memory/extract.js", () => ({
  runExtraction: vi.fn(async () => ({ sessionsAnalyzed: 0, factsExtracted: 0, operations: { add: 0, update: 0, delete: 0, noop: 0 } })),
}));

const require = createRequire(import.meta.url);
const Database = require("better-sqlite3");

const SECRET = "sk-live-DO-NOT-COPY-1234567890";

let tmp: string;
let home: string;
let cron: CronService;
let originalCfg: LAXConfig;
let ingested: Map<string, { source: string; chunks: number }>;
let memory: MemoryIndex;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "lax-agent-migration-"));
  home = join(tmp, "home");
  mkdirSync(home, { recursive: true });
  originalCfg = getRuntimeConfig();
  setRuntimeConfig({ ...originalCfg, workspace: join(tmp, "workspace") } as LAXConfig);
  cron = new CronService(join(tmp, "lax"));
  cron.updateSettings({ enabled: false });
  ingested = new Map();
  const chunkCounts = new Map<string, number>();
  memory = {
    isConversationIngested: (id: string) => ingested.has(id),
    indexChunks: async (chunks: unknown[], path: string) => { chunkCounts.set(path, chunks.length); },
    markConversationIngested: (id: string, _title: string, _time: number, _count: number, source: string) => {
      ingested.set(id, { source, chunks: chunkCounts.get(`import/${source}/${id}`) ?? 0 });
    },
  } as unknown as MemoryIndex;
});
afterEach(() => {
  cron.stop();
  setRuntimeConfig(originalCfg);
  rmSync(tmp, { recursive: true, force: true });
});

function put(root: string, rel: string, text: string): void {
  const path = join(root, ...rel.split("/"));
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

const skillMd = (name: string) => `---\nname: ${name}\ndescription: ${name} skill\n---\n# ${name}\nSteps.\n`;

function hermesHome(): string {
  const root = join(home, ".hermes");
  put(root, "config.yaml", "model: x\n");
  put(root, ".env", `OPENROUTER_API_KEY=${SECRET}\n`);
  put(root, "auth.json", JSON.stringify({ token: SECRET }));
  put(root, "SOUL.md", "You are a terse assistant.");
  put(root, "memories/MEMORY.md", "The repo lives at ~/code/shop\n§\nDeploys go through the staging box first");
  put(root, "memories/USER.md", "Prefers metric units\n§\nWorks nights");
  put(root, "skills/.bundled_manifest", "apple-notes:abc123\ngithub:def456\n");
  put(root, "skills/apple/apple-notes/SKILL.md", skillMd("apple-notes"));
  put(root, "skills/github/SKILL.md", skillMd("github"));
  put(root, "skills/productivity/meal-plan/SKILL.md", skillMd("meal-plan"));
  put(root, "skills/productivity/meal-plan/scripts/shop.py", "print('eggs')");
  put(root, "cron/jobs.json", JSON.stringify({ jobs: [
    { id: "j1", name: "Morning brief", prompt: "Summarize my inbox", schedule: { kind: "cron", expr: "0 8 * * *" }, enabled: true },
    { id: "j2", name: "Backup", script: "backup.sh", no_agent: true, schedule: { kind: "cron", expr: "0 3 * * *" } },
  ] }));
  mkdirSync(join(root, "profiles", "coder"), { recursive: true });
  const db = new Database(join(root, "state.db"));
  db.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT NOT NULL, started_at REAL NOT NULL, title TEXT);
    CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT, timestamp REAL NOT NULL);
  `);
  db.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?)").run("s1", "cli", 1769900000, "Trip planning");
  db.prepare("INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)").run("s1", "user", "Plan a week in Lisbon", 1769900001);
  db.prepare("INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)").run("s1", "assistant", "Day one: Alfama.", 1769900002);
  db.close();
  return root;
}

const said = (role: string, text: string) => JSON.stringify({ type: "message", id: text, parentId: null, timestamp: "2026-03-01T10:00:00.000Z", message: { role, content: text } });

function openClawHome(): string {
  const root = join(home, ".openclaw");
  put(root, "openclaw.json", `{\n  // comments are allowed here\n  agents: { defaults: { workspace: "~/claw-space" } },\n  models: { providers: { x: { apiKey: "${SECRET}" } } },\n}\n`);
  put(root, ".env", `ANTHROPIC_API_KEY=${SECRET}\n`);
  put(root, "credentials/telegram.json", JSON.stringify({ botToken: SECRET }));
  const ws = join(home, "claw-space");
  put(ws, "SOUL.md", "Be warm and brief.");
  put(ws, "IDENTITY.md", "Name: Pinch");
  put(ws, "AGENTS.md", "Operating rules for the other app.");
  put(ws, "USER.md", "# About\nLives in Porto.");
  put(ws, "MEMORY.md", "# Projects\nThe shop relaunch is in May.\n\n# People\nAna is the accountant.");
  put(ws, "memory/2026-03-01.md", "Talked through the shop relaunch plan.");
  put(ws, "memory/notes.txt", "not a daily note");
  put(ws, "skills/invoices/SKILL.md", skillMd("invoices"));
  put(root, "skills/invoices/SKILL.md", skillMd("invoices"));
  put(root, "skills/recipes/SKILL.md", skillMd("recipes"));
  put(root, "agents/main/sessions/s1.jsonl", [JSON.stringify({ type: "session", id: "s1", timestamp: "2026-03-01T10:00:00.000Z" }), said("user", "What should I cook?"), said("assistant", "Try a caldo verde.")].join("\n"));
  put(root, "agents/main/session-sqlite-import-archive/s1.jsonl", [JSON.stringify({ type: "session", id: "s1", timestamp: "2026-03-01T10:00:00.000Z" }), said("user", "What should I cook?"), said("assistant", "Try a caldo verde.")].join("\n"));
  put(root, "agents/main/sessions/sessions.json", JSON.stringify({ "agent:main:main": { sessionId: "s1" } }));
  put(root, "cron/jobs.json", JSON.stringify({ version: 1, jobs: [
    { id: "c1", name: "Weekly review", enabled: true, schedule: { kind: "cron", expr: "0 17 * * 5", tz: "Europe/Lisbon" }, payload: { kind: "agentTurn", message: "Write my weekly review" } },
  ] }));
  mkdirSync(join(root, "state"), { recursive: true });
  const db = new Database(join(root, "state", "openclaw.sqlite"));
  db.exec("CREATE TABLE cron_jobs (store_key TEXT, job_id TEXT, name TEXT, job_json TEXT)");
  db.prepare("INSERT INTO cron_jobs VALUES (?, ?, ?, ?)").run("k", "c2", "Water plants", JSON.stringify({ id: "c2", name: "Water plants", schedule: { kind: "every", everyMs: 172_800_000 }, payload: { kind: "systemEvent", text: "Remind me to water the plants" } }));
  db.close();
  return root;
}

const tool = () => createAgentMigrationTool(memory, cron);
const call = (args: Record<string, unknown>): Promise<ToolResult> => tool().execute(args);

describe("reading a Hermes Agent folder", () => {
  it("takes notes, chats, the user's own skills and prompt jobs, and leaves the app's own skills behind", () => {
    const b = readHermes(hermesHome());
    expect(b.memoryDocs.map((d) => [d.title, d.messages.map((m) => m.content)])).toEqual([
      ["Hermes Agent notes (MEMORY.md)", ["The repo lives at ~/code/shop", "Deploys go through the staging box first"]],
      ["Hermes Agent user profile (USER.md)", ["Prefers metric units", "Works nights"]],
    ]);
    expect(b.chats.map((c) => [c.id, c.title, c.messages.length])).toEqual([["hermes-s1", "Trip planning", 2]]);
    expect(b.skills.map((s) => s.dir)).toEqual([join(b.root, "skills", "productivity", "meal-plan")]);
    expect(b.bundledSkills).toBe(2);
    expect(b.jobs).toEqual([{ name: "Morning brief", schedule: "0 8 * * *", prompt: "Summarize my inbox" }]);
    expect(b.profile.map((p) => p.label)).toEqual(["its personality (SOUL.md)", "what it knew about the user (USER.md)"]);
    expect(b.skipped.map((s) => s.what)).toEqual(['scheduled job "Backup"', "1 other profile (coder)"]);
  });
});

describe("reading an OpenClaw folder", () => {
  it("finds the workspace the config names, even when the config is not plain JSON", () => {
    expect(findWorkspace(openClawHome(), home)).toMatch(/claw-space$/);
  });

  it("ignores a configured workspace outside the user's home folder", () => {
    const root = join(home, ".openclaw");
    const outside = join(tmp, "elsewhere");
    put(outside, "MEMORY.md", "# Not yours\nOutside the home folder.");
    put(root, "openclaw.json", JSON.stringify({ agents: { defaults: { workspace: outside } } }));
    expect(findWorkspace(root, home)).toBeNull();
    put(root, "workspace/MEMORY.md", "# Notes\nInside the data folder.");
    expect(findWorkspace(root, home)).toBe(join(root, "workspace"));
  });

  it("takes notes, daily notes, chats once, skills in the app's own order, and jobs from both stores", () => {
    const b = readOpenClaw(openClawHome(), home);
    expect(b.memoryDocs.map((d) => [d.title, d.messages.length])).toEqual([
      ["OpenClaw notes (MEMORY.md)", 2],
      ["OpenClaw user profile (USER.md)", 1],
      ["OpenClaw daily note 2026-03-01", 1],
    ]);
    expect(b.memoryDocs[2].createTime).toBe(Date.parse("2026-03-01"));
    expect(b.chats.map((c) => c.id)).toEqual(["openclaw-s1"]);
    expect(b.skills.map((s) => s.origin)).toEqual(["workspace skills", "managed skills", "managed skills"]);
    expect(b.jobs).toEqual([
      { name: "Water plants", schedule: "48h", prompt: "Remind me to water the plants" },
      { name: "Weekly review", schedule: "0 17 * * 5", prompt: "Write my weekly review", tz: "Europe/Lisbon" },
    ]);
    expect(b.profile.map((p) => p.label)).toEqual(["its personality (SOUL.md)", "its identity (IDENTITY.md)", "what it knew about the user (USER.md)"]);
    expect(b.skipped).toEqual([{ what: "workspace instruction files (AGENTS.md)", reason: "they tell OpenClaw how to run; Agent X has its own rules" }]);
  });
});

describe("key and sign-in files", () => {
  it("are refused by the file reader itself, whatever asks for them", () => {
    const root = hermesHome();
    const claw = openClawHome();
    expect(readText(join(root, "config.yaml"))).toBe("model: x\n");
    for (const path of [join(root, ".env"), join(root, "auth.json"), join(claw, ".env"), join(claw, "credentials", "telegram.json")]) {
      expect(existsSync(path), path).toBe(true);
      expect(readText(path), path).toBeNull();
      expect(readJson(path), path).toBeNull();
    }
  });

  it("other agents' workspaces are named as left behind", () => {
    const root = openClawHome();
    mkdirSync(join(root, "workspace-research"), { recursive: true });
    expect(readOpenClaw(root, home).skipped.map((s) => s.what)).toContain("1 other agent workspace (workspace-research)");
  });
});

describe("finding an install", () => {
  it("uses the app's own override variable before its default folder, and reports nothing when neither is there", () => {
    const custom = join(tmp, "custom-hermes");
    put(custom, "config.yaml", "model: x\n");
    expect(findInstalls("hermes", undefined, { HERMES_HOME: custom }, home)).toEqual([{ agent: "hermes", root: custom }]);
    expect(findInstalls(undefined, undefined, {}, home)).toEqual([]);
    hermesHome();
    expect(findInstalls(undefined, undefined, {}, home)).toEqual([{ agent: "hermes", root: join(home, ".hermes") }]);
  });

  it("a folder the user names is read as whichever app's layout it has", () => {
    const root = openClawHome();
    expect(findInstalls(undefined, root, {}, home)).toEqual([{ agent: "openclaw", root }]);
    expect(findInstalls(undefined, join(tmp, "workspace"), {}, home)).toEqual([]);
  });
});

describe("migrate_agent", () => {
  it("discover lists what would come over and writes nothing", async () => {
    const root = hermesHome();
    const r = await call({ action: "discover", source: "hermes", path: root });
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain("Memory: 2 files (4 notes)");
    expect(r.content).toContain("Past chats: 1 conversation");
    expect(r.content).toContain("Skills: 1 (meal-plan)");
    expect(r.content).toContain("2 skills that ship with Hermes Agent itself");
    expect(r.content).toContain('"Morning brief" 0 8 * * *');
    expect(r.content).toContain('scheduled job "Backup": it runs a script, not a prompt');
    expect(ingested.size).toBe(0);
    expect(cron.list()).toEqual([]);
    expect(existsSync(importedProtocolsDir())).toBe(false);
  });

  it("import brings each part in through its owner, with missions switched off", async () => {
    const root = hermesHome();
    const r = await call({ action: "import", source: "hermes", path: root });
    expect(r.isError).toBeFalsy();

    expect([...ingested.entries()].map(([id, v]) => [id.replace(/-[0-9a-f]{12}$/, ""), v.source, v.chunks])).toEqual([
      ["hermes-notes-notes_MEMORY.md_", "hermes", 2],
      ["hermes-notes-user_profile_USER.md_", "hermes", 2],
      ["hermes-s1", "hermes", 1],
    ]);
    expect(readFileSync(join(importedProtocolsDir(), "meal-plan", "scripts", "shop.py"), "utf-8")).toBe("print('eggs')");
    expect(existsSync(join(importedProtocolsDir(), "github"))).toBe(false);
    expect(cron.list().map((j) => [j.name, j.schedule, j.prompt, j.enabled])).toEqual([["Morning brief", "0 8 * * *", "Summarize my inbox", false]]);

    expect(r.content).toContain("Scheduled jobs: 1 (Morning brief)");
    expect(r.content).toContain("They are switched off");
    expect(r.content).toContain('memory_forget_imports with source "hermes"');
    // The personality file is shown for the user to decide on, as outside content.
    expect(r.content).toContain("You are a terse assistant.");
    expect(r.content).toMatch(/EXTERNAL|UNTRUSTED/i);
  });

  it("never carries a key or sign-in into what the agent reads or what is stored", async () => {
    const hermes = await call({ action: "import", source: "hermes", path: hermesHome() });
    const claw = await call({ action: "import", source: "openclaw", path: openClawHome() });
    for (const r of [hermes, claw]) expect(r.content).not.toContain(SECRET);
    expect(JSON.stringify(cron.list())).not.toContain(SECRET);
  });

  it("a second import changes nothing and says so", async () => {
    const root = hermesHome();
    await call({ action: "import", source: "hermes", path: root });
    const before = { ingested: ingested.size, jobs: cron.list().length };
    const again = await call({ action: "import", source: "hermes", path: root });
    expect({ ingested: ingested.size, jobs: cron.list().length }).toEqual(before);
    expect(again.content).toContain("3 were already imported");
    expect(again.content).toContain('scheduled job "Morning brief": a mission with that name already exists here');
  });

  it("`only` brings over just the parts asked for", async () => {
    await call({ action: "import", source: "openclaw", path: openClawHome(), only: ["skills"] });
    expect(ingested.size).toBe(0);
    expect(cron.list()).toEqual([]);
    expect(existsSync(join(importedProtocolsDir(), "invoices"))).toBe(true);
    expect(existsSync(join(importedProtocolsDir(), "recipes"))).toBe(true);
  });

  it("an OpenClaw import creates its missions switched off, with their timezone", async () => {
    await call({ action: "import", source: "openclaw", path: openClawHome(), only: ["schedules"] });
    expect(cron.list().map((j) => [j.name, j.schedule, j.tz, j.enabled])).toEqual([
      ["Water plants", "48h", undefined, false],
      ["Weekly review", "0 17 * * 5", "Europe/Lisbon", false],
    ]);
  });

  it("a mission created the usual way is still switched on", () => {
    expect(cron.create("mine", "1h", "do it").enabled).toBe(true);
  });

  it("answers plainly when nothing is there, and refuses what it does not know", async () => {
    const none = await call({ action: "discover", source: "hermes", path: join(tmp, "workspace") });
    expect(none.isError).toBeFalsy();
    expect(none.content).toMatch(/does not look like a Hermes Agent data folder/);
    expect((await call({ action: "import", source: "cursor" })).content).toMatch(/Unknown source "cursor"/);
    expect((await call({ action: "copy", source: "hermes" })).content).toMatch(/Unknown action "copy"/);
    expect((await call({ action: "import", source: "hermes", only: ["passwords"] })).content).toMatch(/only takes memories, chats, skills, schedules/);
  });

  it("accepts the names people use for the two apps", async () => {
    const root = openClawHome();
    for (const source of ["OpenClaw", "open-claw", "clawdbot"]) {
      expect((await call({ action: "discover", source, path: root })).content).toContain("OpenClaw data found");
    }
  });

  it("is not something a scheduled job can run", () => {
    expect(deniedInContext("migrate_agent", "cron")).toMatch(/scheduled job/);
    expect(deniedInContext("migrate_agent", "local")).toBeUndefined();
  });

  it("reads on the approval card as what it brings over and from where", () => {
    expect(tool().describeCall?.({ action: "import", source: "hermes" })).toBe("Import memories, chats, skills and schedules from Hermes Agent");
    expect(tool().describeCall?.({ action: "discover", only: ["skills"] })).toBe("Look at skills from another agent app");
  });
});
