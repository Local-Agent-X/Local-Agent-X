/**
 * Putting what was read from another agent app into Agent X, each part
 * through the module that owns it: memory files and chats through the ingest
 * pipeline, skills through the skill installer, scheduled jobs through the
 * scheduler. Nothing is written to disk from here.
 *
 * `planMigration` works out what an import would do without doing it, so the
 * user sees the same list before and after. Running the import twice is safe:
 * what already came over is skipped.
 */
import { ingestParsedConversations, type IngestResult } from "../conversation/ingest.js";
import type { ParsedConversation } from "../conversation/parsers.js";
import type { CronService } from "../cron/cron-service.js";
import type { MemoryIndex } from "../memory/index.js";
import { installLocalSkills, type LocalInstallReport } from "../protocols/skills-install-local.js";
import type { ForeignJob, MigrationBundle, MigrationPart, Skipped } from "./types.js";

export interface MigrationDeps {
  memory: Pick<MemoryIndex, "isConversationIngested">;
  cron: Pick<CronService, "list" | "create">;
}

export interface MigrationPlan {
  /** Memory files and chats not yet imported. */
  memoryDocs: ParsedConversation[];
  chats: ParsedConversation[];
  /** Memory files and chats an earlier import already brought over. */
  alreadyImported: number;
  /** What the skill installer would do (a dry run). */
  skills: LocalInstallReport;
  jobs: ForeignJob[];
  skipped: Skipped[];
}

export interface MigrationOutcome {
  plan: MigrationPlan;
  ingest: IngestResult | null;
  skills: LocalInstallReport | null;
  /** Missions created, each switched off. */
  missions: string[];
  failed: Skipped[];
}

export function planMigration(bundle: MigrationBundle, deps: MigrationDeps, parts: ReadonlySet<MigrationPart>): MigrationPlan {
  const fresh = (list: ParsedConversation[]) => list.filter((c) => !deps.memory.isConversationIngested(c.id, c.messages.length));
  const docs = parts.has("memories") ? bundle.memoryDocs : [];
  const chats = parts.has("chats") ? bundle.chats : [];
  const memoryDocs = fresh(docs);
  const newChats = fresh(chats);
  const skills = parts.has("skills")
    ? installLocalSkills({ folders: bundle.skills, importedFrom: bundle.agent, dryRun: true })
    : { installed: [], skipped: [] };
  const existing = new Set(deps.cron.list().map((j) => j.name));
  const wanted = parts.has("schedules") ? bundle.jobs : [];
  return {
    memoryDocs,
    chats: newChats,
    alreadyImported: docs.length + chats.length - memoryDocs.length - newChats.length,
    skills,
    jobs: wanted.filter((j) => !existing.has(j.name)),
    skipped: [
      ...bundle.skipped,
      ...skills.skipped.map((s) => ({ what: `skill at ${s.path}`, reason: s.reason })),
      ...wanted.filter((j) => existing.has(j.name)).map((j) => ({ what: `scheduled job "${j.name}"`, reason: "a mission with that name already exists here" })),
    ],
  };
}

export async function applyMigration(
  bundle: MigrationBundle,
  deps: MigrationDeps,
  parts: ReadonlySet<MigrationPart>,
  onProgress?: (message: string) => void,
): Promise<MigrationOutcome> {
  const plan = planMigration(bundle, deps, parts);
  const failed: Skipped[] = [];

  const toIngest = [...plan.memoryDocs, ...plan.chats];
  const ingest = toIngest.length
    ? await ingestParsedConversations(deps.memory, toIngest, (p) => onProgress?.(`${p.processed + p.skipped}/${p.totalConversations} memory files and chats, ${p.chunksCreated} chunks`))
    : null;
  if (ingest?.errors) failed.push({ what: `${ingest.errors} memory file(s) or chat(s)`, reason: "indexing them failed; run the import again to retry" });

  const skills = parts.has("skills") && bundle.skills.length
    ? installLocalSkills({ folders: bundle.skills, importedFrom: bundle.agent })
    : null;

  const missions: string[] = [];
  for (const job of plan.jobs) {
    try {
      // Switched off: the other app may still be running the same job, and two
      // copies would both send the morning email.
      deps.cron.create(job.name, job.schedule, job.prompt, false, { enabled: false, ...(job.tz ? { tz: job.tz } : {}), ...(job.once ? { once: true } : {}) });
      missions.push(job.name);
    } catch (e) {
      failed.push({ what: `scheduled job "${job.name}"`, reason: (e as Error).message });
    }
  }
  return { plan, ingest, skills, missions, failed };
}
