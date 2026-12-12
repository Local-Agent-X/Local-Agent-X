/**
 * What a move from another agent app carries, in the shapes the modules that
 * store each part already take: conversations for the ingest pipeline, skill
 * folders for the skill installer, missions for the scheduler.
 */
import type { ParsedConversation } from "../conversation/parsers.js";
import type { LocalSkillFolder } from "../protocols/skills-install-local.js";

export const SOURCE_AGENTS = ["hermes", "openclaw", "claude-code", "codex-cli"] as const;
export type SourceAgent = (typeof SOURCE_AGENTS)[number];

export const AGENT_LABEL: Record<SourceAgent, string> = {
  hermes: "Hermes Agent",
  openclaw: "OpenClaw",
  "claude-code": "Claude Code",
  "codex-cli": "OpenAI Codex",
};

/** The parts a user can ask for on their own ("just my skills"). */
export const MIGRATION_PARTS = ["memories", "chats", "skills", "schedules"] as const;
export type MigrationPart = (typeof MIGRATION_PARTS)[number];

/** Something found and left behind, with the reason the user is told. */
export interface Skipped { what: string; reason: string }

/** A scheduled job in the form the scheduler creates one from. */
export interface ForeignJob {
  name: string;
  /** A cron expression or fixed interval the scheduler accepts. */
  schedule: string;
  prompt: string;
  tz?: string;
  once?: boolean;
}

/** A personality or profile file: shown to the user, never applied for them. */
export interface ProfileDoc { label: string; text: string }

export interface MigrationBundle {
  agent: SourceAgent;
  /** The data folder everything below was read from. */
  root: string;
  /** Memory files, one conversation per file with one entry per note. */
  memoryDocs: ParsedConversation[];
  chats: ParsedConversation[];
  skills: LocalSkillFolder[];
  /** Skills that ship with the other app itself: not the user's, left out. */
  bundledSkills: number;
  jobs: ForeignJob[];
  profile: ProfileDoc[];
  skipped: Skipped[];
}

export function emptyBundle(agent: SourceAgent, root: string): MigrationBundle {
  return { agent, root, memoryDocs: [], chats: [], skills: [], bundledSkills: 0, jobs: [], profile: [], skipped: [] };
}
