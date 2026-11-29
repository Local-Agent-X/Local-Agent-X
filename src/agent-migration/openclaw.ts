/**
 * An OpenClaw data folder, read by its own layout. The agent's files live in
 * a workspace (`MEMORY.md`, `USER.md`, `memory/YYYY-MM-DD.md`, `SOUL.md`,
 * `IDENTITY.md`, `skills/`), by default inside the data folder. Chats and
 * scheduled jobs are in databases on current installs and in JSON files on
 * older ones; both are read, and a chat found in both counts once.
 */
import { join, resolve } from "node:path";
import { parseExportFile, type ParsedConversation } from "../conversation/parsers.js";
import { parseSQLiteFile } from "../conversation/parsers-sqlite.js";
import { findSkillFolders } from "../protocols/skills-install-local.js";
import { confineToDir } from "../security/layer/index.js";
import { isDir, isFile, listDirs, listFiles, notesConversation, readJson, readRows, readText } from "./read-files.js";
import { openClawJob, sortJobs } from "./schedules.js";
import { emptyBundle, type MigrationBundle } from "./types.js";

const CONFIG_NAMES = ["openclaw.json", "clawdbot.json", "moltbot.json"];
const WORKSPACE_MARKERS = ["MEMORY.md", "SOUL.md", "AGENTS.md", "USER.md"];
/** Workspace files that tell the other app how to run; they are not memory. */
const INSTRUCTION_FILES = ["AGENTS.md", "TOOLS.md", "HEARTBEAT.md", "BOOT.md", "BOOTSTRAP.md"];
const DAILY_NOTE = /^(\d{4}-\d{2}-\d{2}).*\.md$/;

/** Where an OpenClaw install keeps its data, most specific first. */
export function openClawHomes(env: NodeJS.ProcessEnv, home: string): string[] {
  return [env.OPENCLAW_STATE_DIR?.trim(), join(home, ".openclaw"), join(home, ".clawdbot"), join(home, ".moltbot")]
    .filter((p): p is string => !!p);
}

export function looksLikeOpenClaw(root: string): boolean {
  return CONFIG_NAMES.some((n) => isFile(join(root, n))) || isDir(join(root, "agents")) || isDir(join(root, "workspace"));
}

/** The workspace path the config names. The config allows comments and bare
 *  keys, so when it is not plain JSON the one setting is picked out by pattern. */
