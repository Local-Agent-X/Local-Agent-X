import type { TrustLevel } from "./publisher-trust.js";
import type { PluginManifestMetadata, PluginSecretRequirement } from "./manifest.js";
import type { ActivePluginToolProjection } from "./tool-surface.js";
import type { PluginRestoreFailure } from "./list-items.js";
import type { PluginManifest } from "./manifest.js";
import { PluginApprovalRequiredError } from "./plugin-grants.js";
import { PluginTreeUnverifiableError, type PluginTreeProblem } from "./plugin-tree-hash.js";

export type PluginLifecycleStatus = "loaded" | "registered" | "disabled" | "failed" | "needs_secrets" | "needs_approval" | "ready";

export interface PluginLifecycleActions {
  enable: boolean;
  disable: boolean;
  retry: boolean;
  configureSecrets: boolean;
}

export interface PluginListItem {
  id: string;
  registryId: string;
  name: string;
  version: string;
  description: string;
  publisher: string | null;
  manifestHash: string | null;
  enabled: boolean;
  status: PluginLifecycleStatus;
  trustLevel: TrustLevel | null;
  tools: string[];
  declaredTools: string[];
  activeTools: ActivePluginToolProjection[];
  requiredSecrets: PluginSecretRequirement[];
  missingSecrets: string[];
  secretsReady: boolean;
  actions: PluginLifecycleActions;
  error?: string;
  /** With status "needs_approval": the exact hash an operator grant must name (POST /api/plugins/grant). */
  approvalHash?: string;
}

export interface PluginProjectionSource {
  registryId: string;
  manifest?: PluginManifestMetadata;
  manifestHash?: string;
  enabled: boolean;
  status: PluginLifecycleStatus;
  trustLevel: TrustLevel | null;
  actions: PluginLifecycleActions;
  activeTools?: ActivePluginToolProjection[];
  missingSecrets?: string[];
  error?: string;
  approvalHash?: string;
}

export function pluginListItem(source: PluginProjectionSource): PluginListItem {
  const manifest = source.manifest;
  const declaredTools = [...(manifest?.declaredTools ?? [])];
  const requiredSecrets = [...(manifest?.requiredSecrets ?? [])];
  const missingSecrets = [...(source.missingSecrets ?? [])];
  return {
    id: manifest?.id ?? source.registryId,
    registryId: source.registryId,
    name: manifest?.name ?? source.registryId,
    version: manifest?.version ?? "",
    description: manifest?.description ?? "",
    publisher: manifest?.publisher ?? null,
    manifestHash: source.manifestHash ?? null,
    enabled: source.enabled,
    status: source.status,
    trustLevel: source.trustLevel,
    tools: [...declaredTools],
    declaredTools,
    activeTools: source.status === "loaded" ? [...(source.activeTools ?? [])] : [],
    requiredSecrets,
    missingSecrets,
    secretsReady: missingSecrets.length === 0,
    actions: { ...source.actions },
    ...(source.error ? { error: source.error } : {}),
    ...(source.approvalHash ? { approvalHash: source.approvalHash } : {}),
  };
}

export function registeredPluginItem(id: string, enabled: boolean, error?: string): PluginListItem {
  return pluginListItem({
    registryId: id,
    enabled,
    status: error ? "failed" : !enabled ? "disabled" : "registered",
    trustLevel: null,
    actions: pluginLifecycleActions(),
    ...(error ? { error } : {}),
  });
}

export function pluginLifecycleActions(
  overrides: Partial<PluginLifecycleActions> = {},
): PluginLifecycleActions {
  return { enable: false, disable: false, retry: false, configureSecrets: false, ...overrides };
}

export function safeLifecyclePersistenceError(action: "load" | "disable"): string {
  return action === "disable"
    ? "Plugin disable could not be persisted"
    : "Plugin load could not be persisted";
}

export function safePluginId(id: string): string {
  return id.replace(/[^a-zA-Z0-9._-]/g, "?").slice(0, 80);
}

const TREE_PROBLEM_STATUS: Record<PluginTreeProblem, string> = {
  "too-large": "Plugin is too large to verify",
  "outside-link": "Plugin has a link outside its folder",
  "outside-entry": "Plugin entry point is outside its folder",
  "special-file": "Plugin folder holds a pipe, socket or device",
};

export function safeRestoreError(error: unknown): string {
  if (error instanceof PluginApprovalRequiredError) return "Plugin needs your approval";
  if (error instanceof PluginTreeUnverifiableError) return TREE_PROBLEM_STATUS[error.problem];
  const message = error instanceof Error ? error.message : "";
  if (message === "Plugin load could not be persisted") return message;
  if (message === "Plugin disable could not be persisted") return message;
  if (message.includes("manifest is not integrity-pinned")) return "Bundle manifest is not integrity-pinned";
  if (message.includes("tampered")) return "Integrity verification failed";
  if (message.includes("revocation list is unreadable")) return "Plugin revocation list is unreadable";
  if (message.includes("revoked")) return "Plugin has been revoked";
  if (message.startsWith("No manifest.json")) return "Manifest not found";
  if (message.startsWith("Invalid JSON") || message.startsWith("Invalid manifest")) return "Manifest is invalid";
  if (message.includes("does not match manifest ID")) return "Registry identity does not match manifest";
  if (message.startsWith("Entry point not found")) return "Entry point not found";
  if (message.startsWith("Failed to load plugin")) return "Entry point failed to load";
  if (message.includes("tool exports") || message.includes("Plugin tool")) return "Plugin tool surface is invalid";
  return "Plugin failed to restore";
}

/** A failed lifecycle attempt as the listing keeps it; a missing grant keeps the hash to approve. */
export function pluginRestoreFailure(error: unknown, manifest?: PluginManifest, manifestHash?: string): PluginRestoreFailure {
  return {
    error: safeRestoreError(error),
    ...(manifest ? { manifest } : {}),
    ...(manifestHash ? { manifestHash } : {}),
    ...(error instanceof PluginApprovalRequiredError ? { approvalHash: error.grantHash } : {}),
  };
}
