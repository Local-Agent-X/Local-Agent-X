/**
 * Finding another agent app's data folder on this computer: the app's own
 * override variable, then the places it installs to by default.
 */
import { homedir } from "node:os";
import { claudeCodeHomes, looksLikeClaudeCode, readClaudeCode } from "./claude-code.js";
import { codexHomes, looksLikeCodex, readCodex } from "./codex.js";
import { hermesHomes, looksLikeHermes, readHermes } from "./hermes.js";
import { looksLikeOpenClaw, openClawHomes, readOpenClaw } from "./openclaw.js";
import { isDir } from "./read-files.js";
import { SOURCE_AGENTS, type MigrationBundle, type SourceAgent } from "./types.js";

export interface FoundInstall { agent: SourceAgent; root: string }

const LAYOUT: Record<SourceAgent, {
  homes: (env: NodeJS.ProcessEnv, home: string) => string[];
  looksLike: (root: string) => boolean;
}> = {
  hermes: { homes: hermesHomes, looksLike: looksLikeHermes },
  openclaw: { homes: openClawHomes, looksLike: looksLikeOpenClaw },
  "claude-code": { homes: claudeCodeHomes, looksLike: looksLikeClaudeCode },
  "codex-cli": { homes: codexHomes, looksLike: looksLikeCodex },
};

/** The folders checked for `agent` (or for every known app), for the "nothing found" answer. */
export function searchedPlaces(agent: SourceAgent | undefined, env: NodeJS.ProcessEnv = process.env, home = homedir()): string[] {
  return [...new Set((agent ? [agent] : SOURCE_AGENTS).flatMap((a) => LAYOUT[a].homes(env, home)))];
}

/**
 * The installs to read. With `explicit` (a folder the user named) only that
 * folder is considered: as `agent` when given, else as whichever app's layout
 * it has. Without it, each wanted app's first existing data folder.
 */
export function findInstalls(
  agent: SourceAgent | undefined,
  explicit?: string,
  env: NodeJS.ProcessEnv = process.env,
  home = homedir(),
): FoundInstall[] {
  const wanted = agent ? [agent] : [...SOURCE_AGENTS];
  if (explicit) {
    if (!isDir(explicit)) return [];
    const match = agent ?? wanted.find((a) => LAYOUT[a].looksLike(explicit));
    return match ? [{ agent: match, root: explicit }] : [];
  }
  const found: FoundInstall[] = [];
  for (const a of wanted) {
    const root = LAYOUT[a].homes(env, home).find((dir) => isDir(dir) && LAYOUT[a].looksLike(dir));
    if (root) found.push({ agent: a, root });
  }
  return found;
}

/** Reads the install. Coding agents' transcripts are streamed, so reading a
 *  large history keeps the server answering. */
export async function readInstall(found: FoundInstall, home = homedir()): Promise<MigrationBundle> {
  switch (found.agent) {
    case "hermes": return readHermes(found.root);
    case "openclaw": return readOpenClaw(found.root, home);
    case "claude-code": return readClaudeCode(found.root);
    case "codex-cli": return readCodex(found.root, home);
  }
}
