/**
 * A Claude Code data folder (`~/.claude`), read by its own layout:
 * `projects/<project>/memory/*.md` (the notes it keeps per project, one fact a
 * file, `MEMORY.md` being their index), `projects/<project>/<session>.jsonl`
 * (one transcript per session; subagent transcripts sit in subfolders and are
 * left out), `skills/` (the user's own skills) and `CLAUDE.md` (standing
 * instructions, shown rather than applied).
 */
import { basename, join } from "node:path";
import type { ParsedConversation, ParsedMessage } from "../conversation/parsers.js";
import {
  claudeCodeEntryMessage, claudeCodeEntryTitle, claudeCodeSessionId, codingSession, mayBeClaudeCodeMessage,
} from "../conversation/parsers-coding-agents.js";
import { findSkillFolders } from "../protocols/skills-install-local.js";
import { isDir, jsonlRecords, listDirs, listFiles, readText } from "./read-files.js";
import { AGENT_LABEL, emptyBundle, type MigrationBundle } from "./types.js";

/** The memory folder's index: a list of links to the notes, not a note. */
const MEMORY_INDEX = "MEMORY.md";
/** Transcripts of subagents in older layouts, beside the sessions themselves. */
const SUBAGENT_TRANSCRIPT = /^agent-/;

/** Where Claude Code keeps its data, most specific first. */
export function claudeCodeHomes(env: NodeJS.ProcessEnv, home: string): string[] {
  return [env.CLAUDE_CONFIG_DIR?.trim(), join(home, ".claude")].filter((p): p is string => !!p);
}

export function looksLikeClaudeCode(root: string): boolean {
  return isDir(join(root, "projects"));
}

/** A note file's frontmatter folded into one readable line above its body. */
function noteText(raw: string): string {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!match) return raw.trim();
  const field = (name: string) => match[1].match(new RegExp(`^\\s*${name}:\\s*(.+)$`, "m"))?.[1].trim();
  const head = [field("type") ? `[${field("type")}]` : "", field("name") ?? "", field("description") ? `— ${field("description")}` : ""]
    .filter(Boolean).join(" ");
  const body = raw.slice(match[0].length).trim();
  return head ? `${head}\n\n${body}`.trim() : body;
}

/**
 * One project's memory folder as one conversation, a note per file. The id
 * is the project's, so reading it again after notes were added indexes the
 * folder again in place.
 */
function projectMemory(projectsDir: string, project: string): ParsedConversation | null {
  const dir = join(projectsDir, project, "memory");
  const messages: ParsedMessage[] = listFiles(dir)
    .filter((f) => f.endsWith(".md") && f !== MEMORY_INDEX)
    .map((f) => readText(join(dir, f)))
    .map((text) => (text ? noteText(text) : ""))
    .filter(Boolean)
    .map((content) => ({ role: "user" as const, content }));
  if (messages.length === 0) return null;
  return {
    id: `claude-code-memory-${project}`,
    title: `${AGENT_LABEL["claude-code"]} memory (${project})`,
    messages,
    source: "claude-code",
  };
}

async function readTranscript(path: string): Promise<ParsedConversation | null> {
  const messages: ParsedMessage[] = [];
  let sessionId: string | null = null;
  let title: string | null = null;
  for await (const entry of jsonlRecords(path, (line) => mayBeClaudeCodeMessage(line) || line.includes('"custom-title"'))) {
    sessionId ??= claudeCodeSessionId(entry);
    title = claudeCodeEntryTitle(entry) ?? title;
    const m = claudeCodeEntryMessage(entry);
    if (m) messages.push(m);
  }
  return codingSession("claude-code", sessionId ?? basename(path, ".jsonl"), messages, title);
}

async function readProjects(root: string, bundle: MigrationBundle): Promise<void> {
  const projectsDir = join(root, "projects");
  for (const project of listDirs(projectsDir)) {
    const memory = projectMemory(projectsDir, project);
    if (memory) bundle.memoryDocs.push(memory);
    const sessions = listFiles(join(projectsDir, project)).filter((f) => f.endsWith(".jsonl") && !SUBAGENT_TRANSCRIPT.test(f));
    for (const file of sessions) {
      try {
        const convo = await readTranscript(join(projectsDir, project, file));
        if (convo) bundle.chats.push(convo);
      } catch (e) {
        bundle.skipped.push({ what: `session ${file} (${project})`, reason: (e as Error).message });
      }
    }
  }
}

export async function readClaudeCode(root: string): Promise<MigrationBundle> {
  const bundle = emptyBundle("claude-code", root);
  await readProjects(root, bundle);
  for (const dir of findSkillFolders(join(root, "skills"))) bundle.skills.push({ dir, origin: "Claude Code skills" });
  const instructions = readText(join(root, "CLAUDE.md"));
  if (instructions?.trim()) bundle.profile.push({ label: "its standing instructions (CLAUDE.md)", text: instructions.trim() });
  if (isDir(join(root, "plugins"))) {
    bundle.skipped.push({ what: "plugin skills", reason: "they come from plugin marketplaces, not from the user; install a plugin's skills from its source" });
  }
  return bundle;
}
