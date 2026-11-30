import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The plugin trust gate, end to end through PluginManager: an unsigned plugin
// loads only on the operator's grant for its exact hash, a plugin signed by a
// trusted publisher loads as before, and the revocation list in
// trusted-publishers.json refuses a key or an entry hash at load, enable and
// retry even when the plugin is granted.

let root: string;
let pluginsDir: string;
let previousDataDir: string | undefined;
let privateKey: KeyObject;
let publicKeyHex: string;

const ENTRY = "export const ready = true;\n";

function makePlugin(id: string, opts: { entry?: string; signed?: boolean; marker?: string } = {}): string {
  const dir = join(pluginsDir, id);
  mkdirSync(dir, { recursive: true });
  const entry = (opts.marker ? `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(opts.marker)}, "imported");\n` : "") +
    (opts.entry ?? ENTRY);
  writeFileSync(join(dir, "index.mjs"), entry, "utf-8");
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({
    id, name: id, version: "1.0.0", description: "trust gate test", entryPoint: "index.mjs", tools: ["gate_tool"],
    ...(opts.signed ? { publisher: "acme", keyId: "release", signature: sign(null, Buffer.from(entry, "utf-8"), privateKey).toString("hex") } : {}),
  }), "utf-8");
  return dir;
}

function writeTrust(revoked?: { keyIds?: string[]; entryHashes?: string[] } | unknown): void {
  writeFileSync(join(root, "trusted-publishers.json"), JSON.stringify({
    acme: { name: "ACME", publicKeys: { release: publicKeyHex } },
    ...(revoked !== undefined ? { revoked } : {}),
  }), "utf-8");
}

function entryHash(dir: string): string {
  return createHash("sha256").update(readFileSync(join(dir, "index.mjs"))).digest("hex");
}

async function freshManager() {
  vi.resetModules();
  const [{ PluginManager }, grants] = await Promise.all([
    import("../plugin-system.js"),
    import("./plugin-grants.js"),
  ]);
  return { pm: new PluginManager(), grants };
}

/** Load once ungranted, read the hash the status asks for, and grant exactly that. */
async function grantFromStatus(dir: string, id: string): Promise<string> {
  const { pm, grants } = await freshManager();
  await expect(pm.loadPlugin(dir)).rejects.toThrow(/needs your approval/);
  const hash = pm.getPluginStatus(id)?.approvalHash;
  expect(hash).toMatch(/^[a-f0-9]{64}$/);
  grants.setPluginGrant(id, hash!);
  return hash!;
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "lax-plugin-gate-")));
  pluginsDir = join(root, "plugins");
  mkdirSync(pluginsDir, { recursive: true });
  previousDataDir = process.env.LAX_DATA_DIR;
  process.env.LAX_DATA_DIR = root;
  const pair = generateKeyPairSync("ed25519");
  privateKey = pair.privateKey;
  publicKeyHex = (pair.publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(12).toString("hex");
  writeTrust();
});

afterEach(() => {
  if (previousDataDir === undefined) delete process.env.LAX_DATA_DIR;
  else process.env.LAX_DATA_DIR = previousDataDir;
  rmSync(root, { recursive: true, force: true });
});

