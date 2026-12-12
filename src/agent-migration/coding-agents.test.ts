// A user coming over from Claude Code or OpenAI Codex asks the agent to bring
// their history along. These tests build each app's data folder as it is on
// disk and hold the move to what it promises: memory notes one per note, each
// session once under its own id (again in place when it grew), the person's
// skills but not the app's, instructions shown rather than applied, workers'
// threads and keys left behind; and the chat apps that keep history on their
// servers get a plain answer instead of an attempt.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { getRuntimeConfig, setRuntimeConfig } from "../config.js";
import { CronService } from "../cron/cron-service.js";
import type { MemoryIndex } from "../memory/index.js";
import type { LAXConfig, ToolResult } from "../types.js";
import { readClaudeCode } from "./claude-code.js";
import { readCodex } from "./codex.js";
import { findInstalls } from "./locate.js";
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
/** Imported conversation id → message count, as the ingest log keeps it. */
let ingested: Map<string, number>;
let memory: MemoryIndex;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "lax-coding-migration-"));
  home = join(tmp, "home");
  mkdirSync(home, { recursive: true });
  originalCfg = getRuntimeConfig();
  setRuntimeConfig({ ...originalCfg, workspace: join(tmp, "workspace") } as LAXConfig);
  cron = new CronService(join(tmp, "lax"));
  cron.updateSettings({ enabled: false });
  ingested = new Map();
  memory = {
    isConversationIngested: (id: string, count?: number) => ingested.has(id) && (count === undefined || ingested.get(id)! >= count),
    indexChunks: async () => {},
    markConversationIngested: (id: string, _t: string, _c: number, count: number) => { ingested.set(id, count); },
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
const jsonl = (...records: object[]) => records.map((r) => JSON.stringify(r)).join("\n") + "\n";
const said = (sessionId: string, user: string, reply: string) => [
  { type: "user", sessionId, message: { content: user } },
  { type: "assistant", sessionId, message: { content: [{ type: "text", text: reply }] } },
];

function claudeHome(): string {
  const root = join(home, ".claude");
  put(root, ".credentials.json", JSON.stringify({ token: SECRET }));
  put(root, "CLAUDE.md", "# Rules\nAlways run the tests.\n");
  put(root, "projects/C--work-app/memory/MEMORY.md", "- [Tabs](tabs.md) — tabs not spaces\n");
  put(root, "projects/C--work-app/memory/tabs.md", "---\nname: tabs-not-spaces\ndescription: indent with tabs\nmetadata:\n  type: feedback\n---\n\nThe user wants tabs.\n");
  put(root, "projects/C--work-app/memory/deploy.md", "Deploys go out on Fridays.\n");
  put(root, "projects/C--work-app/aaaa-1111.jsonl", jsonl({ type: "queue-operation" }, ...said("aaaa-1111", "set up CI", "CI is set up.")));
  put(root, "projects/C--work-app/aaaa-1111/subagents/agent-x.jsonl", jsonl(...said("aaaa-1111", "worker task", "worker reply")));
  put(root, "projects/C--work-app/agent-old.jsonl", jsonl(...said("old-agent", "sidechain", "reply")));
  put(root, "projects/C--other/bbbb-2222.jsonl", jsonl(...said("bbbb-2222", "rename the repo", "Renamed.")));
  put(root, "skills/release-notes/SKILL.md", "---\nname: release-notes\ndescription: notes\n---\n# release-notes\n");
  return root;
}

function codexHome(): string {
  const root = join(home, ".codex");
  put(root, "config.toml", "model = 'x'\n");
  put(root, "auth.json", JSON.stringify({ OPENAI_API_KEY: SECRET }));
  put(root, "AGENTS.md", "Prefer small diffs.\n");
  put(root, "skills/.system/imagegen/SKILL.md", "---\nname: imagegen\ndescription: x\n---\n");
  put(root, "skills/triage/SKILL.md", "---\nname: triage\ndescription: x\n---\n");
  put(root, "memories/memory_summary.md", "# Projects\nThe user ships a desktop app.\n");
  const rolloutOfT3 = join(root, "sessions", "2026", "07", "01", "rollout-t3.jsonl");
  put(root, "sessions/2026/07/01/rollout-t3.jsonl", jsonl(
    { type: "session_meta", payload: { id: "t3", source: "exec" } },
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "bump the version" }] } },
    { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Bumped to 2.0." }] } },
  ));
  put(root, "sessions/2026/06/01/rollout-old.jsonl", jsonl(
    { type: "session_meta", payload: { id: "t-old" } },
    { type: "event_msg", payload: { type: "user_message", message: "what is in this folder" } },
    { type: "event_msg", payload: { type: "agent_message", message: "Two files." } },
  ));
  const state = new Database(join(root, "state_5.sqlite"));
  state.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT, rollout_path TEXT, source TEXT)");
  const thread = state.prepare("INSERT INTO threads VALUES (?, ?, ?, ?)");
  thread.run("t1", "Speed up the build", join(root, "gone.jsonl"), "vscode");
  thread.run("t2", "guardian review", join(root, "gone2.jsonl"), '{"subagent":{"other":"guardian"}}');
  thread.run("t3", "Bump version", rolloutOfT3, "exec");
  thread.run("t4", "copied from Claude Code", join(root, "gone4.jsonl"), "vscode");
  put(root, "external_agent_session_imports.json", JSON.stringify({ records: [{ source_path: "x.jsonl", imported_thread_id: "t4" }] }));
  state.close();
  const history = new Database(join(root, "thread_history_1.sqlite"));
  history.exec("CREATE TABLE thread_items (thread_id TEXT, rollout_ordinal INTEGER, created_at_ms INTEGER, item_type TEXT, item_json TEXT)");
  const item = history.prepare("INSERT INTO thread_items VALUES (?, ?, ?, ?, ?)");
  item.run("t1", 1, 1, "userMessage", JSON.stringify({ type: "userMessage", content: [{ type: "text", text: "make the build faster" }] }));
  item.run("t1", 2, 2, "commandExecution", JSON.stringify({ type: "commandExecution" }));
  item.run("t1", 3, 3, "agentMessage", JSON.stringify({ type: "agentMessage", phase: "commentary", text: "profiling" }));
  item.run("t1", 4, 4, "agentMessage", JSON.stringify({ type: "agentMessage", phase: "final_answer", text: "Cached the deps." }));
  item.run("t4", 1, 1, "userMessage", JSON.stringify({ type: "userMessage", content: [{ type: "text", text: "a Claude Code session" }] }));
  item.run("t4", 2, 2, "agentMessage", JSON.stringify({ type: "agentMessage", text: "[external_agent_tool_call: Bash]" }));
  item.run("t2", 1, 1, "userMessage", JSON.stringify({ type: "userMessage", content: [{ type: "text", text: "review this" }] }));
  history.close();
  return root;
}

