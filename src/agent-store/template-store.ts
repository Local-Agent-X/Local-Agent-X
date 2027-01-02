// Agent templates — the catalog of personas (Researcher, Coder,
// Reviewer, etc.). Persisted to ~/.lax/agent-templates.json with
// built-in defaults seeded on first run.
//
// Per-template provider strategy lets the canonical-op dispatcher decide
// whether to spawn a CLI subprocess or run in-process. Optional; templates
// without it use the lane default.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { templatesFile } from "./paths.js";
import { ProjectRosterStore } from "../project-rosters.js";
import { builtInTemplateDefaults, deepResearcherPromptRefresh } from "./template-defaults.js";
import { refreshTemplateTools } from "./template-tool-refresh.js";
import { renderPersonaPrompt, appBuilderPersonaRefresh } from "../tools/render-builder-prompt.js";
import { readTrashRecord, trashRecord } from "../safe-delete.js";
import { createLogger } from "../logger.js";
import type { AgentModelPin, PersonalAgentBlock } from "../agents/types.js";
import { agentBindings } from "../session/agent-binding.js";
import { forgetContacts } from "../session/agent-contacts.js";

const logger = createLogger("agent-store");

export type AgentExecStrategy = "cli-subprocess" | "in-canonical-sub-agent";

export interface AgentProviderStrategy {
  [providerId: string]: AgentExecStrategy | undefined;
  default?: AgentExecStrategy;
}

export interface AgentTemplate {
  id: string;
  name: string;
  role: string;
  systemPrompt: string;
  allowedTools: string[];
  description: string;
  icon?: string;
  /** True = spawn this agent inside an isolated git worktree of the LAX
   *  repo. Default false. See AgentDefinition.requiresWorktree for the
   *  canonical doc and AUDIT Cluster 11 for the migration. */
  requiresWorktree?: boolean;
  /** On a built-in: the default tools it has been brought up to, so a tool
   *  the default gains reaches it and one the user removed stays removed
   *  (template-tool-refresh.ts). Written only by the store. */
  defaultToolsSeen?: string[];
  /** Template-level default provider+model pin. Mirrors
   *  AgentDefinition.defaultModel — the catalog adapter copies it
   *  through. Chunk 4 owns the per-template seed values; this chunk
   *  only adds the field. */
  defaultModel?: AgentModelPin;
  /** On the built-in Manager: the pin it used to ship with was taken off once,
   *  so one here now is the user's. Written only by the store. */
  shippedPinDropped?: true;
  providerStrategy?: AgentProviderStrategy;
  /** Present on a personal agent (agents/personal.ts). Written only by that
   *  module: the generic template routes never set or change it. */
  personal?: PersonalAgentBlock;
  // Note: hired / reportsTo / heartbeatSchedule / heartbeatEnabled /
  // budget moved to ProjectRoster (src/project-rosters.ts) in the L3
  // persistence split — those are per-project membership facts, not
  // definition facts. Same agent in two projects has independent
  // metadata in each.
  createdAt: number;
  updatedAt: number;
}

export class AgentTemplateStore {
  private static instance: AgentTemplateStore | undefined;
  private templates: AgentTemplate[] = [];

  private constructor() { this.load(); this.migrateStripDeprecatedOrgFields(); this.migrateAppBuilderCodexStrategy(); this.migrateAppBuilderAnthropicStrategy(); this.migrateAppBuilderPersona(); this.migrateDeepResearcherMethod(); this.seedDefaults(); this.dropShippedManagerPin(); this.refreshBuiltInTools(); }

  /**
   * Strip deprecated org-membership fields from persisted templates.
   *
   * The L3 split moved `hired / reportsTo / heartbeatSchedule /
   * heartbeatEnabled / budget` from AgentTemplate to ProjectRoster, but
   * pre-L3 JSON on disk still carries them. The UI used to read
   * `template.hired` to render the HIRED badge, which lied whenever the
   * field outlived its roster counterpart (template hired flag never
   * cleared, no matching roster entry). Idempotent: a clean template is
   * left alone.
   */
  private migrateStripDeprecatedOrgFields(): void {
    const deprecated = ["hired", "reportsTo", "heartbeatSchedule", "heartbeatEnabled", "budget"] as const;
    let touched = false;
    for (const t of this.templates) {
      const tt = t as unknown as Record<string, unknown>;
      for (const k of deprecated) {
        if (k in tt) { delete tt[k]; touched = true; }
      }
    }
    if (touched) {
      this.persist();
      logger.info("[agents] stripped deprecated org-membership fields from persisted templates");
    }
  }

