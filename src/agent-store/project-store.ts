// Project store — scoped isolation for agents. Projects hold a roster of
// agent template IDs plus optional secret/tool restrictions. Persisted
// to ~/.lax/agent-projects.json.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { projectsFile } from "./paths.js";
import { ProjectRosterStore, type ProjectRoster } from "../project-rosters.js";
import { readTrashRecord, trashRecord } from "../safe-delete.js";
import { EventBus } from "../event-bus.js";

export interface Project {
  id: string;
  name: string;
  description: string;
  workspace?: string;          // project-specific workspace directory
  /** Added from the sidebar's Code side: a folder code sessions work in
   *  (session/code-work-root.ts), listed there and not among chat projects. */
  codeFolder?: boolean;
  agentIds: string[];          // agent template IDs assigned to this project
  secretKeys?: string[];       // which secrets this project can access
  allowedTools?: string[];     // tool restrictions for this project's agents
  /** The owner's words for every chat in the project (project-instructions.ts,
   *  which is the one that sets it). No tool and no agent writes it. */
  instructions?: string;
  createdAt: number;
  updatedAt: number;
}

export class ProjectStore {
  private static instance: ProjectStore;
  private projects: Project[] = [];

  private constructor() { this.load(); this.seedStarterTemplates(); }

  static getInstance(): ProjectStore {
    if (!ProjectStore.instance) ProjectStore.instance = new ProjectStore();
    return ProjectStore.instance;
  }

  /** Seed starter project templates on first run */
  private seedStarterTemplates(): void {
    if (this.projects.length > 0) return; // Already has projects
    // Don't auto-create — just make templates available via API
  }

  private load(): void {
    try {
      if (existsSync(projectsFile())) {
        this.projects = JSON.parse(readFileSync(projectsFile(), "utf-8"));
      }
    } catch { this.projects = []; }
  }

  /** Every write of the project list goes through here, so this is the one
   *  place that announces it. */
  private persist(): void {
    writeFileSync(projectsFile(), JSON.stringify(this.projects, null, 2), "utf-8");
    void EventBus.emit("projects:changed", {});
  }

  create(project: Omit<Project, "id" | "createdAt" | "updatedAt">): Project {
    const existing = this.findByName(project.name);
    if (existing) {
      const err = new Error(`Project name '${project.name}' already exists (id: ${existing.id})`) as Error & { code?: string; existingId?: string };
      err.code = "PROJECT_NAME_EXISTS";
      err.existingId = existing.id;
      throw err;
    }
    const id = "proj-" + Date.now().toString(36) + "-" + randomBytes(3).toString("hex");
    const full: Project = { ...project, id, createdAt: Date.now(), updatedAt: Date.now() };
    this.projects.push(full);
    try {
      this.persist();
    } catch (e) {
      // Not saved, so not created: the caller is told it failed, and may undo
      // what it made for the project (routes/agents/new-code-folder.ts).
      this.projects = this.projects.filter(p => p !== full);
      throw e;
    }
    return full;
  }

  /** Case-insensitive, whitespace-trimmed name lookup. Used by the
   *  project_create tool and the HTTP POST /api/projects route to enforce
   *  unique project names — `create()` also throws on collision as a
   *  defense-in-depth backstop. The MCP path in particular relied on this
   *  because Claude CLI's multi-step tool loop kept re-issuing
   *  project_create after each step's text reply (the friendly "want me
   *  to add agents?" tool result read like incomplete work), and the
   *  store was happily minting a fresh proj-... id every time. */
  findByName(name: string): Project | null {
    const target = name.trim().toLowerCase();
    if (!target) return null;
    return this.projects.find(p => p.name.trim().toLowerCase() === target) || null;
  }

  get(id: string): Project | null {
    return this.projects.find(p => p.id === id) || null;
  }

  list(): Project[] {
    return [...this.projects].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  update(id: string, partial: Partial<Project>): Project | null {
    const p = this.projects.find(p => p.id === id);
    if (!p) return null;
    Object.assign(p, partial, { id, updatedAt: Date.now() });
    this.persist();
    return p;
  }

  delete(id: string): boolean {
    const removed = this.projects.find(p => p.id === id);
    if (!removed) return false;
    this.projects = this.projects.filter(p => p.id !== id);
    // Membership rows live in ProjectRosterStore, not on the Project. Pull them
    // out too: snapshot the whole project (container + roster) as one record so
    // a restore is complete, and don't leave the rows pointing at a dead project.
    const rosters = ProjectRosterStore.getInstance().removeProject(id);
    trashRecord(`project-${id}`, { project: removed, rosters });
    this.persist();
    return true;
  }

  /**
   * Put back a project `delete` snapshotted, container and roster together.
   *
   * The snapshot has been written since projects could be deleted, and until
   * now nothing read it: the bytes were on disk and no code could name the
   * file, so "recoverable" was true of the JSON and false of the product.
   * Returns null when no snapshot survives (never written, or swept after the
   * retention window), and refuses to clobber a live project with the same id.
   */
  restore(id: string): Project | null {
    if (this.projects.some(p => p.id === id)) return null;
    const snapshot = readTrashRecord<{ project: Project; rosters: ProjectRoster[] }>(`project-${id}`);
    if (!snapshot?.project) return null;
    this.projects.push(snapshot.project);
    const rosterStore = ProjectRosterStore.getInstance();
    for (const r of snapshot.rosters ?? []) {
      rosterStore.upsert(r.projectId, r.agentId, {
        ...(r.reportsTo ? { reportsTo: r.reportsTo } : {}),
        ...(r.heartbeatSchedule ? { heartbeatSchedule: r.heartbeatSchedule } : {}),
        ...(r.budget ? { budget: r.budget } : {}),
      });
    }
    this.persist();
    return snapshot.project;
  }

  /** Add an agent to a project */
  addAgent(projectId: string, agentId: string): boolean {
    const p = this.get(projectId);
    if (!p) return false;
    if (!p.agentIds.includes(agentId)) {
      p.agentIds.push(agentId);
      p.updatedAt = Date.now();
      this.persist();
    }
    return true;
  }

  /** Remove an agent from a project */
  removeAgent(projectId: string, agentId: string): boolean {
    const p = this.get(projectId);
    if (!p) return false;
    p.agentIds = p.agentIds.filter(id => id !== agentId);
    p.updatedAt = Date.now();
    this.persist();
    return true;
  }

  /** Get which project an agent belongs to.
   *
   * Post-L3, ProjectRosterStore is the source of truth for membership;
   * `Project.agentIds` is a vestigial denorm that drifted out of sync
   * (legacy migrations + the create endpoint accepting seed agentIds
   * both write rosters without rewriting the field in lockstep). Reads
   * go through the roster so getAgentProject can't lie even when the
   * field on disk is stale. Callers that need every project an agent
   * is in should use ProjectRosterStore.listByAgent directly. */
  getAgentProject(agentId: string): Project | null {
    const rosters = ProjectRosterStore.getInstance().listByAgent(agentId);
    if (rosters.length === 0) return null;
    return this.get(rosters[0].projectId);
  }

  /** Check if two agents are in the same project */
  sameProject(agentId1: string, agentId2: string): boolean {
    const p1 = this.getAgentProject(agentId1);
    const p2 = this.getAgentProject(agentId2);
    if (!p1 || !p2) return false;
    return p1.id === p2.id;
  }
}
