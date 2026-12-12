/**
 * An OpenAI Codex data folder (`~/.codex`, shared by the CLI, the IDE
 * extension and the desktop app), read by its own layout:
 *
 * - `state_<n>.sqlite` lists the threads (title, where it came from: a
 *   person's thread, or a subagent or review worker's, which are left out);
 * - `thread_history_<n>.sqlite` holds the messages of each thread the
 *   current apps wrote;
 * - `sessions/` and `archived_sessions/` hold rollouts (JSONL), the only
 *   record on older installs and of threads the history database lacks;
 * - `memories/` and `memories_<n>.sqlite` hold what Codex's own memory kept;
 * - `skills/` the user's skills (`.system` ships with Codex), and
 *   `~/.agents/skills`, the user-level skills folder current Codex reads;
 * - `AGENTS.md` standing instructions, shown rather than applied;
 * - `external_agent_session_imports.json` names the threads Codex copied in
 *   from another agent app (Claude Code): those are left out, the other
 *   app's own import brings them.
 *
 * The numbered databases are versioned by Codex; the highest number is read.
 */
import { basename, join } from "node:path";
import type { ParsedConversation, ParsedMessage } from "../conversation/parsers.js";
import {
  codexEntryMessage, codexEntryShape, codexHistoryItemMessage, codexSessionId, codingSession, type CodexRolloutShape,
} from "../conversation/parsers-coding-agents.js";
import { findSkillFolders } from "../protocols/skills-install-local.js";
import { isDir, isFile, jsonlRecords, listDirs, listFiles, notesConversation, readJson, readRows, readText } from "./read-files.js";
import { emptyBundle, type MigrationBundle } from "./types.js";

type Row = Record<string, unknown>;

/** Codex's own skills folder inside `skills/`. */
const SHIPPED_SKILLS = ".system";

export function codexHomes(env: NodeJS.ProcessEnv, home: string): string[] {
  return [env.CODEX_HOME?.trim(), join(home, ".codex")].filter((p): p is string => !!p);
}

export function looksLikeCodex(root: string): boolean {
  return isFile(join(root, "config.toml")) || isDir(join(root, "sessions")) || latestDb(root, "state") !== null;
}

/** The highest-numbered `<stem>_<n>.sqlite` in `root`. */
function latestDb(root: string, stem: string): string | null {
  const pattern = new RegExp(`^${stem}_(\\d+)\\.sqlite$`);
  const best = listFiles(root)
    .map((f) => ({ f, n: Number(f.match(pattern)?.[1] ?? NaN) }))
    .filter((x) => Number.isFinite(x.n))
    .sort((a, b) => b.n - a.n)[0];
  return best ? join(root, best.f) : null;
}

/** A thread or rollout started by a subagent or a review worker, not by the person. */
function isWorkerSource(source: unknown): boolean {
  if (source && typeof source === "object") return "subagent" in source;
  return typeof source === "string" && source.includes("subagent");
}

/** `leftOut`: a worker's thread, or Codex's copy of another app's session. */
interface ThreadInfo { title: string; rollout: string; leftOut: boolean }

function readThreads(root: string): Map<string, ThreadInfo> {
  const db = latestDb(root, "state");
  const threads = new Map<string, ThreadInfo>();
  if (!db) return threads;
  for (const row of readRows(db, "SELECT id, title, rollout_path, source FROM threads")) {
    threads.set(String(row.id), { title: String(row.title ?? ""), rollout: String(row.rollout_path ?? ""), leftOut: isWorkerSource(row.source) });
  }
  return threads;
}

/** Messages per thread from the history database, in the order they were said. */
function readHistory(root: string): Map<string, ParsedMessage[]> {
  const db = latestDb(root, "thread_history");
  const byThread = new Map<string, ParsedMessage[]>();
  if (!db) return byThread;
  const rows = readRows(db, "SELECT thread_id, created_at_ms, item_json FROM thread_items WHERE item_type IN ('userMessage', 'agentMessage') ORDER BY thread_id, rollout_ordinal");
  for (const row of rows) {
    let item: Row;
    try { item = JSON.parse(String(row.item_json)); } catch { continue; } // an item in a shape this reader does not know
    const m = codexHistoryItemMessage(item, typeof row.created_at_ms === "number" ? row.created_at_ms : undefined);
    if (!m) continue;
    const id = String(row.thread_id);
    const list = byThread.get(id);
    if (list) list.push(m); else byThread.set(id, [m]);
  }
  return byThread;
}

