import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { PLUGIN_TREE_LIMITS, PluginTreeUnverifiableError, pluginEntryPath, pluginTreeEntryKind, pluginTreeHash } from "./plugin-tree-hash.js";

// The hash a plugin grant binds to covers every file under the plugin's
// folder, so any changed, added or removed file changes it.

let root: string;
let dir: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "lax-plugin-tree-")));
  dir = join(root, "plugin");
  mkdirSync(join(dir, "node_modules", "dep"), { recursive: true });
  writeFileSync(join(dir, "manifest.json"), "{}");
  writeFileSync(join(dir, "index.mjs"), "export {};\n");
  writeFileSync(join(dir, "node_modules", "dep", "index.js"), "module.exports = 1;\n");
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

const problemOf = (fn: () => unknown): string | undefined => {
  try { fn(); } catch (error) { return error instanceof PluginTreeUnverifiableError ? error.problem : "other"; }
  return undefined;
};

describe("pluginTreeHash", () => {
  it("is the same for the same contents, wherever the folder lives", () => {
    const copy = join(root, "copy");
    mkdirSync(join(copy, "node_modules", "dep"), { recursive: true });
    writeFileSync(join(copy, "node_modules", "dep", "index.js"), "module.exports = 1;\n");
    writeFileSync(join(copy, "index.mjs"), "export {};\n");
    writeFileSync(join(copy, "manifest.json"), "{}");
    expect(pluginTreeHash(dir)).toMatch(/^[a-f0-9]{64}$/);
    expect(pluginTreeHash(copy)).toBe(pluginTreeHash(dir));
  });

  it("changes when any file is edited, added, removed or renamed, nested ones included", () => {
    const seen = new Set([pluginTreeHash(dir)]);
    const expectNew = () => { const h = pluginTreeHash(dir); expect(seen.has(h)).toBe(false); seen.add(h); };
    writeFileSync(join(dir, "node_modules", "dep", "index.js"), "module.exports = 2;\n");
    expectNew();
    writeFileSync(join(dir, "lib.mjs"), "");
    expectNew();
    rmSync(join(dir, "lib.mjs"));
    writeFileSync(join(dir, "lib2.mjs"), "");
    expectNew();
    rmSync(join(dir, "lib2.mjs"));
    rmSync(join(dir, "node_modules"), { recursive: true });
    expectNew();
  });

  it("refuses a folder over the file cap, the byte cap, or with too many folders", () => {
    expect(PLUGIN_TREE_LIMITS).toEqual({ maxBytes: 50 * 1024 * 1024, maxFiles: 5_000 });
    expect(problemOf(() => pluginTreeHash(dir, { maxBytes: 1_000, maxFiles: 2 }))).toBe("too-large");
    expect(problemOf(() => pluginTreeHash(dir, { maxBytes: 10, maxFiles: 100 }))).toBe("too-large");
    expect(problemOf(() => pluginTreeHash(dir, { maxBytes: 1_000, maxFiles: 3 }))).toBeUndefined();
    for (let i = 0; i < 4; i++) mkdirSync(join(dir, `empty-${i}`));
    expect(problemOf(() => pluginTreeHash(dir, { maxBytes: 1_000, maxFiles: 5 }))).toBe("too-large");
  });

  it("records a link that stays inside the folder by its target, without following it", () => {
    const before = pluginTreeHash(dir);
    symlinkSync(join(dir, "node_modules"), join(dir, "deps"), "junction");
    const linked = pluginTreeHash(dir);
    expect(linked).not.toBe(before);
    writeFileSync(join(dir, "node_modules", "dep", "index.js"), "module.exports = 3;\n");
    expect(pluginTreeHash(dir)).not.toBe(linked);
  });

  // A pipe, socket or device has no bytes to hash, yet a plugin could read
  // code or data from it at run time, so it refuses the plugin outright.
  it("classifies anything but a link, folder or regular file as special", () => {
    const stat = (kind: "link" | "dir" | "file" | "none") => ({
      isSymbolicLink: () => kind === "link", isDirectory: () => kind === "dir", isFile: () => kind === "file",
    });
    expect(pluginTreeEntryKind(stat("link"))).toBe("link");
    expect(pluginTreeEntryKind(stat("dir"))).toBe("dir");
    expect(pluginTreeEntryKind(stat("file"))).toBe("file");
    expect(pluginTreeEntryKind(stat("none"))).toBe("special");
  });

  it.skipIf(process.platform === "win32")("refuses a folder holding a FIFO", () => {
    execFileSync("mkfifo", [join(dir, "node_modules", "dep", "pipe")]);
    expect(problemOf(() => pluginTreeHash(dir))).toBe("special-file");
    expect(() => pluginTreeHash(dir)).toThrow(/node_modules\/dep\/pipe/);
  });

  it("refuses a link that points outside the folder", () => {
    mkdirSync(join(root, "elsewhere"));
    symlinkSync(join(root, "elsewhere"), join(dir, "node_modules", "escape"), "junction");
    expect(problemOf(() => pluginTreeHash(dir))).toBe("outside-link");
    expect(() => pluginTreeHash(dir)).toThrow(/node_modules\/escape/);
  });
});

describe("pluginEntryPath", () => {
  it("returns an entry inside the folder, nested ones and not-yet-existing ones included", () => {
    expect(pluginEntryPath(dir, "index.mjs")).toBe(join(dir, "index.mjs"));
    expect(pluginEntryPath(dir, "./node_modules/dep/index.js")).toBe(join(dir, "node_modules", "dep", "index.js"));
    expect(pluginEntryPath(dir, "dist/missing.mjs")).toBe(join(dir, "dist", "missing.mjs"));
    expect(pluginEntryPath(dir, "node_modules/../index.mjs")).toBe(join(dir, "index.mjs"));
  });

  it.each(["../outside.js", "../../x.mjs", "/etc/passwd", "C:\\Windows\\x.js", "\\\\server\\share\\x.js"])("refuses %s", (entryPoint) => {
    expect(problemOf(() => pluginEntryPath(dir, entryPoint))).toBe("outside-entry");
  });

  it("refuses an entry reached through a link that resolves outside the folder", () => {
    mkdirSync(join(root, "elsewhere"));
    writeFileSync(join(root, "elsewhere", "index.mjs"), "export {};\n");
    symlinkSync(join(root, "elsewhere"), join(dir, "lib"), "junction");
    expect(problemOf(() => pluginEntryPath(dir, "lib/index.mjs"))).toBe("outside-entry");
  });
});
