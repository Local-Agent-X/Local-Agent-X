import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { atomicWriteFileSync } from "../util/json-store.js";
import { join, resolve } from "node:path";

import { getLaxDir } from "../lax-data-dir.js";
import { moveToTrash } from "../safe-delete.js";
import { pathIsWithin } from "../security/layer/path-within.js";
import { tombstoneAppEagerly } from "../sync/tombstones.js";
import { readAuditLog, readGlobalAuditLog, writeAuditEntry } from "./audit.js";
import { consumeEvents, getUnconsumedEvents, pushEvent, readAppEvents } from "./events-store.js";
import { migrateFromDashboards } from "./migration.js";
import { appsDir, auditDir, appDir, defPath, ensureDir, eventsPath, statePath } from "./paths.js";
import { type AccessResult, checkAccess } from "./permissions.js";
import { RateLimiter } from "./rate-limiter.js";
import type { StateChange } from "./state-changes.js";
import {
  applyStateChanges,
  consumeActions,
  getPendingActions,
  queueAction,
  readState,
  updateComponentValues,
  writeState,
} from "./state-store.js";
import {
  type AccessLevel,
  type AppDefinition,
  type AppEvent,
  type AppState,
  type AuditEntry,
  MAX_APPS_TOTAL,
  type QueuedAction,
} from "./types.js";
import { validateAppDefinition } from "./validation.js";
import { createLogger } from "../logger.js";
import { stopDevServer } from "../tools/dev-server.js";

const logger = createLogger("app-runtime");

export class AppRegistry {
  private static instance: AppRegistry;
  private stateRateLimiter = new RateLimiter(60, 60_000);
  private eventRateLimiter = new RateLimiter(120, 60_000);
  private migrated = false;

  private constructor() {
    ensureDir(appsDir());
    ensureDir(auditDir());
    this.runMigration();
  }

  static getInstance(): AppRegistry {
    if (!AppRegistry.instance) {
      AppRegistry.instance = new AppRegistry();
    }
    return AppRegistry.instance;
  }

  private runMigration(): void {
    if (this.migrated) return;
    this.migrated = true;
    migrateFromDashboards((appId, actor, action, details) => writeAuditEntry(appId, actor, action, details));
  }

  // ── Audit ──

  getAuditLog(appId: string, limit = 50): AuditEntry[] {
    return readAuditLog(appId, limit);
  }

  getGlobalAuditLog(limit = 100): AuditEntry[] {
    return readGlobalAuditLog(limit);
  }

  // ── Permission Checks ──

  checkAccess(appId: string, actor: string, requiredLevel: AccessLevel): AccessResult {
    return checkAccess(this.get(appId), actor, requiredLevel);
  }

  // ── CRUD ──

  create(def: AppDefinition, actor = "user"): { app?: AppDefinition; error?: string } {
    const validation = validateAppDefinition(def);
    if (!validation.valid) return { error: `Validation failed: ${validation.errors.join("; ")}` };

    const existing = this.list();
    if (existing.length >= MAX_APPS_TOTAL) return { error: `App limit reached (max ${MAX_APPS_TOTAL})` };

    if (this.get(def.id)) return { error: `App "${def.id}" already exists` };

    def.status = def.status || "active";
    def.version = 1;
    def.permissions = def.permissions || {
      owner: actor,
      visibility: "team",
      allowedAgents: [],
      accessLevels: {},
    };
    def.createdAt = def.createdAt || Date.now();
    def.updatedAt = Date.now();

    const dir = appDir(def.id);
    mkdirSync(dir, { recursive: true });
    atomicWriteFileSync(defPath(def.id), JSON.stringify(def, null, 2));

    const state: AppState = {
      componentValues: {},
      actionQueue: [],
      metadata: { lastAgentUpdate: Date.now(), lastUserUpdate: 0, version: 1 },
    };
    atomicWriteFileSync(statePath(def.id), JSON.stringify(state, null, 2));
    atomicWriteFileSync(eventsPath(def.id), "[]");

    writeAuditEntry(def.id, actor, "app:create", {
      name: def.name,
      components: def.components.length,
      layout: def.layout.type,
      visibility: def.permissions.visibility,
    });

    return { app: def };
  }

  get(id: string): AppDefinition | null {
    const p = defPath(id);
    if (!existsSync(p)) return null;
    try { return JSON.parse(readFileSync(p, "utf-8")); }
    catch (e) {
      // Corrupted app definition surfaces to the caller as "not found",
      // which then shows "App not found" / "Access denied" in the UI —
      // very confusing when the file exists but is unreadable. Log so
      // a corrupted JSON in ~/.lax/apps/<id>/definition.json is debuggable.
      logger.warn(`failed to parse app definition ${id}: ${(e as Error).message}`);
      return null;
    }
  }