/** A rollout file, streamed. Null for a worker's rollout or one with no exchange. */
async function readRollout(path: string, title?: string): Promise<ParsedConversation | null> {
  const entries: Row[] = [];
  let shape: CodexRolloutShape = "items";
  let sessionId: string | null = null;
  for await (const entry of jsonlRecords(path)) {
    if (entry.type === "session_meta") {
      sessionId ??= codexSessionId(entry);
      if (isWorkerSource((entry.payload as Row | undefined)?.source)) return null;
    }
    const found = codexEntryShape(entry);
    if (found === "events") shape = "events";
    if (found) entries.push(entry);
  }
  const messages = entries.map((e) => codexEntryMessage(e, shape)).filter((m): m is ParsedMessage => m !== null);
  return codingSession("codex-cli", sessionId ?? basename(path, ".jsonl"), messages, title);
}

function rolloutFiles(dir: string): string[] {
  if (!isDir(dir)) return [];
  return [...listFiles(dir).filter((f) => f.endsWith(".jsonl")).map((f) => join(dir, f)), ...listDirs(dir).flatMap((d) => rolloutFiles(join(dir, d)))];
}

/** Threads Codex made from another app's sessions, by the record it keeps of those imports. */
function copiedThreadIds(root: string): Set<string> {
  const records = (readJson(join(root, "external_agent_session_imports.json")) as { records?: unknown } | null)?.records;
  if (!Array.isArray(records)) return new Set();
  return new Set(records.map((r) => (r as Row)?.imported_thread_id).filter((id): id is string => typeof id === "string"));
}

async function readChats(root: string, bundle: MigrationBundle): Promise<void> {
  const threads = readThreads(root);
  const copied = copiedThreadIds(root);
  let copiedFound = 0;
  for (const [id, info] of threads) {
    if (copied.has(id) && !info.leftOut) { info.leftOut = true; copiedFound += 1; }
  }
  if (copiedFound) {
    bundle.skipped.push({ what: `${copiedFound} thread${copiedFound === 1 ? "" : "s"} Codex copied in from another agent app`, reason: "they are that app's sessions; importing from that app brings them, once" });
  }
  const history = readHistory(root);
  const done = new Set<string>();
  for (const [id, info] of threads) {
    done.add(id);
    const messages = history.get(id);
    if (info.leftOut || !messages) continue;
    const convo = codingSession("codex-cli", id, messages, info.title);
    if (convo) bundle.chats.push(convo);
  }
  // Rollouts of threads the history database does not hold, and every
  // rollout on an install that has no database yet.
  const pending = [...threads].filter(([id, t]) => !t.leftOut && !history.has(id) && isFile(t.rollout)).map(([, t]) => t);
  const listed = new Set(pending.map((t) => t.rollout));
  for (const t of pending) {
    const convo = await readRollout(t.rollout, t.title);
    if (convo) bundle.chats.push(convo);
  }
  for (const path of [...rolloutFiles(join(root, "sessions")), ...rolloutFiles(join(root, "archived_sessions"))]) {
    if (listed.has(path)) continue;
    const convo = await readRollout(path);
    if (convo && !done.has(convo.id.replace(/^codex-cli-/, ""))) bundle.chats.push(convo);
  }
}

function readMemories(root: string, bundle: MigrationBundle): void {
  const dir = join(root, "memories");
  for (const file of listFiles(dir).filter((f) => f.endsWith(".md"))) {
    const text = readText(join(dir, file));
    const convo = text ? notesConversation("codex-cli", `memory (${file})`, text) : null;
    if (convo) bundle.memoryDocs.push(convo);
  }
  const db = latestDb(root, "memories");
  const notes = db ? readRows(db, "SELECT raw_memory FROM stage1_outputs").map((r) => String(r.raw_memory ?? "").trim()).filter(Boolean) : [];
  if (notes.length) {
    bundle.memoryDocs.push({ id: "codex-memory-store", title: "Codex memories", messages: notes.map((content) => ({ role: "user", content })), source: "codex-cli" });
  }
}

export async function readCodex(root: string, home: string): Promise<MigrationBundle> {
  const bundle = emptyBundle("codex-cli", root);
  readMemories(root, bundle);
  await readChats(root, bundle);
  const skillsDir = join(root, "skills");
  bundle.bundledSkills = findSkillFolders(join(skillsDir, SHIPPED_SKILLS)).length;
  for (const dir of findSkillFolders(skillsDir)) {
    if (!dir.split(/[\\/]/).includes(SHIPPED_SKILLS)) bundle.skills.push({ dir, origin: "Codex skills" });
  }
  for (const dir of findSkillFolders(join(home, ".agents", "skills"))) bundle.skills.push({ dir, origin: "Codex skills (~/.agents/skills)" });
  const instructions = readText(join(root, "AGENTS.md"));
  if (instructions?.trim()) bundle.profile.push({ label: "its standing instructions (AGENTS.md)", text: instructions.trim() });
  return bundle;
}
