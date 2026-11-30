import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createLogger } from "../logger.js";
import type { PluginManifest } from "./manifest.js";
import { isPluginGranted, pluginExecutableHash, PluginApprovalRequiredError } from "./plugin-grants.js";
import { pluginTreeHash } from "./plugin-tree-hash.js";
import { readRevocations, verifyPublisherSignature, type TrustLevel } from "./publisher-trust.js";

const logger = createLogger("plugin-system");

export function assessTrustLevel(
  manifest: PluginManifest,
  entryFilePath: string,
  registeredHash: string | undefined,
): { trustLevel: TrustLevel; currentHash: string; warning?: string } {
  const currentHash = createHash("sha256").update(readFileSync(entryFilePath)).digest("hex");
  if (registeredHash && registeredHash !== currentHash) {
    throw new Error(
      `Plugin "${manifest.id}" entry point has been tampered with. ` +
      `Expected hash ${registeredHash.slice(0, 12)}..., got ${currentHash.slice(0, 12)}.... ` +
      "If this is intentional, remove and reinstall the plugin.",
    );
  }

  if (manifest.signature && manifest.publisher) {
    const verdict = verifyPublisherSignature(
      manifest.publisher,
      readFileSync(entryFilePath),
      manifest.signature,
      manifest.keyId,
    );
    if (verdict.status === "revoked-key") {
      throw new Error(`Plugin "${manifest.id}" is signed with revoked key "${manifest.publisher}:${verdict.keyId}".`);
    }
    if (verdict.status !== "unknown-publisher") {
      if (verdict.status === "valid") return { trustLevel: "signed", currentHash };
      throw new Error(
        `Plugin "${manifest.id}" has an invalid signature from publisher "${manifest.publisher}". ` +
        "The plugin may have been tampered with.",
      );
    }
    return {
      trustLevel: "unsigned",
      currentHash,
      warning: `Plugin "${manifest.id}" is signed by unknown publisher "${manifest.publisher}". ` +
        "Add them to ~/.lax/trusted-publishers.json to verify.",
    };
  }

  if (registeredHash) return { trustLevel: "hash-verified", currentHash };
  return {
    trustLevel: "unsigned",
    currentHash,
    warning: `Plugin "${manifest.id}" is unsigned. Loading unsigned plugins is a security risk.`,
  };
}

/** A revoked entry hash is refused even when the plugin is signed or granted. */
function refuseRevokedEntry(manifest: PluginManifest, entryHash: string): void {
  if (readRevocations().entryHashes.has(entryHash)) {
    throw new Error(`Plugin "${manifest.id}" entry ${entryHash.slice(0, 12)}... has been revoked.`);
  }
}

/**
 * The one gate every plugin load, enable, retry and boot restore passes
 * before its entry point is imported: integrity and signature first, then the
 * revocation list (a revoked entry hash is refused even when signed or
 * granted), then, for anything not signed by a trusted publisher, the
 * operator's grant for this exact executable hash, which covers every file
 * under the plugin's folder. `entryFilePath` comes from `pluginEntryPath`
 * (plugin-tree-hash.ts), which refuses an entry point outside that folder,
 * so the code imported is code the hash covered.
 *
 * Residual risk, accepted: the folder is hashed here and the entry point is
 * imported afterwards, reading the files again, so something that rewrites
 * the plugins folder between the two could swap the code after the check.
 * Anything with write access there can already replace a plugin's code
 * outright, so closing this window would not change who can run code.
 */
export function admitPlugin(
  manifest: PluginManifest,
  entryFilePath: string,
  registeredHash: string | undefined,
  manifestHash: string,
  pluginDir: string,
): { trustLevel: TrustLevel; currentHash: string; grantHash: string } {
  const trust = assessTrustLevel(manifest, entryFilePath, registeredHash);
  refuseRevokedEntry(manifest, trust.currentHash);
  const grantHash = pluginExecutableHash(manifest.id, manifestHash, trust.currentHash, pluginTreeHash(pluginDir));
  if (trust.trustLevel !== "signed") {
    if (!isPluginGranted(manifest.id, grantHash)) throw new PluginApprovalRequiredError(manifest.id, grantHash);
    if (trust.warning) logger.warn(`  [plugin] ${trust.warning}`);
    logger.warn(`  [plugin] Loading unsigned plugin "${manifest.id}" under your approval of ${grantHash.slice(0, 12)}...`);
  }
  return { trustLevel: trust.trustLevel, currentHash: trust.currentHash, grantHash };
}

/**
 * A retry of a plugin that is already running checks the revocation list
 * again for what was loaded: its signing key and the entry hash it was
 * admitted with. On a hit (or a list nobody can read) the plugin is turned
 * off through `disable` and the revocation is thrown.
 */
export function keepLoadedUnlessRevoked(
  loaded: { manifest: PluginManifest; entryHash: string },
  disable: () => void,
): PluginManifest {
  const { manifest } = loaded;
  try {
    if (manifest.signature && manifest.publisher) {
      // A revoked key is reported before any bytes are checked, so no entry bytes are needed here.
      const verdict = verifyPublisherSignature(manifest.publisher, Buffer.alloc(0), manifest.signature, manifest.keyId);
      if (verdict.status === "revoked-key") {
        throw new Error(`Plugin "${manifest.id}" is signed with revoked key "${manifest.publisher}:${verdict.keyId}".`);
      }
    }
    refuseRevokedEntry(manifest, loaded.entryHash);
  } catch (error) {
    disable();
    throw error;
  }
  return manifest;
}