  /**
   * Move codex builds off the cli-subprocess path onto the in-canonical
   * default (HTTP, like grok). The codex CLI's advantage was the tuned
   * gpt-5.3-codex model, retired by OpenAI; gpt-5.5 in the codex CLI over-plans
   * and overruns the build wall-clock ceiling. Dropping the persisted codex
   * override lets it inherit `default`. anthropic keeps cli-subprocess (the
   * claude CLI stays fast). Idempotent: no codex override → left alone.
   */
  private migrateAppBuilderCodexStrategy(): void {
    const t = this.templates.find(x => x.id === "app-builder");
    if (t?.providerStrategy?.codex !== "cli-subprocess") return;
    delete t.providerStrategy.codex;
    t.updatedAt = Date.now();
    this.persist();
    logger.info("[agents] migrated app-builder: codex build path cli-subprocess → in-canonical");
  }

  /**
   * Move anthropic builds off the cli-subprocess path onto the in-canonical
   * default (LAX drives the tool loop; Claude inference runs over the
   * direct-HTTP OAuth path via app-build-adapter's preferDirectHttp). The
   * claude CLI build path was slower in practice, and the direct-HTTP inference
   * path didn't exist when the CLI was pinned. Mirrors the codex migration:
   * drop the persisted override so anthropic inherits `default`. Idempotent —
   * no anthropic override (already in-canonical) → left alone. To keep the CLI,
   * a user/template can re-set anthropic: "cli-subprocess" and this won't undo it
   * (it only strips the specific value it migrated away from).
   */
  private migrateAppBuilderAnthropicStrategy(): void {
    const t = this.templates.find(x => x.id === "app-builder");
    if (t?.providerStrategy?.anthropic !== "cli-subprocess") return;
    delete t.providerStrategy.anthropic;
    t.updatedAt = Date.now();
    this.persist();
    logger.info("[agents] migrated app-builder: anthropic build path cli-subprocess → in-canonical (direct-HTTP inference)");
  }

  /**
   * The Manager shipped pinned to a Claude model, which nobody had chosen: a
   * user without Claude had a Manager that could not run. Built-ins follow the
   * user's provider, so a stored copy still on a pin it shipped with loses it,
   * once. Any other pin is the user's, and so is the same one set after this.
   */
  private dropShippedManagerPin(): void {
    const t = this.templates.find(x => x.id === "builtin-manager");
    if (!t || t.shippedPinDropped) return;
    const pin = t.defaultModel;
    if (pin?.provider === "anthropic" && (pin.model === "claude-opus-4-7" || pin.model === "claude-opus-4-8")) {
      delete t.defaultModel;
      logger.info("[agents] builtin-manager follows the user's provider: dropped the Claude model it shipped with");
    }
    t.shippedPinDropped = true;
    this.persist();
  }

  /**
   * Refresh the app-builder systemPrompt from code on boot. The persona is
   * code-derived (renderPersonaPrompt), but seedDefaults only inserts built-ins
   * on first run — so edits to the persona never reached an already-seeded store
   * and the builder kept running a stale prompt. Only rewrites a template still
   * carrying the built-in opener; a fully-customized persona is left alone.
   * Idempotent: already current → no-op.
   */
  private migrateAppBuilderPersona(): void {
    const t = this.templates.find(x => x.id === "app-builder");
    if (!t) return;
    const next = appBuilderPersonaRefresh(t.systemPrompt, renderPersonaPrompt());
    if (next === null) return;
    t.systemPrompt = next;
    t.updatedAt = Date.now();
    this.persist();
    logger.info("[agents] refreshed app-builder persona from code");
  }

  /**
   * Move a saved Deep Researcher from its first prompt to the shared research
   * method (agency/research-method.ts). seedDefaults never touches an existing
   * template, so an already-seeded store kept the old, shallower prompt. Only
   * a prompt still starting with the old opening is rewritten, and only that
   * opening: the user's own prompt, or their edits after it, are left alone.
   */
  private migrateDeepResearcherMethod(): void {
    const t = this.templates.find(x => x.id === "builtin-deep-researcher");
    const next = t ? deepResearcherPromptRefresh(t.systemPrompt) : null;
    if (!t || next === null) return;
    t.systemPrompt = next;
    t.updatedAt = Date.now();
    this.persist();
    logger.info("[agents] moved the Deep Researcher to the shared research method");
  }

  /** Forget the loaded store, so the next getInstance reads the file again. */
  static _resetForTest(): void { AgentTemplateStore.instance = undefined; }

  static getInstance(): AgentTemplateStore {
    if (!AgentTemplateStore.instance) AgentTemplateStore.instance = new AgentTemplateStore();
    return AgentTemplateStore.instance;
  }

  private load(): void {
    try {
      if (existsSync(templatesFile())) {
        this.templates = JSON.parse(readFileSync(templatesFile(), "utf-8"));
      }
    } catch { this.templates = []; }
  }

  private persist(): void {
    writeFileSync(templatesFile(), JSON.stringify(this.templates, null, 2), "utf-8");
  }

