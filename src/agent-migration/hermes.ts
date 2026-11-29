/**
 * A Hermes Agent data folder, read by its own layout: `memories/` (notes
 * separated by a "§" line), `SOUL.md`, `state.db` (sessions), `skills/`
 * (grouped in category folders, with a manifest of the ones the app ships)
 * and `cron/jobs.json`.
 */
import { basename, join } from "node:path";
import { parseSQLiteFile } from "../conversation/parsers-sqlite.js";
import { findSkillFolders } from "../protocols/skills-install-local.js";
import { isDir, isFile, listDirs, notesConversation, readJson, readText } from "./read-files.js";
import { hermesJob, sortJobs } from "./schedules.js";
import { emptyBundle, type MigrationBundle } from "./types.js";

const NOTE_DELIMITER = "\n§\n";

/** Where a Hermes install keeps its data, most specific first. */
export function hermesHomes(env: NodeJS.ProcessEnv, home: string): string[] {
  return [
    env.HERMES_HOME?.trim(),
    env.LOCALAPPDATA?.trim() ? join(env.LOCALAPPDATA.trim(), "hermes") : undefined,
    join(home, ".hermes"),
  ].filter((p): p is string => !!p);
}

export function looksLikeHermes(root: string): boolean {
  return isFile(join(root, "state.db")) || isFile(join(root, "config.yaml")) || isDir(join(root, "memories"));
}

/** Names of the skills the app itself ships, from its sync manifest (`name:hash` per line). */
function shippedSkillNames(skillsDir: string): Set<string> {
  const manifest = readText(join(skillsDir, ".bundled_manifest")) ?? "";
  return new Set(manifest.split("\n").map((l) => l.split(":")[0].trim()).filter(Boolean));
}

function readMemories(root: string, bundle: MigrationBundle): void {
  const notes = readText(join(root, "memories", "MEMORY.md"));
  const user = readText(join(root, "memories", "USER.md"));
  for (const [label, text] of [["notes (MEMORY.md)", notes], ["user profile (USER.md)", user]] as const) {
    const convo = text ? notesConversation("hermes", label, text, { delimiter: NOTE_DELIMITER }) : null;
    if (convo) bundle.memoryDocs.push(convo);
  }
  const soul = readText(join(root, "SOUL.md"));
  if (soul?.trim()) bundle.profile.push({ label: "its personality (SOUL.md)", text: soul.trim() });
  if (user?.trim()) bundle.profile.push({ label: "what it knew about the user (USER.md)", text: user.trim() });
}

function readChats(root: string, bundle: MigrationBundle): void {
  const db = join(root, "state.db");
  if (!isFile(db)) return;
  try {
    bundle.chats.push(...parseSQLiteFile(db).filter((c) => c.source === "hermes"));
  } catch (e) {
    bundle.skipped.push({ what: "past chats", reason: (e as Error).message });
  }
}

function readSkills(root: string, bundle: MigrationBundle): void {
  const skillsDir = join(root, "skills");
  const shipped = shippedSkillNames(skillsDir);
  for (const dir of findSkillFolders(skillsDir)) {
    if (shipped.has(basename(dir))) bundle.bundledSkills += 1;
    else bundle.skills.push({ dir, origin: "Hermes skills" });
  }
}

function readJobs(root: string, bundle: MigrationBundle): void {
  const stored = readJson(join(root, "cron", "jobs.json"));
  const list = Array.isArray(stored) ? stored : Array.isArray((stored as { jobs?: unknown } | null)?.jobs) ? (stored as { jobs: unknown[] }).jobs : [];
  const { jobs, skipped } = sortJobs(list.map(hermesJob));
  bundle.jobs.push(...jobs);
  bundle.skipped.push(...skipped);
}

export function readHermes(root: string): MigrationBundle {
  const bundle = emptyBundle("hermes", root);
  readMemories(root, bundle);
  readChats(root, bundle);
  readSkills(root, bundle);
  readJobs(root, bundle);
  const profiles = listDirs(join(root, "profiles"));
  if (profiles.length) {
    bundle.skipped.push({
      what: `${profiles.length} other profile${profiles.length === 1 ? "" : "s"} (${profiles.join(", ")})`,
      reason: "only the default profile is read; pass a profile's folder as `path` to bring that one over",
    });
  }
  return bundle;
}
