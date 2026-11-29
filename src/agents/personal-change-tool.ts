/**
 * agent_change: the main chat changing one of the user's personal agents on
 * their word ("Invo now does purchase orders too, give him what he needs").
 *
 * Called with only `agent`, it shows that agent's jobs and capabilities and
 * what else it could be given, so the model can decide what the new job needs.
 * Called with changes, it applies them only on the user's yes: an approval
 * card in the chat naming every change, or, with nobody watching, an item in
 * the inbox. What an agent holds is the user's call (personal.ts); this tool
 * carries the request to them, never past them.
 *
 * It is in no audience's starting set: the main chat loads it by tool_search
 * when asked (the prompt's deferred list names it), so it costs no chat a
 * schema it rarely uses. A personal agent's chat or run never holds it (its
 * fence), and is refused here too: no agent changes an agent.
 */
import type { ToolDefinition, ToolResult } from "../types.js";
import type { CronService } from "../cron/cron-service.js";
import { AgentTemplateStore } from "../agent-store/index.js";
import { getApprovalManager } from "../approval-manager.js";
import { boundAgentOf } from "../session/agent-binding.js";
import { declined, err, needsUser, ok } from "../tools/result-helpers.js";
import { onEventOf, sessionIdOf, toolCallIdOf, unattendedCall, userGrantOf } from "../tool-execution/internal-args.js";
import { isPersonalAgent, PersonalAgentError, type PersonalAgentTemplate } from "./personal.js";
import { CAPABILITIES, capabilityById, capabilityTools, baseTools } from "./personal-capabilities.js";
import { savePersonalAgentChange } from "./personal-agent-save.js";

interface Change {
  patch: Record<string, unknown>;
  /** One line per change, for the card and the result. */
  lines: string[];
}

const list = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []);

function findAgent(ref: string): PersonalAgentTemplate | undefined {
  const store = AgentTemplateStore.getInstance();
  const byId = store.get(ref);
  if (isPersonalAgent(byId)) return byId;
  const want = ref.trim().toLowerCase();
  return store.list().filter(isPersonalAgent).find((agent) => agent.name.toLowerCase() === want);
}

/** Which capabilities the agent holds now: all of a capability's tools on its list. */
function heldCapabilities(agent: PersonalAgentTemplate): string[] {
  const held = new Set(agent.allowedTools);
  return CAPABILITIES.filter((capability) => {
    const tools = capabilityTools(capability);
    return tools.length > 0 && tools.every((tool) => held.has(tool));
  }).map((capability) => capability.id);
}

/** The agent as the model is shown it before deciding. */
function describeAgent(agent: PersonalAgentTemplate): string {
  const held = new Set(heldCapabilities(agent));
  const caps = CAPABILITIES.map((capability) => `- ${capability.id}${held.has(capability.id) ? " (has it)" : ""}: ${capability.label}. ${capability.help}${capability.sensitive ? " [the user should choose this one themselves]" : ""}`);
  return [
    `${agent.name}'s jobs:`,
    ...agent.personal.jobs.map((job) => `- ${job.name}: ${job.purpose}${job.schedule ? ` (runs ${job.schedule})` : ""}`),
    "",
    "Capabilities (add_capabilities / remove_capabilities take these ids):",
    ...caps,
    "",
    "Email, calendars and other services are connectors the user switches on in the agent's settings; this tool does not grant them.",
  ].join("\n");
}

function parseNewJobs(value: unknown): Array<{ name: string; purpose: string; schedule?: string }> | { error: string } {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return { error: "add_jobs is a list of {name, purpose, schedule?}" };
  const jobs = [];
  for (const raw of value) {
    const job = (raw ?? {}) as Record<string, unknown>;
    const purpose = typeof job.purpose === "string" ? job.purpose.trim() : "";
    if (!purpose) return { error: "each new job needs a purpose" };
    const name = typeof job.name === "string" && job.name.trim() ? job.name.trim() : purpose.slice(0, 60);
    const schedule = typeof job.schedule === "string" && job.schedule.trim() ? job.schedule.trim() : undefined;
    jobs.push({ name, purpose, ...(schedule ? { schedule } : {}) });
  }
  return jobs;
}

