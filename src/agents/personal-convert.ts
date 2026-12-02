/**
 * Make a saved agent a personal agent, in place: it keeps its id, icon and
 * instructions, and its name unless the user gave it a new one (`name`:
 * "Olivia" made into "Donna"); `chatId` becomes its standing chat (a new chat,
 * or one of the user's own with its history; routes/agents/personal.ts checks
 * it). Its tools become a personal agent's starting kit, the way every personal
 * agent starts; access is then given in its settings. A built-in agent, or one
 * on a project's team, is refused: other parts of the app use those as they are.
 */
import { AgentTemplateStore, type AgentTemplate } from "../agent-store/index.js";
import { agentBindings } from "../session/agent-binding.js";
import { baseTools } from "./personal-capabilities.js";
import type { PersonalAgentJob } from "./types.js";
import {
  PersonalAgentError, isPersonalAgent, personalCheckedText, newPersonalJobId, parsePersonalInstructions, describePersonalJobs,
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
    personal: { jobs },
  }) as PersonalAgentTemplate;
  agentBindings().set(input.chatId, template.id);
  return personalAgentViewOf(template);
}
