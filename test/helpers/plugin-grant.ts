// Records the operator's grant for an unsigned test plugin exactly as the
// grant route would: bound to the plugin's id, manifest bytes, entry file and
// every file under its folder as they are on disk now. Call it after
// LAX_DATA_DIR points at the test's data dir and after the plugin's files are
// written; a later change to any file in the folder needs a new grant, as it
// does in the product.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { pluginExecutableHash, setPluginGrant } from "../../src/plugin-system/plugin-grants.js";
import { pluginTreeHash } from "../../src/plugin-system/plugin-tree-hash.js";

export function pluginGrantHashAt(pluginDir: string): { id: string; hash: string } {
  const manifestContent = readFileSync(join(pluginDir, "manifest.json"), "utf-8");
  const manifest = JSON.parse(manifestContent) as { id: string; entryPoint: string };
  const manifestHash = createHash("sha256").update(manifestContent).digest("hex");
  const entryHash = createHash("sha256").update(readFileSync(join(pluginDir, manifest.entryPoint))).digest("hex");
  return { id: manifest.id, hash: pluginExecutableHash(manifest.id, manifestHash, entryHash, pluginTreeHash(pluginDir)) };
}

export function grantPluginAt(pluginDir: string): string {
  const { id, hash } = pluginGrantHashAt(pluginDir);
  setPluginGrant(id, hash);
  return hash;
}
