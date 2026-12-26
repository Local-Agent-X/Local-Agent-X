/**
 * What a change to a personal agent may touch when it comes from the paired
 * phone. The phone may change an agent's settings, freedoms included (owner's
 * call, 2026-11-30), except the parts that name something for this computer to
 * run or a place on it to read (owner's call, 2026-12-26).
 *
 * The rule: after a phone's change, every desktop-only part of the record is
 * exactly what it was before it. The phone sends whole lists back, so a part
 * equal to the saved one passes; one that differs refuses the whole change,
 * never dropped with the rest saved, or the phone would show a state that is
 * not true.
 *
 * Every field and trigger kind is classed here, by type: a new one does not
 * compile until someone decides (phone-changes.test.ts checks it too).
 */
import { isDeepStrictEqual } from "node:util";
import type { JobTrigger, PersonalAgentChange, PersonalAgentJob } from "./types.js";

export interface PhoneRule<Class extends string = "may-change" | "desktop-only"> { phone: Class; why: string }

export const PHONE_RULE_BY_FIELD: Record<keyof PersonalAgentChange, PhoneRule> = {
  name: { phone: "may-change", why: "what it is called" },
  icon: { phone: "may-change", why: "how it is drawn" },
  instructions: { phone: "may-change", why: "text the agent reads" },
  jobs: { phone: "may-change", why: "what it is for and when; each trigger is judged by its kind" },
  tools: { phone: "may-change", why: "tools the app already has, by capability (owner's call, 2026-11-30)" },
  connectors: { phone: "may-change", why: "services already connected on the desktop, by id" },
  connectorTools: { phone: "may-change", why: "narrows a switched-on connector" },
  helpers: { phone: "desktop-only", why: "a script on this computer, run with the user's keys; saving it approves its contents" },
  freed: { phone: "may-change", why: "what it does without asking (owner's call, 2026-11-30)" },
  browser: { phone: "may-change", why: "whose sign-ins its browser carries (owner's call, 2026-11-30)" },
  blockedSites: { phone: "may-change", why: "web sites taken away from it" },
  trustedSites: { phone: "may-change", why: "web sites it may learn from" },
  notesAskFirst: { phone: "may-change", why: "whether its own notes ask first" },
  inCommand: { phone: "may-change", why: "one of its freedoms (owner's call, 2026-11-30)" },
  voice: { phone: "may-change", why: "one of the voices the app already has, by id" },
  baseVersion: { phone: "may-change", why: "which state the change was built on; never saved" },
};

/** A job's fields. None is desktop-only as a whole; classing one so needs its check below. */
export const PHONE_RULE_BY_JOB_FIELD: Record<keyof PersonalAgentJob, PhoneRule<"may-change" | "by-trigger-kind">> = {
  id: { phone: "may-change", why: "which job it is; an unknown one is a new job" },
  name: { phone: "may-change", why: "what it is called" },
  purpose: { phone: "may-change", why: "text the agent reads" },
  connectors: { phone: "may-change", why: "narrows the agent's connectors" },
  schedule: { phone: "may-change", why: "when it runs" },
  triggers: { phone: "by-trigger-kind", why: "some kinds name a place on this computer" },
  paused: { phone: "may-change", why: "whether its schedule and triggers wait" },
  freed: { phone: "may-change", why: "what it does without asking (owner's call, 2026-11-30)" },
};

export const PHONE_RULE_BY_TRIGGER_KIND: Record<JobTrigger["kind"], PhoneRule> = {
  folder: { phone: "desktop-only", why: "names a folder on this computer to read" },
  page: { phone: "may-change", why: "a web page; canonicalFetch refuses this computer and the home network" },
  mail: { phone: "may-change", why: "a mailbox already set up, and only one the agent may read" },
  webhook: { phone: "may-change", why: "an address others call; it reads nothing here" },
};

type Saved = { jobs: readonly PersonalAgentJob[] } & Partial<Record<keyof PersonalAgentChange, unknown>>;

const FIELD_REFUSALS: Partial<Record<keyof PersonalAgentChange, string>> = { helpers: "An agent's helper scripts are set on your desktop, so nothing was saved." };
const FOLDER_REFUSAL = "A folder that starts an agent's job is set on your desktop, so nothing was saved.";

/** The phone's `patch` to the agent as `saved`, as it may be applied, or why it may not. */
export function phoneChange(saved: Saved, patch: PersonalAgentChange): { patch: PersonalAgentChange } | { refused: string } {
  const allowed = { ...patch };
  for (const field of Object.keys(PHONE_RULE_BY_FIELD) as Array<keyof PersonalAgentChange>) {
    if (PHONE_RULE_BY_FIELD[field].phone !== "desktop-only" || patch[field] === undefined) continue;
    if (!isDeepStrictEqual(patch[field], saved[field])) return { refused: FIELD_REFUSALS[field] ?? `An agent's ${field} is set on your desktop, so nothing was saved.` };
    // Left as it is, not saved again: saving a helper approves the script's contents of that moment.
    delete allowed[field];
  }
  return namesNewPlace(saved.jobs, patch.jobs) ? { refused: FOLDER_REFUSAL } : { patch: allowed };
}

/** Whether a job sent has a desktop-only trigger that the same saved job does not have, exactly. */
function namesNewPlace(savedJobs: readonly PersonalAgentJob[], jobs: unknown): boolean {
  if (!Array.isArray(jobs)) return false; // refused where the jobs are parsed
  return jobs.some((job: Partial<PersonalAgentJob> | null) => {
    if (!Array.isArray(job?.triggers)) return false;
    const kept = savedJobs.find((candidate) => candidate.id === job.id)?.triggers ?? [];
    return job.triggers.some((trigger) => PHONE_RULE_BY_TRIGGER_KIND[trigger?.kind]?.phone === "desktop-only"
      && !kept.some((candidate) => isDeepStrictEqual(candidate, trigger)));
  });
}
