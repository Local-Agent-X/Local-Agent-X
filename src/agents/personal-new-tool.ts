/**
 * agent_new: the main chat making a personal agent (one on the Agents page,
 * with its own chat in the sidebar) when the user describes the one they want
 * ("set up an agent that keeps running these experiments every hour").
 *
 * The chat chooses its capabilities from the job: the ones it names, or, when
 * it names none, what personal-capability-suggest.ts reads from the job (never
 * a sensitive one, which only the user ticks). A capability missed now is
 * added later in the agent's settings or with agent_change. Nothing is made
 * until the user's yes: an approval card naming the agent, its job, its
 * schedule and every capability, or, with nobody watching, an item in the
 * inbox. What an agent holds is the user's call (personal.ts); this tool
 * carries the request to them, never past them.
 *
 * A job the user describes is work they want done, so the same yes sets the
 * job free to do the parts of it that stay on this computer: writing files
 * and running commands, when its capabilities carry them, each a line on the
 * card (owner decision 2026-12-19: a scheduled agent stopped at every file
 * write with nobody there to answer). Sending, changing connected services,
 * publishing and deleting still ask, and are freed in the agent's settings.
 *
 * agent_create is a different thing: a role saved for hand-offs (agent_spawn),
 * with no chat of its own.
 *
 * A tool has no ServerContext, so the server registers how a new agent's
 * standing chat is saved at boot (server/lifecycle.ts), as it registers the
 * linked-chat starter. A personal agent's chat or run never holds this tool
 * (its fence), and is refused here too: no agent makes an agent.
 */
import { randomBytes } from "node:crypto";
import { workOfArgs } from "../approval-decision.js";
import { laterWorkReason } from "../autonomy/later-work.js";
import { personalAgentProfile } from "../autonomy/profiles.js";
import type { ToolDefinition, ToolResult } from "../types.js";
import type { CronService } from "../cron/cron-service.js";
import { getApprovalManager } from "../approval-manager.js";
import { boundAgentOf } from "../session/agent-binding.js";
import { declined, err, needsUser, ok } from "../tools/result-helpers.js";
import { commandGrantOf, onEventOf, sessionIdOf, toolCallIdOf, unattendedCall, userGrantOf } from "../tool-execution/internal-args.js";
import { createPersonalAgent, deletePersonalAgent, PersonalAgentError } from "./personal.js";
import { CAPABILITIES, capabilityById, capabilityTools, type Capability } from "./personal-capabilities.js";
import { suggestCapabilities } from "./personal-capability-suggest.js";
import { classifyToolRisk } from "../autonomy/risk.js";
import { ACTION_TEXTS } from "../tool-execution/ask-texts.js";
import type { FreeableAction } from "./types.js";
import { badSchedule, PERSONAL_AGENTS_CHANGED_FRAME, savePersonalAgentChange } from "./personal-agent-save.js";

/** Saves an empty chat under `chatId`, titled with the agent's name. */
export type StandingChatSaver = (chatId: string, title: string) => Promise<void>;

let saveChat: StandingChatSaver | null = null;
export function setStandingChatSaver(saver: StandingChatSaver | null): void { saveChat = saver; }

type Suggest = (job: string) => Promise<Array<{ id: string; sensitive: boolean }>>;

interface Plan {
  name: string;
  job: string;
  instructions?: string;
  schedule?: string;
  icon?: string;
  capabilities: string[];
  /** The kinds of action the job runs without asking, set free by the same yes. */
  freed: FreeableAction[];
  /** Sensitive capabilities the job looked like it needed, left for the user to tick. */
  leftForUser: string[];
  lines: string[];
}

const ASKS = [{ kind: "tool-card" as const }];
const str = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/** What the job does without asking, as the card says it. Only actions that
 *  stay on this computer are freed by making the agent. */
