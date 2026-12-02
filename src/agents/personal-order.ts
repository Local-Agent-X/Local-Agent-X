/**
 * The order the user put their personal agents in: the sidebar, the Agents
 * hub and the phone all list them this way, because each reads the one list
 * (/api/personal-agents, listPersonalAgents in personal.ts). The user sets it
 * by dragging an agent on the desktop (public/js/personal-agent-order.js);
 * an agent they never placed comes after the placed ones, by name, so a new
 * agent lands at the end of the user's order.
 */
import { AgentTemplateStore, type AgentTemplate } from "../agent-store/index.js";

/** The user's order first, then by name. */
export function byUserOrder(a: AgentTemplate, b: AgentTemplate): number {
  const oa = a.personal?.order ?? Number.POSITIVE_INFINITY;
  const ob = b.personal?.order ?? Number.POSITIVE_INFINITY;
  return oa !== ob ? oa - ob : a.name.localeCompare(b.name);
}

/**
 * Put the user's personal agents in the order of `ids`. An id that is not one
 * of their agents is ignored; an agent missing from `ids` keeps its place
 * after the ones named. Returns false when `ids` names none of their agents.
 */
export function reorderPersonalAgents(ids: readonly string[], store = AgentTemplateStore.getInstance()): boolean {
  const agents = store.list().filter((t) => !!t.personal);
  const known = new Set(agents.map((t) => t.id));
  const placed = [...new Set(ids)].filter((id) => known.has(id));
  if (placed.length === 0) return false;
  const rest = agents.filter((t) => !placed.includes(t.id)).sort(byUserOrder).map((t) => t.id);
  [...placed, ...rest].forEach((id, order) => {
    const template = store.get(id);
    if (template?.personal && template.personal.order !== order) store.update(id, { personal: { ...template.personal, order } });
  });
  return true;
}