  update(id: string, partial: Partial<AppDefinition>, actor = "user"): { app?: AppDefinition; error?: string } {
    const existing = this.get(id);
    if (!existing) return { error: "App not found" };

    const access = this.checkAccess(id, actor, "write");
    if (!access.allowed) return { error: access.reason || "Access denied" };

    if (partial.components) {
      const validation = validateAppDefinition({ ...existing, ...partial });
      if (!validation.valid) return { error: `Validation failed: ${validation.errors.join("; ")}` };
    }

    const updated: AppDefinition = {
      ...existing,
      ...partial,
      id,
      version: existing.version + 1,
      updatedAt: Date.now(),
      permissions: partial.permissions
        ? { ...existing.permissions, ...partial.permissions }
        : existing.permissions,
    };
    atomicWriteFileSync(defPath(id), JSON.stringify(updated, null, 2));

    writeAuditEntry(id, actor, "app:update", {
      version: updated.version,
      changed: Object.keys(partial),
    });

    return { app: updated };
  }

  // Removes the registry dir AND (with opts.workspaceDir) the workspace dir + eager tombstone.
  async delete(id: string, actor = "user", opts?: { workspaceDir?: string }): Promise<{
    deleted: boolean;
    registry: boolean;
    workspace: boolean;
    error?: string;
  }> {
    // The id names one directory under apps/ and nothing else: an empty id,
    // "." or "x/.." resolves to the apps folder itself and "../x" to its
    // sibling, and every step below (the dev-server record, the registry dir,
    // the trash move) is keyed on it. Judged before any of them runs. Looser
    // than the id app_create mints, on purpose: a folder a person made by
    // hand under apps/ is still theirs to delete.
    if (!id || id === "." || id === ".." || /[\\/]/.test(id)) {
      return { deleted: false, registry: false, workspace: false, error: `Invalid app id "${id}": an app id is its folder name under apps/` };
    }
    const def = this.get(id);
    const wsAppDir = opts?.workspaceDir
      ? resolve(opts.workspaceDir, "apps", id)
      : null;
    const wsAppsRoot = opts?.workspaceDir
      ? resolve(opts.workspaceDir, "apps")
      : null;
    const wsAppExists = !!(wsAppDir && wsAppsRoot && wsAppDir !== wsAppsRoot && pathIsWithin(wsAppsRoot, wsAppDir) && existsSync(wsAppDir));

    if (!def && !wsAppExists) return { deleted: false, registry: false, workspace: false, error: "App not found" };

    // Stop any registered full-stack backend for this app and forget its record
    // + connector, so nothing keeps running against a deleted app.
    try { stopDevServer(id, {}, { forget: true }); } catch { /* best-effort */ }

    if (def) {
      const access = this.checkAccess(id, actor, "admin");
      if (!access.allowed) return { deleted: false, registry: false, workspace: false, error: access.reason || "Access denied" };
      writeAuditEntry(id, actor, "app:delete", { name: def.name });
    }

    let registryDeleted = false;
    if (def) {
      try {
        // The app's stored definition, state and events: to LAX's own recycle
        // bin (not the OS one, where a folder named after an id is no use),
        // like its files below, so a delete is undone by restoring both.
        await moveToTrash(appDir(id), `app_delete:${id}:registry`, { appTrashOnly: true });
        registryDeleted = true;
      } catch (e) {
        logger.warn(`failed to remove registry dir for ${id}: ${(e as Error).message}`);
      }
    }

    let workspaceDeleted = false;
    if (wsAppExists && wsAppDir) {
      try {
        // Recycle bin, not perma-delete: the workspace dir holds the user's app
        // files (index.html etc.). Recoverable from ~/.lax/trash.
        await moveToTrash(wsAppDir, `app_delete:${id}`);
        workspaceDeleted = true;
      } catch (e) {
        logger.warn(`failed to remove workspace dir for ${id}: ${(e as Error).message}`);
      }
      if (workspaceDeleted) {
        try {
          const syncDir = join(getLaxDir(), "sync-repo");
          if (existsSync(syncDir)) tombstoneAppEagerly(syncDir, id);
        } catch (e) {
          logger.warn(`eager tombstone write failed for ${id}: ${(e as Error).message}`);
        }
      }
    }

    return { deleted: registryDeleted || workspaceDeleted, registry: registryDeleted, workspace: workspaceDeleted };
  }