const FREED_ON_CREATION: readonly FreeableAction[] = ["workspace-write", "shell"];
const freedLine = (action: FreeableAction): string => {
  const { doing, reach } = ACTION_TEXTS[action];
  return `Its job may ${doing} without asking each time${reach ? ` (${reach})` : ""}`;
};

/** The kinds of action the given capabilities' tools carry, of those freed on creation. */
function freedFor(capabilityIds: readonly string[]): FreeableAction[] {
  const risks = new Set(capabilityIds.flatMap((id) => capabilityTools(capabilityById(id) as Capability)).map((tool) => classifyToolRisk(tool)));
  return FREED_ON_CREATION.filter((action) => risks.has(action));
}

/** What will be made, or what is wrong with the request. */
async function planFor(args: Record<string, unknown>, suggest: Suggest): Promise<Plan | { error: string }> {
  const name = str(args.name);
  const job = str(args.job);
  if (!name) return { error: "name is required: what the user calls the agent" };
  if (!job) return { error: "job is required: what the agent does, in the user's words" };
  const schedule = str(args.schedule) || undefined;
  const refused = schedule ? badSchedule([{ schedule }]) : undefined;
  if (refused) return { error: refused };
  let capabilities: string[];
  let leftForUser: string[] = [];
  if (Array.isArray(args.capabilities)) {
    capabilities = [...new Set(args.capabilities.filter((id): id is string => typeof id === "string"))];
    const unknown = capabilities.filter((id) => !capabilityById(id));
    if (unknown.length > 0) return { error: `Not capabilities: ${unknown.join(", ")}. Choose from: ${CAPABILITIES.map((c) => c.id).join(", ")}.` };
  } else {
    const picks = await suggest(job);
    capabilities = picks.filter((pick) => !pick.sensitive).map((pick) => pick.id);
    leftForUser = picks.filter((pick) => pick.sensitive).map((pick) => pick.id);
  }
  const instructions = str(args.instructions) || undefined;
  const icon = str(args.icon) || undefined;
  const freed = schedule ? freedFor(capabilities) : [];
  const lines = [
    `Name: ${name}`,
    `Job: ${job}`,
    schedule ? `Runs on its own: ${schedule}` : "Runs when asked (no schedule)",
    ...capabilities.map((id) => `Give it: ${capabilityById(id)!.label}${capabilityById(id)!.sensitive ? " (this one reaches past its other limits)" : ""}`),
    ...freed.map(freedLine),
    ...(instructions ? [`Instructions: ${instructions}`] : []),
  ];
  return { name, job, capabilities, freed, leftForUser, lines, ...(instructions ? { instructions } : {}), ...(schedule ? { schedule } : {}), ...(icon ? { icon } : {}) };
}

/** The user's yes: the card in the chat, their Approve from the inbox, or a
 *  needs-you result that parks the call there. */
async function userSaysYes(plan: Plan, args: Record<string, unknown>, sessionId: string): Promise<true | ToolResult> {
  if (userGrantOf(args, ASKS) || commandGrantOf(args)) return true;
  const looser = laterWorkReason({ sessionId, ...workOfArgs(args) }, [{ of: "agent", name: plan.name, profile: personalAgentProfile(plan.freed) }]);
  const summary = `Make a new agent:\n${plan.lines.map((line) => `- ${line}`).join("\n")}${looser ? `\n\n${looser.reason}` : ""}`;
  const emit = onEventOf(args);
  if (!emit || unattendedCall(args)) return needsUser(err(`${summary}\nThis needs the user's yes, and nobody is here to give it.`), summary, ASKS);
  const asked = await getApprovalManager().requestApprovalDetailed({
    toolName: "agent_new",
    toolCallId: toolCallIdOf(args) || `agent-new-${plan.name}`,
    sessionId,
    context: summary,
    args: { agent: plan.name, changes: plan.lines },
    alwaysAsk: true,
    asks: ASKS,
    emit,
  });
  return asked.approved ? true : declined(`The user said no to making ${plan.name}. Nothing was made.`);
}