/** The patch and the lines the card shows, or what is wrong with the request. */
function buildChange(agent: PersonalAgentTemplate, args: Record<string, unknown>): Change | { error: string } {
  const lines: string[] = [];
  const patch: Record<string, unknown> = {};
  const add = list(args.add_capabilities);
  const remove = list(args.remove_capabilities);
  const unknown = [...add, ...remove].filter((id) => !capabilityById(id));
  if (unknown.length > 0) return { error: `Not capabilities: ${unknown.join(", ")}. Call agent_change with only the agent to see them.` };
  if (add.length > 0 || remove.length > 0) {
    const tools = new Set(agent.allowedTools);
    for (const id of add) for (const tool of capabilityTools(capabilityById(id)!)) tools.add(tool);
    const keep = new Set(baseTools());
    for (const id of remove) for (const tool of capabilityTools(capabilityById(id)!)) if (!keep.has(tool)) tools.delete(tool);
    patch.tools = [...tools];
    for (const id of add) lines.push(`Give it: ${capabilityById(id)!.label}${capabilityById(id)!.sensitive ? " (this one reaches past its other limits)" : ""}`);
    for (const id of remove) lines.push(`Take away: ${capabilityById(id)!.label}`);
  }
  const newJobs = parseNewJobs(args.add_jobs);
  if (!Array.isArray(newJobs)) return newJobs;
  const dropped = new Set(list(args.remove_jobs).map((name) => name.trim().toLowerCase()));
  if (newJobs.length > 0 || dropped.size > 0) {
    const kept = agent.personal.jobs.filter((job) => !dropped.has(job.name.toLowerCase()));
    const gone = agent.personal.jobs.filter((job) => dropped.has(job.name.toLowerCase()));
    if (gone.length < dropped.size) return { error: `${agent.name} has no job named ${[...dropped].filter((name) => !gone.some((job) => job.name.toLowerCase() === name)).join(", ")}` };
    patch.jobs = [...kept, ...newJobs];
    for (const job of newJobs) lines.push(`New job: ${job.name}: ${job.purpose}${job.schedule ? ` (runs ${job.schedule})` : ""}`);
    for (const job of gone) lines.push(`Remove job: ${job.name}`);
  }
  if (typeof args.add_instructions === "string" && args.add_instructions.trim()) {
    patch.instructions = [agent.systemPrompt, args.add_instructions.trim()].filter(Boolean).join("\n\n");
    lines.push(`Add to its instructions: ${args.add_instructions.trim()}`);
  }
  return { patch, lines };
}

/** The user's yes to this change: the card in the chat, their Approve from the
 *  inbox, or a needs-you result that parks the call there. */
async function userSaysYes(agent: PersonalAgentTemplate, change: Change, args: Record<string, unknown>, sessionId: string): Promise<true | ToolResult> {
  if (userGrantOf(args)) return true;
  const summary = `Change ${agent.name}:\n${change.lines.map((line) => `- ${line}`).join("\n")}`;
  const emit = onEventOf(args);
  if (!emit || unattendedCall(args)) return needsUser(err(`${summary}\nThis needs the user's yes, and nobody is here to give it.`), summary);
  const asked = await getApprovalManager().requestApprovalDetailed({
    toolName: "agent_change",
    toolCallId: toolCallIdOf(args) || `agent-change-${agent.id}`,
    sessionId,
    context: summary,
    args: { agent: agent.name, changes: change.lines },
    alwaysAsk: true,
    emit,
  });
  return asked.approved ? true : declined(`The user said no to changing ${agent.name}. Nothing was changed.`);
}

export function createAgentChangeTool(cron: CronService): ToolDefinition {
  return {
    name: "agent_change",
    description:
      "Change one of the user's personal agents when they ask: give or take away capabilities, add or remove jobs, add to its instructions. " +
      "Call it with only `agent` first to see the agent's jobs and every capability it could have, then decide what the job needs. " +
      "Every change waits for the user's yes on a card. Connectors (email, calendars) and its browser are the user's to switch in the agent's settings.",
    parameters: {
      type: "object",
      properties: {
        agent: { type: "string", description: "The personal agent's name (or id)" },
        add_capabilities: { type: "array", items: { type: "string" }, description: "Capability ids to give it" },
        remove_capabilities: { type: "array", items: { type: "string" }, description: "Capability ids to take away" },
        add_jobs: {
          type: "array",
          items: { type: "object", properties: { name: { type: "string" }, purpose: { type: "string" }, schedule: { type: "string", description: "cron (\"0 8 * * *\") or interval (\"1h\"); omit for on request" } }, required: ["purpose"] },
          description: "Jobs to add",
        },
        remove_jobs: { type: "array", items: { type: "string" }, description: "Names of jobs to remove" },
        add_instructions: { type: "string", description: "Text added to the end of its instructions" },
      },
      required: ["agent"],
    },
    async execute(args) {
      const sessionId = sessionIdOf(args) ?? "";
      if (boundAgentOf(sessionId)) return err("An agent cannot change an agent. Ask the user to do it in the main chat or in the agent's settings.");
      const agent = findAgent(String(args.agent ?? ""));
      if (!agent) return err(`No personal agent named "${String(args.agent ?? "")}". The sidebar's Agents section lists them.`);
      const change = buildChange(agent, args);
      if ("error" in change) return err(change.error);
      if (change.lines.length === 0) return ok(describeAgent(agent));
      const yes = await userSaysYes(agent, change, args, sessionId);
      if (yes !== true) return yes;
      try {
        const { broadcastAll } = await import("../chat-ws/index.js");
        await savePersonalAgentChange({ cron, broadcast: (frame) => broadcastAll(frame as Parameters<typeof broadcastAll>[0]) }, agent.id, change.patch);
      } catch (e) {
        if (e instanceof PersonalAgentError) return err(e.message);
        throw e;
      }
      return ok(`Changed ${agent.name}:\n${change.lines.map((line) => `- ${line}`).join("\n")}`);
    },
  };
}
