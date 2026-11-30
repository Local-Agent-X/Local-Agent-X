import { readFileSync, existsSync, mkdirSync, readdirSync, realpathSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { getLaxDir } from "./lax-data-dir.js";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { pluginRestoreFailure, registeredPluginItem, safeLifecyclePersistenceError, safePluginId, type PluginListItem } from "./plugin-system/lifecycle-status.js";
import { parsePluginManifest, pluginManifestMetadata, type PluginManifest } from "./plugin-system/manifest.js";
import { createPluginRegistryStore, isPluginRegistryContentError, isPluginRegistryUnavailableError, normalizePluginRegistryUnavailable, pluginRegistryEntry, withPluginRegistryEntry, type PluginRegistry, type PluginRegistryStore } from "./plugin-system/registry-store.js";
import { verifyPublisherSignature, type TrustLevel } from "./plugin-system/publisher-trust.js";
import { admitPlugin, keepLoadedUnlessRevoked } from "./plugin-system/integrity.js";
import { pluginEntryPath } from "./plugin-system/plugin-tree-hash.js";
import { buildPluginList } from "./plugin-system/list-items.js";
import type { PluginRestoreFailure } from "./plugin-system/list-items.js";
import { MissingPluginSecretsError, PluginSecretLifecycle, type SecretAvailabilityPort } from "./plugin-system/secret-requirements.js";
import type { PluginToolSurfacePort, PreparedPluginToolActivation } from "./plugin-system/tool-surface.js";
export type { PluginListItem, PluginLifecycleStatus } from "./plugin-system/lifecycle-status.js";
export type { PluginContributions, PluginManifest } from "./plugin-system/manifest.js";
export { readTrustedPublishers, verifyPublisherSignature, type PublisherSignatureVerdict, type TrustedPublisher, type TrustedPublishersFile, type TrustLevel } from "./plugin-system/publisher-trust.js";
import { createLogger } from "./logger.js";
const logger = createLogger("plugin-system");
interface LoadedPlugin {
  manifest: PluginManifest;
  module: Record<string, unknown>;
  path: string;
  trustLevel: TrustLevel;
  manifestHash: string;
  /** The entry hash it was admitted with, which a retry checks against the revocation list. */
  entryHash: string;
}
const pluginsDir = (): string => join(getLaxDir(), "plugins");
const registryPath = (): string => join(pluginsDir(), "registry.json");
function ensurePluginsDir(): void {
  if (!existsSync(pluginsDir())) mkdirSync(pluginsDir(), { recursive: true });
}
export class PluginManager {
  private loaded = new Map<string, LoadedPlugin>();
  private restoreErrors = new Map<string, PluginRestoreFailure>();
  private lastRegistry: PluginRegistry | undefined;
  private registryFailure: "invalid" | "unavailable" | undefined;
  private toolSurface: PluginToolSurfacePort | undefined;
  private secretLifecycle = new PluginSecretLifecycle();
  constructor(private registryStore: PluginRegistryStore = createPluginRegistryStore(registryPath())) {}
  private readRegistry(): PluginRegistry {
    try { const registry = this.registryStore.read(); this.lastRegistry = registry; this.registryFailure = undefined; return registry; }
    catch (error) {
      this.registryFailure = isPluginRegistryContentError(error) ? "invalid" : "unavailable";
      if (this.registryFailure !== "invalid") throw normalizePluginRegistryUnavailable("read", error);
      for (const id of this.loaded.keys()) {
        try { this.toolSurface?.deactivate(id); } catch { /* canonical surface revokes before reporting cleanup errors */ }
        this.secretLifecycle.clear(id);
      }
      this.loaded.clear();
      throw error;
    }
  }
  private writeRegistry(registry: PluginRegistry, action: "load" | "disable"): void {
    try { this.registryStore.write(registry); }
    catch (error) { throw normalizePluginRegistryUnavailable("write", error, safeLifecyclePersistenceError(action)); }
  }
  bindToolSurface(surface: PluginToolSurfacePort): void {
    if (this.toolSurface && this.toolSurface !== surface) throw new Error("Plugin tool surface is already bound");
    this.toolSurface = surface; }
  bindSecretAvailability(availability: SecretAvailabilityPort): void {
    this.secretLifecycle.bind(availability);
    availability.onAvailabilityChange?.((change) => {
      if (change.type === "deleted") this.onSecretDeleted(change.name); else void this.onSecretAdded(change.name);
    });
  }
  async loadPlugin(pluginPath: string): Promise<PluginManifest> { return this.loadPluginAtPath(pluginPath); }
  private async loadPluginAtPath(pluginPath: string,
    expectedRegistration?: { id: string; entryHash: string; manifestHash?: string; enable?: boolean },
    inspectSecretRequirements = false): Promise<PluginManifest> {
    const resolvedPath = resolve(pluginPath);
    const realPluginsDir = realpathSync(pluginsDir());
    const rel = relative(realPluginsDir, resolvedPath);
    if (rel.startsWith("..") || relative(realPluginsDir, resolvedPath) !== rel) {
      throw new Error(`Plugin path must be within ${pluginsDir()}. Got: ${pluginPath}`);
    }

    const manifestPath = join(resolvedPath, "manifest.json");
    if (!existsSync(manifestPath)) {
      throw new Error(`No manifest.json found at ${pluginPath}`);
    }

    let raw: unknown;
    let manifestContent: string;
    let preparedTools: PreparedPluginToolActivation | null = null;
    try {
      manifestContent = readFileSync(manifestPath, "utf-8");
      raw = JSON.parse(manifestContent);
    } catch {
      throw new Error(`Invalid JSON in manifest at ${manifestPath}`);
    }

    let manifest: PluginManifest;
    try {
      manifest = parsePluginManifest(raw);
    } catch {
      throw new Error(`Invalid manifest at ${manifestPath}. ` +
        "Required fields: id, name, version, description, entryPoint, and tools[] or contributions.tools[]");
    }
    if (expectedRegistration && manifest.id !== expectedRegistration.id) {
      throw new Error(`Registered plugin ID "${expectedRegistration.id}" does not match manifest ID`);
    }
    if (inspectSecretRequirements && !manifest.contributions?.secrets?.length) return manifest;

    const currentManifestHash = createHash("sha256").update(manifestContent).digest("hex");
    const blockedBefore = this.secretLifecycle.snapshot(manifest.id);
    const restoreErrorBefore = this.restoreErrors.get(manifest.id);
    try {
    const registry = this.readRegistry();
    const registeredManifestHash = expectedRegistration?.manifestHash ?? pluginRegistryEntry(registry, manifest.id)?.manifestHash;
    if (expectedRegistration && manifest.contributions && !registeredManifestHash) {
      throw new Error(`Plugin bundle "${manifest.id}" manifest is not integrity-pinned`);
    }
    if (registeredManifestHash && registeredManifestHash !== currentManifestHash) {
      throw new Error(`Plugin "${manifest.id}" manifest has been tampered with`);
    }

    if (this.loaded.has(manifest.id)) {
      throw new Error(`Plugin "${manifest.id}" is already loaded`);
    }

    const entryPath = pluginEntryPath(pluginPath, manifest.entryPoint);
    if (!existsSync(entryPath)) {
      throw new Error(`Entry point not found: ${entryPath}`);
    }

    const registeredHash = expectedRegistration?.entryHash ?? pluginRegistryEntry(registry, manifest.id)?.entryHash;

    const trust = admitPlugin(manifest, entryPath, registeredHash, currentManifestHash, pluginPath);

    if (!expectedRegistration && manifest.contributions?.secrets?.length) {
      this.secretLifecycle.retainCandidate(manifest, pluginPath, trust.trustLevel, currentManifestHash);
    }
    if (inspectSecretRequirements) return manifest;
    try { this.secretLifecycle.assertAvailable(manifest, pluginPath, trust.trustLevel, currentManifestHash); }
    catch (error) {
      if (error instanceof MissingPluginSecretsError) this.restoreErrors.delete(manifest.id);
      throw error;
    }

    let pluginModule: Record<string, unknown>;
    try {
      const fileUrl = pathToFileURL(entryPath).href;
      pluginModule = (await import(fileUrl)) as Record<string, unknown>;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Failed to load plugin "${manifest.id}": ${msg}`);
    }

    preparedTools = this.toolSurface?.prepare(manifest.id, manifest, pluginModule, trust.grantHash) ?? null;
    this.secretLifecycle.assertAvailable(manifest, pluginPath, trust.trustLevel, currentManifestHash);

    const loadedPlugin: LoadedPlugin = {
      manifest, module: pluginModule, path: pluginPath,
      trustLevel: trust.trustLevel, manifestHash: currentManifestHash, entryHash: trust.currentHash,
    };

    if (!expectedRegistration) {
      const nextRegistry = withPluginRegistryEntry(this.readRegistry(), manifest.id, {
        enabled: true,
        path: pluginPath,
        entryHash: trust.currentHash,
        manifestHash: currentManifestHash,
        manifest: pluginManifestMetadata(manifest),
      });
      this.writeRegistry(nextRegistry, "load");
    } else {
      const currentRegistry = this.readRegistry();
      const current = pluginRegistryEntry(currentRegistry, manifest.id);
      const unchanged = current?.path === pluginPath &&
        current.entryHash === expectedRegistration.entryHash &&
        current.manifestHash === expectedRegistration.manifestHash;
      if (expectedRegistration.enable) {
        if (!current || !unchanged || current.enabled) throw new Error("Plugin lifecycle state changed during enable");
        this.writeRegistry(withPluginRegistryEntry(currentRegistry, manifest.id, {
          ...current, enabled: true, manifest: pluginManifestMetadata(manifest),
        }), "load");
      }
      if (
        (!expectedRegistration.enable && !current?.enabled) || !unchanged
      ) {
        if (preparedTools) this.toolSurface?.abort(preparedTools);
        return manifest;
      }
    }

    if (preparedTools) this.toolSurface?.activate(preparedTools);
    this.loaded.set(manifest.id, loadedPlugin);
    this.secretLifecycle.clear(manifest.id);
    this.restoreErrors.delete(manifest.id);

    return manifest;
    } catch (error) {
      if (preparedTools) this.toolSurface?.abort(preparedTools);
      if (isPluginRegistryUnavailableError(error)) {
        this.secretLifecycle.restore(manifest.id, blockedBefore);
        if (restoreErrorBefore) this.restoreErrors.set(manifest.id, restoreErrorBefore); else this.restoreErrors.delete(manifest.id);
      } else if (!(error instanceof MissingPluginSecretsError) && (!expectedRegistration || expectedRegistration.enable) && !this.loaded.has(manifest.id)) {
        const failure = pluginRestoreFailure(error, manifest, currentManifestHash);
        if (!this.secretLifecycle.markFailure(manifest.id, failure.error)) this.restoreErrors.set(manifest.id, failure);
      }
      throw error;
    }
  }

  disablePlugin(id: string): boolean {
    const registry = this.readRegistry();
    const registered = pluginRegistryEntry(registry, id);
    if (!registered) return false;
    const loaded = this.loaded.get(id);
    const nextRegistry = withPluginRegistryEntry(registry, id, {
      ...registered,
      enabled: false,
      ...(loaded ? { manifest: pluginManifestMetadata(loaded.manifest), manifestHash: loaded.manifestHash } : {}),
    });
    this.writeRegistry(nextRegistry, "disable");
    this.loaded.delete(id);
    this.secretLifecycle.clear(id);
    this.toolSurface?.deactivate(id);
    this.restoreErrors.delete(id);
    return true;
  }
  listPlugins(): PluginListItem[] {
    let registry: PluginRegistry;
    try {
      registry = this.readRegistry();
    } catch {
      const error = this.registryFailure === "invalid" ? "Plugin registry is invalid" : "Plugin registry is temporarily unavailable";
      logger.warn(`[plugin] ${error}; lifecycle operations are unavailable`);
      const unavailable = registeredPluginItem("plugin-registry", false, error);
      if (this.registryFailure !== "unavailable" || !this.lastRegistry) return [unavailable];
      return [unavailable, ...buildPluginList(this.lastRegistry, this.loaded, this.restoreErrors, this.secretLifecycle.blocked,
        (id) => this.toolSurface?.listActive(id) ?? [], (requirements) => this.secretLifecycle.missing(requirements))];
    }
    return buildPluginList(registry, this.loaded, this.restoreErrors, this.secretLifecycle.blocked,
      (id) => this.toolSurface?.listActive(id) ?? [], (requirements) => this.secretLifecycle.missing(requirements));
  }

  getPluginStatus(id: string): PluginListItem | undefined {
    return this.listPlugins().find((plugin) => plugin.registryId === id);
  }
  getPluginTools(id: string): string[] {
    const plugin = this.loaded.get(id);
    if (!plugin) {
      throw new Error(`Plugin "${id}" is not loaded`);
    }
    return [...plugin.manifest.tools];
  }

  getActivePluginTools(id: string): string[] { return (this.toolSurface?.listActive(id) ?? []).map((tool) => tool.name); }
  getPluginModule(id: string): Record<string, unknown> | null {
    const plugin = this.loaded.get(id);
    if (!plugin || plugin.manifest.contributions?.tools) return null;
    return plugin.module;
  }

  isLoaded(id: string): boolean {
    return this.loaded.has(id);
  }
  getPluginTrust(id: string): TrustLevel | null {
    return this.loaded.get(id)?.trustLevel ?? null;
  }

  async loadAllEnabled(): Promise<PluginManifest[]> {
    let registry: PluginRegistry;
    try {
      registry = this.readRegistry();
    } catch {
      logger.warn(`[plugin] Plugin registry is ${this.registryFailure === "invalid" ? "invalid" : "temporarily unavailable"}; enabled plugins were not restored`);
      return [];
    }
    const results: PluginManifest[] = [];
    for (const [id, entry] of Object.entries(registry)) {
      if (!entry.enabled) continue;
      if (this.loaded.has(id)) continue;
      if (!entry.entryHash) {
        const reason = "Plugin is not integrity-pinned";
        this.restoreErrors.set(id, { error: reason });
        logger.warn(`[plugin] Restore skipped for ${safePluginId(id)}: ${reason}`);
        continue;
      }
      try {
        const manifest = await this.loadPluginAtPath(entry.path, {
          id,
          entryHash: entry.entryHash,
          manifestHash: entry.manifestHash,
        });
        if (this.loaded.has(id)) results.push(manifest);
      } catch (error) {
        if (error instanceof MissingPluginSecretsError) continue;
        if (isPluginRegistryUnavailableError(error)) {
          logger.warn(`[plugin] Restore deferred for ${safePluginId(id)}: Plugin registry is temporarily unavailable`);
          continue;
        }
        const failure = pluginRestoreFailure(error);
        this.restoreErrors.set(id, failure);
        logger.warn(`[plugin] Restore failed for ${safePluginId(id)}: ${failure.error}`);
      }
    }
    return results;
  }

  async discoverSecretRequirements(): Promise<void> {
    let registry: PluginRegistry;
    try { registry = this.readRegistry(); } catch { return; }
    for (const path of this.discoverPlugins()) {
      try {
        const raw = JSON.parse(readFileSync(join(path, "manifest.json"), "utf-8")) as unknown;
        const manifest = parsePluginManifest(raw);
        if (pluginRegistryEntry(registry, manifest.id)?.enabled === false || this.loaded.has(manifest.id)) continue;
        await this.loadPluginAtPath(path, undefined, true);
      } catch (error) {
        if (!(error instanceof MissingPluginSecretsError)) continue;
      }
    }
  }

  async retryPlugin(id: string): Promise<PluginManifest> {
    try {
      return await this.secretLifecycle.serializeRetry(id, () => this.retryPluginNow(id));
    } catch (error) {
      if (!(error instanceof MissingPluginSecretsError) && !isPluginRegistryUnavailableError(error)) {
        const failure = pluginRestoreFailure(error);
        if (!this.secretLifecycle.markFailure(id, failure.error)) this.restoreErrors.set(id, failure);
      }
      throw error;
    }
  }
  async enablePlugin(id: string): Promise<PluginManifest> {
    return this.secretLifecycle.serializeRetry(id, async () => {
      const entry = pluginRegistryEntry(this.readRegistry(), id);
      if (!entry || entry.enabled) throw new Error(`Plugin "${id}" is not disabled`);
      if (entry.manifest?.id !== id || !entry.entryHash || !entry.manifestHash) {
        throw new Error("Plugin is not fully integrity-pinned");
      }
      return this.loadPluginAtPath(entry.path, {
        id, entryHash: entry.entryHash, manifestHash: entry.manifestHash, enable: true,
      });
    });
  }

  private async retryPluginNow(id: string): Promise<PluginManifest> {
    const loaded = this.loaded.get(id);
    if (loaded) return keepLoadedUnlessRevoked(loaded, () => this.disablePlugin(id));
    const blocked = this.secretLifecycle.blocked.get(id);
    const entry = pluginRegistryEntry(this.readRegistry(), id);
    const path = blocked?.path ?? entry?.path;
    if (!path) throw new Error(`Plugin "${id}" is not waiting for secrets`);
    if (entry?.enabled === false) throw new Error(`Plugin "${id}" is disabled`);
    if (entry?.enabled) {
      if (!entry.entryHash) throw new Error("Plugin is not integrity-pinned");
      return this.loadPluginAtPath(path, { id, entryHash: entry.entryHash, manifestHash: entry.manifestHash });
    }
    return this.loadPluginAtPath(path);
  }

  async onSecretAdded(name: string): Promise<void> {
    await this.secretLifecycle.restoreForAddedSecret(
      name, (id) => this.retryPlugin(id), isPluginRegistryUnavailableError,
    );
  }
  onSecretDeleted(name: string): void {
    this.secretLifecycle.handleDeletedSecret(name, this.loaded, (id) => this.toolSurface?.deactivate(id));
  }

  discoverPlugins(): string[] {
    ensurePluginsDir();
    return readdirSync(pluginsDir(), { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => join(pluginsDir(), e.name))
      .filter((dir) => existsSync(join(dir, "manifest.json")));
  }
}
export const pluginManager = new PluginManager();
