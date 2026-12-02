/**
 * A personal agent started from a role (a role template: built in, or one the
 * user or a chat saved; the hub's Roles for hand-offs).
 *
 *   - Under a name of its own ("Donna" from "Olivia", "Rita" from Researcher),
 *     it is a copy: the role's icon and instructions, and the role stays a
 *     role for chats and rooms to hand work to (`personalAgentFromRole`).
 *   - Under the role's own name, one of the user's saved roles becomes the
 *     agent in place (`convertToPersonalAgent`): it keeps its id, icon and
 *     instructions, and leaves the roles. Names are unique, so a copy cannot
 *     share its role's (a request by name would not know which is meant).
 *     A built-in role, or one on a project's team, never becomes an agent.
 * `chatId` becomes its standing chat either way (a new chat, or one of the
 * user's own with its history; routes/agents/personal.ts checks it). Its tools
 * are a personal agent's starting kit; access is then given in its settings.
 */
import { AgentTemplateStore, type AgentTemplate } from "../agent-store/index.js";
import { agentBindings } from "../session/agent-binding.js";
import { baseTools } from "./personal-capabilities.js";
import type { PersonalAgentJob } from "./types.js";
import {
  PersonalAgentError, createPersonalAgent, isPersonalAgent, personalCheckedText, newPersonalJobId, parsePersonalInstructions, describePersonalJobs,
  personalAgentViewOf, PERSONAL_NAME_MAX, PERSONAL_TEXT_MAX, type PersonalAgentTemplate, type PersonalAgentView,
} from "./personal.js";

/** The new name a saved agent takes as it becomes a personal agent, or null to keep its own. */
function renameOnConvert(current: AgentTemplate | null | undefined, name: unknown, store: AgentTemplateStore): string | null {
  if (!current || name === undefined || (typeof name === "string" && name.trim() === current.name)) return null;
  const wanted = personalCheckedText(name, "name", PERSONAL_NAME_MAX);
  const taken = store.findByName(wanted);
  if (taken && taken.id !== current.id) throw new PersonalAgentError(`An agent named "${wanted}" already exists`, 409);
  return wanted;
}

export function convertToPersonalAgent(
  input: { templateId: string; job?: unknown; name?: unknown; chatId: string; onATeam: boolean },
  store = AgentTemplateStore.getInstance(),
): PersonalAgentView {
  const current = store.get(input.templateId);
  if (!current) throw new PersonalAgentError("No such agent", 404);
  if (isPersonalAgent(current)) throw new PersonalAgentError(`${current.name} is already a personal agent`, 409);
  if (current.id.startsWith("builtin-")) throw new PersonalAgentError(`${current.name} is built into LAX; create a new agent and give it these instructions instead`, 409);
  if (input.onATeam) throw new PersonalAgentError(`${current.name} is on a project's team; take it off the team first`, 409);
  const renamed = renameOnConvert(current, input.name, store);
  const purpose = typeof input.job === "string" && input.job.trim()
    ? personalCheckedText(input.job, "what the agent's job is", PERSONAL_TEXT_MAX)
    : (current.description.trim() || `Work as ${current.name}`).slice(0, PERSONAL_TEXT_MAX);
  const jobs: PersonalAgentJob[] = [{ id: newPersonalJobId(), name: purpose.slice(0, PERSONAL_NAME_MAX), purpose }];
  const template = store.update(current.id, {
    ...(renamed ? { name: renamed } : {}),
    systemPrompt: parsePersonalInstructions(current.systemPrompt ?? ""),
    description: describePersonalJobs(jobs),
    allowedTools: baseTools(),
    personal: { jobs, chatId: input.chatId },
  }) as PersonalAgentTemplate;
  agentBindings().set(input.chatId, template.id);
  return personalAgentViewOf(template);
}

/** Start a personal agent from a role: a copy under a name of its own, or the role itself under its own name. */
export function personalAgentFromRole(
  input: { templateId: string; job?: unknown; name?: unknown; chatId: string; onATeam: boolean },
  store = AgentTemplateStore.getInstance(),
): PersonalAgentView {
  const role = store.get(input.templateId);
  if (!role) throw new PersonalAgentError("No such role", 404);
  if (isPersonalAgent(role)) throw new PersonalAgentError(`${role.name} is already a personal agent`, 409);
  const name = typeof input.name === "string" ? input.name.trim() : "";
  const keepsName = name === "" || name.toLowerCase() === role.name.toLowerCase();
  if (keepsName && role.id.startsWith("builtin-")) throw new PersonalAgentError(`Give the agent a name of its own: the ${role.name} role stays built into LAX`, 400);
  if (keepsName) return convertToPersonalAgent(input, store);
  const job = typeof input.job === "string" && input.job.trim() ? input.job : (role.description.trim() || `Work as ${role.name}`);
  return createPersonalAgent({ name, job, icon: role.icon, instructions: role.systemPrompt ?? "", chatId: input.chatId }, store);
}

/**
 * The other way: save one of the user's agents as a role (its instructions,
 * icon and tools, under a name of its own), for chats and rooms to hand work
 * to and for new agents to start from. The agent stays as it is.
 */
export function roleFromPersonalAgent(agentId: string, name: unknown, store = AgentTemplateStore.getInstance()): AgentTemplate {
  const agent = store.get(agentId);
  if (!isPersonalAgent(agent)) throw new PersonalAgentError("No such agent", 404);
  const roleName = personalCheckedText(name, "the role's name", PERSONAL_NAME_MAX);
  if (store.findByName(roleName)) throw new PersonalAgentError(`Something is already called "${roleName}": give the role another name`, 409);
  const slug = roleName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "role";
  return store.create({
    name: roleName,
    role: slug,
    description: agent.description,
    systemPrompt: agent.systemPrompt ?? "",
    allowedTools: [...agent.allowedTools],
    ...(agent.icon ? { icon: agent.icon } : {}),
  });
}