function configuredWorkspace(root: string): string | null {
  for (const name of CONFIG_NAMES) {
    const text = readText(join(root, name));
    if (!text) continue;
    try {
      const cfg = JSON.parse(text) as { agents?: { defaults?: { workspace?: unknown } } };
      const ws = cfg.agents?.defaults?.workspace;
      return typeof ws === "string" && ws.trim() ? ws.trim() : null;
    } catch {
      const m = text.match(/["']?workspace["']?\s*:\s*["']([^"'\n]+)["']/);
      return m ? m[1].trim() : null;
    }
  }
  return null;
}

/** The folder holding the agent's own files. A path the config names is used
 *  only when it is inside the user's home folder: the config is a file on
 *  disk, and it does not get to point this reader anywhere else. */
export function findWorkspace(root: string, home: string): string | null {
  const configured = configuredWorkspace(root);
  const named = configured ? confineToDir(home, resolve(home, configured.replace(/^~(?=[\\/]|$)/, home))) : null;
  const candidates = [named, join(root, "workspace"), join(root, "workspace-main"), join(root, "workspace.default"), join(home, "openclaw"), join(home, "clawd")];
  return candidates.find((dir): dir is string => !!dir && WORKSPACE_MARKERS.some((f) => isFile(join(dir, f)))) ?? null;
}

function readWorkspace(ws: string, bundle: MigrationBundle): void {
  const memory = readText(join(ws, "MEMORY.md")) ?? readText(join(ws, "memory.md"));
  const user = readText(join(ws, "USER.md"));
  for (const [label, text] of [["notes (MEMORY.md)", memory], ["user profile (USER.md)", user]] as const) {
    const convo = text ? notesConversation("openclaw", label, text) : null;
    if (convo) bundle.memoryDocs.push(convo);
  }
  for (const name of listFiles(join(ws, "memory"))) {
    const day = name.match(DAILY_NOTE)?.[1];
    const text = day ? readText(join(ws, "memory", name)) : null;
    const convo = text ? notesConversation("openclaw", `daily note ${name.replace(/\.md$/, "")}`, text, { date: Date.parse(day!) || undefined }) : null;
    if (convo) bundle.memoryDocs.push(convo);
  }
  for (const [file, label] of [["SOUL.md", "its personality (SOUL.md)"], ["IDENTITY.md", "its identity (IDENTITY.md)"]] as const) {
    const text = readText(join(ws, file));
    if (text?.trim()) bundle.profile.push({ label, text: text.trim() });
  }
  if (user?.trim()) bundle.profile.push({ label: "what it knew about the user (USER.md)", text: user.trim() });
  const instructions = INSTRUCTION_FILES.filter((f) => isFile(join(ws, f)));
  if (instructions.length) {
    bundle.skipped.push({ what: `workspace instruction files (${instructions.join(", ")})`, reason: "they tell OpenClaw how to run; Agent X has its own rules" });
  }
}

function readSkills(root: string, ws: string | null, home: string, bundle: MigrationBundle): void {
  // In the order OpenClaw itself prefers them, so a skill present in two
  // places comes over as the copy it was actually using.
  const sources: Array<[string, string]> = [
    ...(ws ? [[join(ws, "skills"), "workspace skills"], [join(ws, ".agents", "skills"), "project skills"]] as Array<[string, string]> : []),
    [join(home, ".agents", "skills"), "personal skills"],
    [join(root, "skills"), "managed skills"],
  ];
  for (const [dir, origin] of sources) {
    for (const found of findSkillFolders(dir)) bundle.skills.push({ dir: found, origin });
  }
}

function readChats(root: string, bundle: MigrationBundle): void {
  const seen = new Set<string>();
  const add = (convos: ParsedConversation[]) => {
    for (const c of convos) {
      if (c.source !== "openclaw" || seen.has(c.id)) continue;
      seen.add(c.id);
      bundle.chats.push(c);
    }
  };
  for (const agent of listDirs(join(root, "agents"))) {
    const dir = join(root, "agents", agent);
    const db = join(dir, "agent", "openclaw-agent.sqlite");
    try {
      if (isFile(db)) add(parseSQLiteFile(db));
    } catch (e) {
      bundle.skipped.push({ what: `past chats of agent "${agent}"`, reason: (e as Error).message });
    }
    for (const folder of ["sessions", "session-sqlite-import-archive"]) {
      for (const name of listFiles(join(dir, folder))) {
        const text = name.endsWith(".jsonl") ? readText(join(dir, folder, name)) : null;
        if (text) add(parseExportFile(text, ".jsonl"));
      }
    }
  }
}

function readJobs(root: string, bundle: MigrationBundle): void {
  const stored = readRows(join(root, "state", "openclaw.sqlite"), "SELECT job_json FROM cron_jobs")
    .map((r) => { try { return JSON.parse(String(r.job_json)); } catch { return null; } })
    .filter(Boolean);
  const legacy = readJson(join(root, "cron", "jobs.json"));
  const legacyJobs = Array.isArray(legacy) ? legacy : Array.isArray((legacy as { jobs?: unknown } | null)?.jobs) ? (legacy as { jobs: unknown[] }).jobs : [];
  const { jobs, skipped } = sortJobs([...stored, ...legacyJobs].map(openClawJob));
  bundle.jobs.push(...jobs);
  bundle.skipped.push(...skipped);
}

export function readOpenClaw(root: string, home: string): MigrationBundle {
  const bundle = emptyBundle("openclaw", root);
  const ws = findWorkspace(root, home);
  if (ws) readWorkspace(ws, bundle);
  else bundle.skipped.push({ what: "memory and personality files", reason: "no workspace folder was found beside the data folder" });
  readSkills(root, ws, home, bundle);
  readChats(root, bundle);
  readJobs(root, bundle);
  const others = listDirs(root).filter((name) => name.startsWith("workspace-") && join(root, name) !== ws);
  if (others.length) {
    bundle.skipped.push({
      what: `${others.length} other agent workspace${others.length === 1 ? "" : "s"} (${others.join(", ")})`,
      reason: "only the main agent's memory files are read",
    });
  }
  return bundle;
}
