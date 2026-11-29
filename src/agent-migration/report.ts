/**
 * What the agent reads back from a migration: the list of what would come
 * over (discover) and what did (import), in words it can pass on to the user.
 */
import type { MigrationOutcome, MigrationPlan } from "./apply.js";
import { AGENT_LABEL, type MigrationBundle, type Skipped } from "./types.js";

const NAMES_SHOWN = 12;
const SKIPPED_SHOWN = 15;
/** A personality or profile file is shown up to this length; the file itself stays where it was. */
const PROFILE_CHARS = 3000;

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

function names(list: string[]): string {
  if (list.length === 0) return "";
  const shown = list.slice(0, NAMES_SHOWN).join(", ");
  return list.length > NAMES_SHOWN ? `${shown}, and ${list.length - NAMES_SHOWN} more` : shown;
}

function skippedLines(skipped: Skipped[]): string[] {
  if (skipped.length === 0) return [];
  const lines = skipped.slice(0, SKIPPED_SHOWN).map((s) => `- ${s.what}: ${s.reason}`);
  if (skipped.length > SKIPPED_SHOWN) lines.push(`- and ${skipped.length - SKIPPED_SHOWN} more`);
  return ["", "Left behind:", ...lines];
}

const noteCount = (plan: MigrationPlan): number => plan.memoryDocs.reduce((n, d) => n + d.messages.length, 0);

/** What an import would bring over, before anything is written. */
export function renderPlan(bundle: MigrationBundle, plan: MigrationPlan): string {
  const label = AGENT_LABEL[bundle.agent];
  const lines = [`${label} data found at ${bundle.root}. An import would bring over:`];
  lines.push(`- Memory: ${plural(plan.memoryDocs.length, "file")} (${plural(noteCount(plan), "note")})`);
  lines.push(`- Past chats: ${plural(plan.chats.length, "conversation")}`);
  if (plan.alreadyImported) lines.push(`  (${plural(plan.alreadyImported, "memory file or chat", "memory files and chats")} already imported earlier)`);
  const skills = plan.skills.installed.map((s) => s.name);
  lines.push(`- Skills: ${skills.length}${skills.length ? ` (${names(skills)})` : ""}`);
  if (bundle.bundledSkills) lines.push(`  (${plural(bundle.bundledSkills, "skill")} that ship with ${label} itself are not the user's and stay behind)`);
  lines.push(`- Scheduled jobs: ${plan.jobs.length}${plan.jobs.length ? ` (${names(plan.jobs.map((j) => `"${j.name}" ${j.schedule}`))}), each created switched off` : ""}`);
  if (bundle.profile.length) lines.push(`- Shown after the import, not applied: ${bundle.profile.map((p) => p.label).join("; ")}`);
  lines.push(...skippedLines(plan.skipped));
  lines.push("", "API keys, sign-ins and channel tokens are never copied.");
  lines.push(`To bring it over: migrate_agent with action "import" and source "${bundle.agent}".`);
  return lines.join("\n");
}

function profileSection(bundle: MigrationBundle): string[] {
  if (bundle.profile.length === 0) return [];
  const lines = ["", `Not applied — ${AGENT_LABEL[bundle.agent]}'s own personality and profile files, shown so the user can choose what to keep. Ask before changing Agent X's profile or personality with any of it:`];
  for (const doc of bundle.profile) {
    const text = doc.text.length > PROFILE_CHARS ? `${doc.text.slice(0, PROFILE_CHARS)}\n… (${doc.text.length - PROFILE_CHARS} more characters in the file)` : doc.text;
    lines.push("", `## ${doc.label}`, text);
  }
  return lines;
}

/** What an import did. */
export function renderOutcome(bundle: MigrationBundle, outcome: MigrationOutcome): string {
  const label = AGENT_LABEL[bundle.agent];
  const { plan, ingest, skills, missions } = outcome;
  const lines = [`Imported from ${label} (${bundle.root}):`];
  lines.push(`- Memory: ${plural(plan.memoryDocs.length, "file")} (${plural(noteCount(plan), "note")}) and ${plural(plan.chats.length, "past chat")}, ${plural(ingest?.chunksCreated ?? 0, "searchable chunk")}. Facts are being drawn from them in the background.`);
  if (plan.alreadyImported) lines.push(`  (${plan.alreadyImported} were already imported and were left as they are)`);
  const installed = skills?.installed ?? [];
  lines.push(`- Skills: ${installed.length}${installed.length ? ` (${names(installed.map((s) => s.name))})` : ""}`);
  for (const s of installed.filter((x) => x.warnings.length)) lines.push(`  warning on ${s.name}: ${s.warnings.join("; ")}`);
  if (bundle.bundledSkills) lines.push(`  (${plural(bundle.bundledSkills, "skill")} that ship with ${label} itself stayed behind)`);
  lines.push(`- Scheduled jobs: ${missions.length}${missions.length ? ` (${names(missions)})` : ""}`);
  if (missions.length) {
    lines.push(`  They are switched off, so nothing runs twice while ${label} is still running them. The user turns each on from the Missions page (or mission_schedule_toggle) once ${label} has stopped. They report to the Agent X inbox, not to the channels ${label} delivered to.`);
  }
  lines.push(...skippedLines([...outcome.failed, ...plan.skipped]));
  lines.push("", "API keys, sign-ins and channel tokens were not copied; the user adds the ones they need in Settings.");
  if (ingest?.chunksCreated) lines.push(`To undo the memory part: memory_forget_imports with source "${bundle.agent}".`);
  lines.push(...profileSection(bundle));
  return lines.join("\n");
}
