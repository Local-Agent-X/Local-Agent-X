/**
 * Canonical agent catalog — single source of truth for "what agents
 * exist": the template store (src/agent-store/template-store.ts), which holds
 * the built-in roles seeded from src/agent-store/template-defaults.ts plus
 * the user's own templates in ~/.lax/agent-templates.json.
 *
 * Read-through: writes go to AgentTemplateStore; this module only reads
 * and resolves, by id, role or display name, optionally scoped to a
 * project's roster.
 */

import type { AgentDefinition, InvokeScope } from "./types.js";
import type { AgentTemplate } from "../agent-store/index.js";
import { AgentTemplateStore, ProjectStore } from "../agent-store/index.js";
import { ProjectRosterStore } from "../project-rosters.js";

/** Adapter: AgentTemplate -> canonical AgentDefinition. Strips
 *  org metadata (hired, reportsTo, heartbeat, budget) — those belong on
 *  OrganizationMember, not on the definition. */
function templateToDefinition(t: AgentTemplate): AgentDefinition {
  return {
    id: t.id,
    name: t.name,
    role: t.role,
    systemPrompt: t.systemPrompt,
    allowedTools: t.allowedTools,
    description: t.description,
    icon: t.icon,
    defaultModel: t.defaultModel,
  };
}

export class AgentCatalog {
  private static instance: AgentCatalog | null = null;

  static getInstance(): AgentCatalog {
    if (!AgentCatalog.instance) AgentCatalog.instance = new AgentCatalog();
    return AgentCatalog.instance;
  }

  /** Test-only: reset the singleton so fixtures don't bleed between
   *  cases. Production code never calls this. */
  static _resetForTest(): void {
    AgentCatalog.instance = null;
  }

  /**
   * Return every agent definition the system knows about, deduped by
   * id, in the template store's order.
   *
   * Re-reads the store on each call. Cheap (in-memory) and keeps the
   * catalog hot-reload friendly.
   *
   * When `scope` is provided, the result is filtered to the project's
   * roster. Definitions are matched against the roster by id. This is
   * the DISPLAY view ("your team here") — used by `agent_list`. A scope
   * pointing at a non-existent project, or a project with an empty
   * roster, yields an empty list: there is genuinely no team to show.
   * A roster entry pointing at a non-existent agent id is silently
   * skipped — the catalog is the source of truth for what exists; the
   * roster only declares membership.
   *
   * NOTE: roster scoping here is for DISPLAY + org-chart, NOT access
   * control. The spawn path (`get`) deliberately falls back to the full
   * catalog when a scoped lookup is empty — see `get` below.
   */
  list(scope?: InvokeScope): AgentDefinition[] {
    const out: AgentDefinition[] = [];
    const seenIds = new Set<string>();

    const templates = AgentTemplateStore.getInstance().list();
    for (const t of templates) {
      const def = templateToDefinition(t);
      if (seenIds.has(def.id)) continue;
      seenIds.add(def.id);
      out.push(def);
    }

    if (!scope) return out;
    const project = ProjectStore.getInstance().get(scope.projectId);
    if (!project) return [];
    // Post-L3, roster is the source of truth for membership; Project.agentIds
    // is a vestigial denorm that drifts when hire paths skip addAgent (legacy
    // migration, etc.). Read the rosters directly so a stale field can't filter
    // catalog visibility incorrectly.
    const rosterIds = new Set(
      ProjectRosterStore.getInstance().listByProject(scope.projectId).map((r) => r.agentId),
    );
    return out.filter((d) => rosterIds.has(d.id));
  }

  /** Look up by canonical id (template id OR "builtin-<role>") OR by
   *  role slug, for RESOLVE-TO-SPAWN. Returns undefined only when the
   *  id/role matches nothing in the entire catalog.
   *
   *  Projects are an ORGANIZATIONAL grouping, not a hard permission
   *  boundary. So scope is a PREFERENCE here, not a gate: we first try
   *  to resolve within the scoped roster, but if that yields nothing —
   *  because the project is missing/unknown (e.g. a stale project_id
   *  passed by the model), the roster is empty (a brand-new project that
   *  can't yet bootstrap its CEO), or the requested agent simply isn't
   *  on the roster — we FALL BACK to the full unscoped catalog instead
   *  of failing the spawn. The display path (`list(scope)`) stays
   *  roster-scoped so "your team here" remains meaningful; only spawn
   *  resolution degrades softly.
   *
   *  Future enhancement (intentionally NOT done here — unresolved
   *  product decision): when a fallback resolves an agent that wasn't on
   *  the project's roster, optionally auto-add it to the roster on spawn.
   *
   *  Accepting both id and role is intentional: legacy callers pass
   *  roles ("researcher"); newer callers should pass canonical ids
   *  ("tpl-..." or "builtin-researcher"). Both must work during the
   *  migration. Id wins on ambiguity. */
  get(idOrRole: string, scope?: InvokeScope): AgentDefinition | undefined {
    // id / role match exactly; display name matches case-insensitively so an
    // orchestrator that guesses "Supplement Trends Researcher" resolves the
    // same agent as the "supplement-trends-researcher" slug. id/role win.
    const name = idOrRole.trim().toLowerCase();
    const match = (d: AgentDefinition) =>
      d.id === idOrRole || d.role === idOrRole || d.name?.trim().toLowerCase() === name;
    const scoped = this.list(scope);
    const hit = scoped.find((d) => d.id === idOrRole)
      ?? scoped.find((d) => d.role === idOrRole)
      ?? scoped.find(match);
    if (hit) return hit;
    if (!scope) return undefined; // already searched the full catalog
    // Soft fallback: resolve against the full, unscoped catalog so a
    // missing/empty/non-member project can't block a legitimate spawn.
    const all = this.list();
    return all.find((d) => d.id === idOrRole)
      ?? all.find((d) => d.role === idOrRole)
      ?? all.find(match);
  }
}