  list(actor?: string): AppDefinition[] {
    ensureDir(appsDir());
    const dirs = readdirSync(appsDir(), { withFileTypes: true }).filter(d => d.isDirectory() && d.name !== "_audit");
    const results: AppDefinition[] = [];
    for (const d of dirs) {
      const def = this.get(d.name);
      if (!def) continue;
      if (actor) {
        const access = this.checkAccess(d.name, actor, "read");
        if (!access.allowed) continue;
      }
      results.push(def);
    }
    return results.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  // ── Lifecycle ──

  suspend(id: string, actor = "user"): { success: boolean; error?: string } {
    const access = this.checkAccess(id, actor, "admin");
    if (!access.allowed) return { success: false, error: access.reason };
    const result = this.update(id, { status: "suspended" }, actor);
    if (result.error) return { success: false, error: result.error };
    writeAuditEntry(id, actor, "app:suspend", {});
    return { success: true };
  }

  activate(id: string, actor = "user"): { success: boolean; error?: string } {
    const access = this.checkAccess(id, actor, "admin");
    if (!access.allowed) return { success: false, error: access.reason };
    const result = this.update(id, { status: "active" }, actor);
    if (result.error) return { success: false, error: result.error };
    writeAuditEntry(id, actor, "app:activate", {});
    return { success: true };
  }

  archive(id: string, actor = "user"): { success: boolean; error?: string } {
    const access = this.checkAccess(id, actor, "admin");
    if (!access.allowed) return { success: false, error: access.reason };
    const result = this.update(id, { status: "archived" }, actor);
    if (result.error) return { success: false, error: result.error };
    writeAuditEntry(id, actor, "app:archive", {});
    return { success: true };
  }

  // ── State Management ──

  getState(id: string): AppState | null {
    return readState(id);
  }

  setState(id: string, state: AppState): void {
    writeState(id, state);
  }

  updateComponentValues(id: string, values: Record<string, unknown>, actor = "user", actionId?: string): { state?: AppState; error?: string; duplicate?: boolean } {
    return updateComponentValues(id, values, actor, this.stateRateLimiter, writeAuditEntry, actionId);
  }

  /** Changes that name the versions they were based on (state-changes.ts). */
  applyStateChanges(id: string, changes: readonly StateChange[], actor = "user"): ReturnType<typeof applyStateChanges> {
    return applyStateChanges(id, changes, actor, this.stateRateLimiter, writeAuditEntry);
  }

  queueAction(id: string, action: string, target?: string, value?: unknown, actor = "user"): { action?: QueuedAction; error?: string } {
    return queueAction(id, action, target, value, actor, writeAuditEntry);
  }

  consumeActions(id: string, actionIds: string[]): void {
    consumeActions(id, actionIds);
  }

  getPendingActions(id: string): QueuedAction[] {
    return getPendingActions(id);
  }

  // ── Events ──

  getEvents(id: string, since?: number): AppEvent[] {
    return readAppEvents(id, since);
  }

  pushEvent(id: string, event: Omit<AppEvent, "id" | "timestamp" | "consumed">, _actor = "user"): { event?: AppEvent; error?: string } {
    return pushEvent(id, event, this.eventRateLimiter);
  }

  consumeEvents(id: string, eventIds: string[]): void {
    consumeEvents(id, eventIds);
  }

  getUnconsumedEvents(id: string): AppEvent[] {
    return getUnconsumedEvents(id);
  }

  // ── Permissions Management ──

  grantAccess(appId: string, agentId: string, level: AccessLevel, actor = "user"): { success: boolean; error?: string } {
    const def = this.get(appId);
    if (!def) return { success: false, error: "App not found" };

    const access = this.checkAccess(appId, actor, "admin");
    if (!access.allowed) return { success: false, error: access.reason };

    if (!def.permissions.allowedAgents.includes(agentId)) {
      def.permissions.allowedAgents.push(agentId);
    }
    def.permissions.accessLevels[agentId] = level;
    atomicWriteFileSync(defPath(appId), JSON.stringify(def, null, 2));

    writeAuditEntry(appId, actor, "access:grant", { agentId, level });
    return { success: true };
  }

  revokeAccess(appId: string, agentId: string, actor = "user"): { success: boolean; error?: string } {
    const def = this.get(appId);
    if (!def) return { success: false, error: "App not found" };

    const access = this.checkAccess(appId, actor, "admin");
    if (!access.allowed) return { success: false, error: access.reason };

    def.permissions.allowedAgents = def.permissions.allowedAgents.filter(a => a !== agentId);
    delete def.permissions.accessLevels[agentId];
    atomicWriteFileSync(defPath(appId), JSON.stringify(def, null, 2));

    writeAuditEntry(appId, actor, "access:revoke", { agentId });
    return { success: true };
  }
}