function call(args: Record<string, unknown>): Promise<ToolResult> {
  return createAgentMigrationTool(memory, cron).execute(args) as Promise<ToolResult>;
}

describe("reading a Claude Code folder", () => {
  it("takes each project's notes, each session once, the user's skills, and shows CLAUDE.md", async () => {
    const b = await readClaudeCode(claudeHome());
    expect(b.memoryDocs.map((d) => [d.id, d.messages.map((m) => m.content)])).toEqual([
      ["claude-code-memory-C--work-app", ["Deploys go out on Fridays.", "[feedback] tabs-not-spaces — indent with tabs\n\nThe user wants tabs."]],
    ]);
    expect(b.chats.map((c) => [c.id, c.title]).sort()).toEqual([["claude-code-aaaa-1111", "set up CI"], ["claude-code-bbbb-2222", "rename the repo"]]);
    expect(b.skills.map((s) => s.dir.split(/[\\/]/).pop())).toEqual(["release-notes"]);
    expect(b.profile.map((p) => p.text)).toEqual(["# Rules\nAlways run the tests."]);
    expect(JSON.stringify(b)).not.toContain(SECRET);
  });
});

describe("reading a Codex folder", () => {
  it("takes the person's threads from the history database and rollouts, never a worker's or a copy of another app's, and Codex's own memory", async () => {
    put(home, ".agents/skills/handoff/SKILL.md", "---\nname: handoff\ndescription: x\n---\n");
    const b = await readCodex(codexHome(), home);
    expect(b.chats.map((c) => [c.id, c.title, c.messages.map((m) => m.content)]).sort()).toEqual([
      ["codex-cli-t-old", "what is in this folder", ["what is in this folder", "Two files."]],
      ["codex-cli-t1", "Speed up the build", ["make the build faster", "Cached the deps."]],
      ["codex-cli-t3", "Bump version", ["bump the version", "Bumped to 2.0."]],
    ]);
    expect(b.memoryDocs.flatMap((d) => d.messages.map((m) => m.content))).toEqual(["# Projects\nThe user ships a desktop app."]);
    expect(b.skills.map((s) => s.dir.split(/[\\/]/).pop())).toEqual(["triage", "handoff"]);
    expect(b.bundledSkills).toBe(1);
    expect(b.profile.map((p) => p.text)).toEqual(["Prefer small diffs."]);
    expect(b.skipped.map((s) => s.what)).toEqual(["1 thread Codex copied in from another agent app"]);
    expect(JSON.stringify(b)).not.toContain(SECRET);
  });
});

describe("migrate_agent with coding agents", () => {
  it("finds both apps in their usual folders", () => {
    claudeHome();
    codexHome();
    expect(findInstalls(undefined, undefined, {}, home).map((i) => i.agent)).toEqual(["claude-code", "codex-cli"]);
  });

  it("imports a session once, and again in place after it grew", async () => {
    const root = claudeHome();
    await call({ action: "import", source: "claude-code", path: root, only: ["chats"] });
    expect(ingested.get("claude-code-aaaa-1111")).toBe(2);
    const again = await call({ action: "discover", source: "claude-code", path: root, only: ["chats"] });
    expect(again.content).toContain("Past chats: 0 conversations");

    put(root, "projects/C--work-app/aaaa-1111.jsonl", jsonl(...said("aaaa-1111", "set up CI", "CI is set up."), ...said("aaaa-1111", "add a lint step", "Added.")));
    await call({ action: "import", source: "claude-code", path: root, only: ["chats"] });
    expect(ingested.get("claude-code-aaaa-1111")).toBe(4);
  });

  it("accepts the names people use for the two apps", async () => {
    const claude = claudeHome();
    const codex = codexHome();
    for (const source of ["Claude Code", "claude", "claude-code"]) expect((await call({ action: "discover", source, path: claude })).content).toContain("Claude Code data found");
    for (const source of ["codex", "OpenAI Codex"]) expect((await call({ action: "discover", source, path: codex })).content).toContain("OpenAI Codex data found");
  });

  it("tells the agent where a chat app's history is instead of trying to read it", async () => {
    expect((await call({ action: "discover", source: "ChatGPT desktop" })).content).toMatch(/OpenAI's servers[\s\S]*memory_ingest/);
    expect((await call({ action: "discover", source: "claude desktop" })).content).toMatch(/Anthropic's servers[\s\S]*claude-code/);
    expect((await call({ action: "discover", source: "grok" })).content).toMatch(/cannot read a Grok data export yet/);
  });
});
