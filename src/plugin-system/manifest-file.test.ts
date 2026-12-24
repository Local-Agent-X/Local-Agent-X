import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readPluginManifestFile } from "./manifest-file.js";

describe("readPluginManifestFile", () => {
  let root: string;
  let pluginsDir: string;

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), "plugin-manifest-file-")));
    pluginsDir = join(root, "plugins");
    mkdirSync(pluginsDir);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function plugin(parent: string, content?: string): string {
    const dir = join(parent, "sample");
    mkdirSync(dir);
    if (content !== undefined) writeFileSync(join(dir, "manifest.json"), content);
    return dir;
  }

  const valid = JSON.stringify({
    id: "sample", name: "Sample", version: "1.0.0", description: "", entryPoint: "index.js", tools: ["sample_tool"],
  }, null, 2) + "\n";

  it("returns the parsed manifest with the exact text it came from", () => {
    const result = readPluginManifestFile(plugin(pluginsDir, valid), pluginsDir);
    expect(result.manifest.id).toBe("sample");
    expect(result.manifestContent).toBe(valid);
  });

  it("refuses a folder outside the plugins folder even when its manifest is valid", () => {
    const dir = plugin(root, valid);
    expect(() => readPluginManifestFile(dir, pluginsDir)).toThrow(`Plugin path must be within ${pluginsDir}. Got: ${dir}`);
  });

  it("says which step failed: missing file, bad JSON, bad manifest", () => {
    const dir = plugin(pluginsDir);
    const file = join(dir, "manifest.json");
    expect(() => readPluginManifestFile(dir, pluginsDir)).toThrow(`No manifest.json found at ${dir}`);
    writeFileSync(file, "{");
    expect(() => readPluginManifestFile(dir, pluginsDir)).toThrow(`Invalid JSON in manifest at ${file}`);
    writeFileSync(file, "{}");
    expect(() => readPluginManifestFile(dir, pluginsDir)).toThrow(`Invalid manifest at ${file}. Required fields: `);
  });
});
