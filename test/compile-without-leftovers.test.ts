/**
 * A downloaded install can still hold source files its version removed: the
 * updater that installed it was the previous version's. The compile must
 * succeed around them, or every rebuild there fails (the Ari removal left 78
 * errors on an install updated by the version before it, 2026-12-30).
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const LIST = ".lax-removed-files.json";
const BROKEN = 'import { gone } from "./kept.js";\nexport const old = gone;\n';
const blob = (text: string) => createHash("sha1").update(`blob ${Buffer.byteLength(text)}\0`).update(text).digest("hex");

let root: string;
const put = (path: string, text: string) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
};
const list = (files: Record<string, string[]>) => put(LIST, JSON.stringify({ schemaVersion: 1, files }));
/** The compile's output; throws when it exits non-zero, as the build would. */
const compile = () => execFileSync(process.execPath, [join(process.cwd(), "scripts", "tsc.mjs")], { cwd: root, encoding: "utf8", stdio: "pipe" });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "lax-leftover-compile-"));
  const { compilerOptions, ...rest } = JSON.parse(readFileSync("tsconfig.json", "utf-8"));
  put("tsconfig.json", JSON.stringify({ ...rest, compilerOptions: { ...compilerOptions, types: [] } }));
  put("package.json", '{ "type": "module" }');
  put("src/kept.ts", "export const kept = 1;\n");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("the runtime compile on a downloaded install", () => {
  it("leaves out a source file this version removed", () => {
    put("src/old/engine.ts", BROKEN.replace("./kept.js", "../kept.js"));
    list({ "src/old/engine.ts": [blob(readFileSync(join(root, "src/old/engine.ts"), "utf-8"))] });
    compile();
    expect(existsSync(join(root, "dist/kept.js"))).toBe(true);
    expect(existsSync(join(root, "dist/old/engine.js"))).toBe(false);
    // Only the updater removes files, where an undo can bring them back.
    expect(existsSync(join(root, "src/old/engine.ts"))).toBe(true);
    expect(existsSync(join(root, "tsconfig.without-leftovers.json"))).toBe(false);
  });

  it("still compiles, and still reports, a listed file the user changed", () => {
    put("src/old.ts", BROKEN);
    list({ "src/old.ts": [blob("what we shipped\n")] });
    expect(compile).toThrow();
  });

  it("compiles everything where there is no list, as in a git checkout", () => {
    put("src/old.ts", BROKEN);
    expect(compile).toThrow();
  });
});