/** Make the agent, its chat and its schedule; undo the agent if any of it fails. */
async function make(plan: Plan, cron: CronService, broadcast: (frame: unknown) => void): Promise<void> {
  const chatId = `chat-${randomBytes(8).toString("hex")}`;
  const agent = createPersonalAgent({ name: plan.name, job: plan.job, icon: plan.icon, instructions: plan.instructions, capabilities: plan.capabilities, chatId });
  try {
    await saveChat!(chatId, agent.name);
    if (plan.schedule) {
      const freed = plan.freed.length > 0 ? { freed: { actions: plan.freed } } : {};
      await savePersonalAgentChange({ cron, broadcast, fromPhone: false }, agent.id, { jobs: agent.jobs.map((job) => ({ ...job, schedule: plan.schedule, ...freed })) });
    }
  } catch (e) {
    deletePersonalAgent(agent.id);
    throw e;
  }
  broadcast({ type: "chat_list_changed", at: Date.now() });
  broadcast(PERSONAL_AGENTS_CHANGED_FRAME);
}

export function createAgentNewTool(cron: CronService, suggest: Suggest = suggestCapabilities): ToolDefinition {
  const offered = CAPABILITIES.filter((c) => !c.base).map((c) => `${c.id} (${c.label}${c.sensitive ? "; reaches past its limits, only when the job cannot work without it" : ""})`).join(", ");
  return {
    name: "agent_new",
    description:
      "Make a new personal agent when the user asks for an agent, assistant or helper of their own: it appears on the Agents page with its own chat, and can run its job on a schedule without being asked. " +
      "Give it the capabilities its job needs (it always has web search and reading, memory lookup and a step list); leave capabilities out and they are chosen from the job. " +
      "Nothing is made until the user says yes on a card. Connectors (email, calendars) and its browser are switched on by the user in the agent's settings, and a capability missed now can be added there or with agent_change. " +
      "Not agent_create: that saves a role for hand-offs, with no chat of its own.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "What the user calls it (e.g. 'Rita')" },
        job: { type: "string", description: "What it does, in the user's words: the goal, how it works toward it, and when it should stop or report" },
        instructions: { type: "string", description: "Standing instructions: how it works, what to keep, what to report. Optional" },
        schedule: { type: "string", description: "When its job runs on its own: cron (\"0 * * * *\") or interval (\"30m\", \"1h\"). Omit to run only when asked" },
        capabilities: { type: "array", items: { type: "string" }, description: `Capability ids to give it: ${offered}` },
        icon: { type: "string", description: "Optional emoji" },
      },
      required: ["name", "job"],
    },
    async execute(args) {
      const sessionId = sessionIdOf(args) ?? "";
      if (boundAgentOf(sessionId)) return err("An agent cannot make an agent. Ask the user to do it in the main chat or with the + beside Agents.");
      if (!saveChat) return err("New agents cannot be made from a chat right now. The user can make one with the + beside Agents in the sidebar.");
      const plan = await planFor(args, suggest);
      if ("error" in plan) return err(plan.error);
      const yes = await userSaysYes(plan, args, sessionId);
      if (yes !== true) return yes;
      const { broadcastAll } = await import("../chat-ws/index.js");
      try {
        await make(plan, cron, (frame) => broadcastAll(frame as Parameters<typeof broadcastAll>[0]));
      } catch (e) {
        if (e instanceof PersonalAgentError) return err(e.message);
        throw e;
      }
      const left = plan.leftForUser.map((id) => capabilityById(id)!.label);
      return ok(
        `Made ${plan.name}. It is on the Agents page with its own chat.\n${plan.lines.map((line) => `- ${line}`).join("\n")}` +
        (left.length > 0 ? `\nThe job may also need: ${left.join(", ")}. These reach past an agent's limits, so only the user turns them on, in ${plan.name}'s settings.` : "") +
        "\nTell the user they can switch on connectors (email, calendars) and its browser in its settings, and add anything it turns out to need there.",
      );
    },
  };
}
