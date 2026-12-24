import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { parsePluginManifest, type PluginManifest } from "./manifest.js";

/**
 * Reads the manifest of the plugin folder at `pluginPath`, refused unless that
 * folder is within `pluginsDir`. `manifestContent` is the exact text it was
 * parsed from, which the caller hashes to pin the manifest.
 */
export function readPluginManifestFile(pluginPath: string, pluginsDir: string): { manifest: PluginManifest; manifestContent: string } {
  const resolvedPath = resolve(pluginPath);
  const realPluginsDir = realpathSync(pluginsDir);
  const rel = relative(realPluginsDir, resolvedPath);
  if (rel.startsWith("..") || relative(realPluginsDir, resolvedPath) !== rel) {
    throw new Error(`Plugin path must be within ${pluginsDir}. Got: ${pluginPath}`);
  }

  const manifestPath = join(resolvedPath, "manifest.json");
  if (!existsSync(manifestPath)) {
    throw new Error(`No manifest.json found at ${pluginPath}`);
  }

  let raw: unknown;
  let manifestContent: string;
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
  return { manifest, manifestContent };
}