  list(): AgentTemplate[] {
    return [...this.templates].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  get(id: string): AgentTemplate | null {
    return this.templates.find(t => t.id === id) || null;
  }

  /** Case-insensitive, whitespace-trimmed lookup. Used by agent_create
   *  to enforce one agent per display name. Same pattern as project-store
   *  uses — keeps the natural-key invariant at the store layer instead of
   *  scattered per-caller checks. */
  findByName(name: string): AgentTemplate | null {
    const target = name.trim().toLowerCase();
    if (!target) return null;
    return this.templates.find(t => t.name.trim().toLowerCase() === target) || null;
  }

  create(template: Omit<AgentTemplate, "id" | "createdAt" | "updatedAt">): AgentTemplate {
    const existing = this.findByName(template.name);
    if (existing) {
      const err = new Error(`Agent name '${template.name}' already exists (id: ${existing.id})`) as Error & { code?: string; existingId?: string };
      err.code = "AGENT_NAME_EXISTS";
      err.existingId = existing.id;
      throw err;
    }
    const id = "tpl-" + Date.now().toString(36) + "-" + randomBytes(3).toString("hex");
    const full: AgentTemplate = {
      ...template,
      id,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    this.templates.push(full);
    this.persist();
    return full;
  }

  update(id: string, partial: Partial<AgentTemplate>): AgentTemplate | null {
    const idx = this.templates.findIndex(t => t.id === id);
    if (idx < 0) return null;
    const previous = this.templates[idx];
    // Strictly increasing: a personal agent's version is this stamp, so two changes
    // in one millisecond, or after the clock went back, must not share it.
    this.templates[idx] = { ...previous, ...partial, id, updatedAt: Math.max(Date.now(), (previous.updatedAt || 0) + 1) };
    this.persist();
    return this.templates[idx];
  }

  delete(id: string): boolean {
    const removed = this.templates.find(t => t.id === id);
    const len = this.templates.length;
    this.templates = this.templates.filter(t => t.id !== id);
    if (this.templates.length < len) {
      if (removed) trashRecord(`agent-${id}`, removed); // recoverable agent definition
      this.persist();
      // A personal agent's standing chat becomes an ordinary chat with it gone.
      agentBindings().clearAgent(id);
      forgetContacts(id);
      return true;
    }
    return false;
  }

  /** Put back an agent definition `delete` snapshotted. The snapshot was
   *  write-only until now — nothing could read it back, so the "recoverable"
   *  in that comment was about the bytes, not about the product. Null when no
   *  snapshot survives; refuses to clobber a live id. */
  restore(id: string): AgentTemplate | null {
    if (this.templates.some(t => t.id === id)) return null;
    const snapshot = readTrashRecord<AgentTemplate>(`agent-${id}`);
    if (!snapshot?.id) return null;
    this.templates.push(snapshot);
    this.persist();
    return snapshot;
  }

  /** Seed built-in templates on first run (won't overwrite user edits) */
  private seedDefaults(): void {
    const defaults = builtInTemplateDefaults();

    const existingIds = new Set(this.templates.map(t => t.id));
    let added = 0;
    for (const d of defaults) {
      if (!existingIds.has(d.id)) {
        this.templates.push({ ...d, defaultToolsSeen: [...d.allowedTools], createdAt: Date.now(), updatedAt: Date.now() } as AgentTemplate);
        added++;
      }
    }
    if (added > 0) {
      this.persist();
      logger.info(`[agents] Seeded ${added} default agent templates`);
    }
  }

  /** Each built-in's tools follow its code default; the user's own changes
   *  to them stay (template-tool-refresh.ts). */
  private refreshBuiltInTools(): void {
    let touched = false;
    for (const d of builtInTemplateDefaults()) {
      const t = this.templates.find((x) => x.id === d.id);
      const change = t ? refreshTemplateTools(t, d.allowedTools) : null;
      if (!t || !change) continue;
      touched = true;
      if (!change.added.length && !change.removed.length) continue;
      t.updatedAt = Date.now();
      logger.info(`[agents] ${d.id} tools follow its default:${change.added.length ? ` + ${change.added.join(", ")}` : ""}${change.removed.length ? ` - ${change.removed.join(", ")}` : ""}`);
    }
    if (touched) this.persist();
  }

  /**
   * Backward-compat shim — "agents that are rostered in any project."
   * Pre-L3 this was templates with `hired: true`; post-L3 hire is
   * per-project so the equivalent question is "is this template on
   * any project's roster?" Use ProjectRosterStore.listByProject when
   * the caller knows which project; this method is for legacy global
   * views that haven't migrated yet (Team tab, agent_team_list,
   * agent_whoami).
   */
  listHired(): AgentTemplate[] {
    const rosteredIds = new Set(ProjectRosterStore.getInstance().listRosteredAgentIds());
    return this.templates.filter((t) => rosteredIds.has(t.id));
  }
}