describe("unsigned plugin grants", () => {
  it("refuses an unsigned plugin without a grant before importing it, and lists it as needing approval with its hash", async () => {
    const marker = join(root, "imported.txt");
    const dir = makePlugin("ungranted", { marker });
    const { pm } = await freshManager();

    await expect(pm.loadPlugin(dir)).rejects.toThrow(/needs your approval/);
    expect(existsSync(marker)).toBe(false);
    expect(pm.isLoaded("ungranted")).toBe(false);
    expect(existsSync(join(pluginsDir, "registry.json"))).toBe(false);
    const status = pm.getPluginStatus("ungranted");
    expect(status).toMatchObject({ id: "ungranted", status: "needs_approval", error: "Plugin needs your approval" });
    expect(status?.approvalHash).toMatch(/^[a-f0-9]{64}$/);
  });

  it("loads an unsigned plugin whose grant names its exact hash", async () => {
    const dir = makePlugin("granted");
    await grantFromStatus(dir, "granted");
    const { pm } = await freshManager();

    await expect(pm.loadPlugin(dir)).resolves.toMatchObject({ id: "granted" });
    expect(pm.getPluginTrust("granted")).toBe("unsigned");
    expect(pm.getPluginStatus("granted")).toMatchObject({ status: "loaded" });
    expect(pm.getPluginStatus("granted")?.approvalHash).toBeUndefined();
  });

  it("refuses a grant for a different hash, and asks again when the granted plugin changes", async () => {
    const dir = makePlugin("changed");
    const granted = await grantFromStatus(dir, "changed");
    writeFileSync(join(dir, "index.mjs"), ENTRY + "// a new version\n", "utf-8");
    const { pm, grants } = await freshManager();

    await expect(pm.loadPlugin(dir)).rejects.toThrow(/needs your approval/);
    const asked = pm.getPluginStatus("changed")?.approvalHash;
    expect(asked).toMatch(/^[a-f0-9]{64}$/);
    expect(asked).not.toBe(granted);

    grants.setPluginGrant("changed", "0".repeat(64));
    await expect(pm.loadPlugin(dir)).rejects.toThrow(/needs your approval/);
    expect(pm.isLoaded("changed")).toBe(false);
  });

  it("refuses a granted plugin at boot restore once its grant is withdrawn", async () => {
    const dir = makePlugin("withdrawn");
    await grantFromStatus(dir, "withdrawn");
    const installer = await freshManager();
    await installer.pm.loadPlugin(dir);
    installer.grants.setPluginGrant("withdrawn", null);

    const { pm } = await freshManager();
    expect(await pm.loadAllEnabled()).toEqual([]);
    expect(pm.getPluginStatus("withdrawn")).toMatchObject({ status: "needs_approval", enabled: true });
  });

  // The grant covers the whole folder: what the entry imports, files beside
  // it, and its node_modules, not only the manifest and the entry file.
  it("asks again when a sibling module the entry imports changes", async () => {
    const dir = makePlugin("sibling", { entry: "export { value } from \"./lib.mjs\";\n" });
    writeFileSync(join(dir, "lib.mjs"), "export const value = \"original\";\n", "utf-8");
    const granted = await grantFromStatus(dir, "sibling");
    writeFileSync(join(dir, "lib.mjs"), "export const value = \"CHANGED-SIBLING\";\n", "utf-8");
    const { pm } = await freshManager();

    await expect(pm.loadPlugin(dir)).rejects.toThrow(/needs your approval/);
    expect(pm.getPluginStatus("sibling")?.approvalHash).not.toBe(granted);
    expect(pm.isLoaded("sibling")).toBe(false);
  });

  it("asks again when a file is added to the plugin folder, and again when it is removed", async () => {
    const dir = makePlugin("added");
    await grantFromStatus(dir, "added");
    mkdirSync(join(dir, "extra"), { recursive: true });
    writeFileSync(join(dir, "extra", "helper.mjs"), "export const added = true;\n", "utf-8");
    const afterAdd = await freshManager();
    await expect(afterAdd.pm.loadPlugin(dir)).rejects.toThrow(/needs your approval/);

    await grantFromStatus(dir, "added");
    rmSync(join(dir, "extra"), { recursive: true });
    const afterRemove = await freshManager();
    await expect(afterRemove.pm.loadPlugin(dir)).rejects.toThrow(/needs your approval/);
  });

  it("asks again at boot restore when a file inside the plugin's node_modules is edited", async () => {
    const dir = makePlugin("deps");
    const dep = join(dir, "node_modules", "left-pad", "index.js");
    mkdirSync(join(dir, "node_modules", "left-pad"), { recursive: true });
    writeFileSync(dep, "module.exports = 1;\n", "utf-8");
    await grantFromStatus(dir, "deps");
    const installer = await freshManager();
    await installer.pm.loadPlugin(dir);
    writeFileSync(dep, "module.exports = 2;\n", "utf-8");

    const { pm } = await freshManager();
    expect(await pm.loadAllEnabled()).toEqual([]);
    expect(pm.getPluginStatus("deps")).toMatchObject({ status: "needs_approval", enabled: true });
  });

  it("refuses a plugin folder over the size cap before importing it, and says it is too large to verify", async () => {
    const marker = join(root, "imported.txt");
    const dir = makePlugin("huge", { marker });
    writeFileSync(join(dir, "blob.bin"), Buffer.alloc(50 * 1024 * 1024 + 1));
    const { pm } = await freshManager();

    await expect(pm.loadPlugin(dir)).rejects.toThrow(/too large to verify/);
    expect(existsSync(marker)).toBe(false);
    expect(pm.getPluginStatus("huge")).toMatchObject({ status: "failed", error: "Plugin is too large to verify" });
  });

  it("refuses a plugin folder holding a link to outside it", async () => {
    const outside = join(root, "outside");
    mkdirSync(outside, { recursive: true });
    const dir = makePlugin("linked-out");
    symlinkSync(outside, join(dir, "escape"), "junction");
    const { pm } = await freshManager();

    await expect(pm.loadPlugin(dir)).rejects.toThrow(/link that points outside/);
    expect(pm.getPluginStatus("linked-out")).toMatchObject({ status: "failed", error: "Plugin has a link outside its folder" });
  });

  // The grant covers the folder, so an entry point outside it would run code
  // no grant was given for. Each is refused before import, granted or not.
  describe("refuses an entry point outside the plugin folder", () => {
    function pointEntryAt(dir: string, entryPoint: string): void {
      const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf-8")) as Record<string, unknown>;
      writeFileSync(join(dir, "manifest.json"), JSON.stringify({ ...manifest, entryPoint }), "utf-8");
    }

    async function expectRefused(dir: string, id: string, marker: string): Promise<void> {
      const { pm } = await freshManager();
      await expect(pm.loadPlugin(dir)).rejects.toThrow(/entry point is outside its folder/);
      expect(existsSync(marker)).toBe(false);
      expect(pm.getPluginStatus(id)).toMatchObject({ status: "failed", error: "Plugin entry point is outside its folder" });
      expect(pm.getPluginStatus(id)).not.toHaveProperty("approvalHash");
    }

    function outsideEntry(): string {
      const marker = join(root, "imported.txt");
      const outside = join(root, "outside");
      mkdirSync(outside, { recursive: true });
      writeFileSync(join(outside, "index.mjs"), `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "imported");\n`, "utf-8");
      return marker;
    }

    it("named with ../, to a sibling in the plugins folder or further out", async () => {
      const marker = outsideEntry();
      writeFileSync(join(pluginsDir, "outside.mjs"), readFileSync(join(root, "outside", "index.mjs")));
      const dir = makePlugin("climbs-out");
      pointEntryAt(dir, "../outside.mjs");
      await expectRefused(dir, "climbs-out", marker);
      pointEntryAt(dir, "../../outside/index.mjs");
      await expectRefused(dir, "climbs-out", marker);
    });

    it("named by an absolute path", async () => {
      const marker = outsideEntry();
      const dir = makePlugin("absolute-entry");
      pointEntryAt(dir, join(root, "outside", "index.mjs"));
      await expectRefused(dir, "absolute-entry", marker);
      pointEntryAt(dir, "/etc/passwd");
      await expectRefused(dir, "absolute-entry", marker);
    });

    it("reached through a link inside the folder that resolves outside it", async () => {
      const marker = outsideEntry();
      const dir = makePlugin("linked-entry");
      symlinkSync(join(root, "outside"), join(dir, "lib"), "junction");
      pointEntryAt(dir, "lib/index.mjs");
      await expectRefused(dir, "linked-entry", marker);
    });
  });

  it("loads a plugin signed by a trusted publisher with no grant, as before", async () => {
    const dir = makePlugin("signed", { signed: true });
    const { pm } = await freshManager();

    await expect(pm.loadPlugin(dir)).resolves.toMatchObject({ id: "signed" });
    expect(pm.getPluginTrust("signed")).toBe("signed");
  });

  it("rejects a malformed grant hash", async () => {
    const { grants } = await freshManager();
    expect(() => grants.setPluginGrant("any", "not-a-hash")).toThrow(/sha256/);
  });
});

describe("plugin revocation list", () => {
  async function installThenDisable(dir: string, id: string) {
    const installer = await freshManager();
    await installer.pm.loadPlugin(dir);
    expect(installer.pm.disablePlugin(id)).toBe(true);
  }

  it("refuses a revoked entry hash at load, enable and retry even when granted", async () => {
    const dir = makePlugin("revoked-hash");
    await grantFromStatus(dir, "revoked-hash");

    writeTrust({ entryHashes: [entryHash(dir).toUpperCase()] });
    const atLoad = await freshManager();
    await expect(atLoad.pm.loadPlugin(dir)).rejects.toThrow(/revoked/);
    expect(atLoad.pm.getPluginStatus("revoked-hash")).toMatchObject({ status: "failed", error: "Plugin has been revoked" });

    writeTrust();
    await installThenDisable(dir, "revoked-hash");
    writeTrust({ entryHashes: [entryHash(dir)] });
    const atEnable = await freshManager();
    await expect(atEnable.pm.enablePlugin("revoked-hash")).rejects.toThrow(/revoked/);
    expect(atEnable.pm.isLoaded("revoked-hash")).toBe(false);

    writeTrust();
    await atEnable.pm.enablePlugin("revoked-hash");
    writeTrust({ entryHashes: [entryHash(dir)] });
    const atRetry = await freshManager();
    expect(await atRetry.pm.loadAllEnabled()).toEqual([]);
    await expect(atRetry.pm.retryPlugin("revoked-hash")).rejects.toThrow(/revoked/);
    expect(atRetry.pm.isLoaded("revoked-hash")).toBe(false);

    writeTrust();
    await expect(atRetry.pm.retryPlugin("revoked-hash")).resolves.toMatchObject({ id: "revoked-hash" });
  });

  it("refuses a revoked entry hash even when the plugin is signed by a trusted publisher", async () => {
    const dir = makePlugin("revoked-signed", { signed: true });
    writeTrust({ entryHashes: [entryHash(dir)] });
    const { pm } = await freshManager();

    await expect(pm.loadPlugin(dir)).rejects.toThrow(/revoked/);
    expect(pm.isLoaded("revoked-signed")).toBe(false);
  });

  it("refuses a plugin signed with a revoked key at load, enable and retry even when granted", async () => {
    const dir = makePlugin("revoked-key", { signed: true });
    const grants = (await freshManager()).grants;
    const manifestHash = createHash("sha256").update(readFileSync(join(dir, "manifest.json"), "utf-8")).digest("hex");
    const { pluginTreeHash } = await import("./plugin-tree-hash.js");
    grants.setPluginGrant("revoked-key", grants.pluginExecutableHash("revoked-key", manifestHash, entryHash(dir), pluginTreeHash(dir)));

    writeTrust({ keyIds: ["acme:release"] });
    const atLoad = await freshManager();
    await expect(atLoad.pm.loadPlugin(dir)).rejects.toThrow(/revoked key/);
    expect(atLoad.pm.getPluginStatus("revoked-key")).toMatchObject({ status: "failed", error: "Plugin has been revoked" });

    writeTrust();
    await installThenDisable(dir, "revoked-key");
    writeTrust({ keyIds: ["acme:release"] });
    const atEnable = await freshManager();
    await expect(atEnable.pm.enablePlugin("revoked-key")).rejects.toThrow(/revoked key/);

    writeTrust();
    await atEnable.pm.enablePlugin("revoked-key");
    writeTrust({ keyIds: ["acme:release"] });
    const atRetry = await freshManager();
    expect(await atRetry.pm.loadAllEnabled()).toEqual([]);
    await expect(atRetry.pm.retryPlugin("revoked-key")).rejects.toThrow(/revoked key/);
    expect(atRetry.pm.isLoaded("revoked-key")).toBe(false);
  });

  it("turns off a running plugin at retry once its entry hash or its key is revoked, and reports it revoked", async () => {
    const dir = makePlugin("running-hash");
    await grantFromStatus(dir, "running-hash");
    const { pm } = await freshManager();
    await pm.loadPlugin(dir);
    await expect(pm.retryPlugin("running-hash")).resolves.toMatchObject({ id: "running-hash" });
    expect(pm.isLoaded("running-hash")).toBe(true);

    writeTrust({ entryHashes: [entryHash(dir)] });
    await expect(pm.retryPlugin("running-hash")).rejects.toThrow(/revoked/);
    expect(pm.isLoaded("running-hash")).toBe(false);
    expect(pm.getPluginStatus("running-hash")).toMatchObject({ status: "failed", enabled: false, error: "Plugin has been revoked" });

    writeTrust();
    const signedDir = makePlugin("running-key", { signed: true });
    await pm.loadPlugin(signedDir);
    writeTrust({ keyIds: ["acme:release"] });
    await expect(pm.retryPlugin("running-key")).rejects.toThrow(/revoked key/);
    expect(pm.isLoaded("running-key")).toBe(false);
    expect(pm.getPluginStatus("running-key")).toMatchObject({ enabled: false, error: "Plugin has been revoked" });
  });

  it("refuses every plugin while the revocation list is malformed", async () => {
    const dir = makePlugin("unreadable-list");
    await grantFromStatus(dir, "unreadable-list");
    writeTrust({ entryHashes: "not-a-list" });
    const { pm } = await freshManager();

    await expect(pm.loadPlugin(dir)).rejects.toThrow(/revocation list is unreadable/);
    expect(pm.getPluginStatus("unreadable-list")).toMatchObject({ status: "failed", error: "Plugin revocation list is unreadable" });

    const signedDir = makePlugin("signed-unreadable", { signed: true });
    await expect(pm.loadPlugin(signedDir)).rejects.toThrow(/revoked key/);
  });

  // A legacy single publicKey has no key id to name, so "<publisher>:*" is
  // the only way to revoke it; it revokes the publisher's named keys too.
  it("revokes every key of a publisher with \"<publisher>:*\", the legacy unnamed key included", async () => {
    const dir = makePlugin("legacy-key", { signed: true });
    const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf-8")) as Record<string, unknown>;
    delete manifest.keyId;
    writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest), "utf-8");
    const writeLegacyTrust = (revoked?: { keyIds: string[] }) => writeFileSync(join(root, "trusted-publishers.json"), JSON.stringify({
      acme: { name: "ACME", publicKey: publicKeyHex }, ...(revoked ? { revoked } : {}),
    }), "utf-8");

    writeLegacyTrust({ keyIds: ["acme:release"] });
    const named = await freshManager();
    await expect(named.pm.loadPlugin(dir)).resolves.toMatchObject({ id: "legacy-key" });
    expect(named.pm.getPluginTrust("legacy-key")).toBe("signed");

    writeLegacyTrust({ keyIds: ["acme:*"] });
    const all = await freshManager();
    await expect(all.pm.loadPlugin(dir)).rejects.toThrow(/revoked key "acme:\*"/);
    expect(all.pm.getPluginStatus("legacy-key")).toMatchObject({ status: "failed", error: "Plugin has been revoked" });

    const namedDir = makePlugin("named-key-all", { signed: true });
    writeTrust({ keyIds: ["acme:*"] });
    await expect((await freshManager()).pm.loadPlugin(namedDir)).rejects.toThrow(/revoked key "acme:release"/);
    writeTrust({ keyIds: ["other:*"] });
    await expect((await freshManager()).pm.loadPlugin(namedDir)).resolves.toMatchObject({ id: "named-key-all" });
  });

  it("never treats the revoked block as a publisher", async () => {
    writeTrust({ keyIds: [] });
    const { readTrustedPublishers } = await import("./publisher-trust.js");
    expect(Object.keys(readTrustedPublishers())).toEqual(["acme"]);
  });
});
