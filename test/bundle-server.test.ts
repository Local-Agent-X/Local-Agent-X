/**
 * scripts/bundle-server.mjs folds the compiled server into one dist/index.js,
 * which halved the installed server's start on a 7.4 GB Ryzen 3 (12.5 s to
 * 6.0 s, 2026-12-03). These pin what keeps the bundle behaving like the
 * unbundled server: every module still sees its own URL, a module that waits
 * at load stays its own file, and one that would split shared state fails the
 * build instead.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BUILD_ID_FILE, BUNDLE_MARKER, bundleServer, writeBuildId } from "../scripts/bundle-server.mjs";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function fakeDist(files: Record<string, string>): string {
  const dist = join(mkdtempSync(join(tmpdir(), "lax-bundle-")), "dist");
  dirs.push(dirname(dist));
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dist, rel)), { recursive: true });
    writeFileSync(join(dist, rel), text);
  }
  return dist;
}

const run = (dist: string) => JSON.parse(execFileSync(process.execPath, [join(dist, "index.js")], { encoding: "utf8" }));

describe("bundle-server", () => {
  it("bundles into dist/index.js, each module keeping its own URL, and runs", async () => {
    const dist = fakeDist({
      "index.js": `import { where, advice } from "./lib/where.js";\nconst lazy = await import("./lib/lazy.js");\nconsole.log(JSON.stringify({ where: where(), advice, entry: import.meta.url, waited: await lazy.waited() }));\n`,
      "lib/where.js": `import { fileURLToPath } from "node:url";\nexport const where = () => ({ url: import.meta.url, file: fileURLToPath(import.meta.url), dir: import.meta.dirname, filename: import.meta.filename, config: fileURLToPath(new URL("../config/x.json", import.meta.url)) });\n` +
        // Text that names the expression (tools/portable-path-check.ts tells the model this) stays text.
        "export const advice = `use new URL(\".\", import.meta.url) for a path beside this file`;\n",
      // A lazily loaded module reaching one that waits at load: the shape that
      // made Node reject the bundle ("Unexpected reserved word").
      "lib/lazy.js": `import { value } from "./waits.js";\nexport const waited = async () => value;\n`,
      "lib/waits.js": `export const value = await Promise.resolve(42);\n`,
    });
    const before = run(dist);

    const r = await bundleServer(dist);
    expect(r.skipped).toBe(false);
    expect(r.kept).toEqual(["lib/waits.js"]);
    const bundled = readFileSync(join(dist, "index.js"), "utf8");
    expect(bundled.startsWith(BUNDLE_MARKER)).toBe(true);
    expect(bundled).not.toContain(`from "./lib/where.js"`); // inlined, not loaded beside the bundle
    expect(bundled).toContain(`from "./lib/waits.js"`); // the waiting module stays its own file

    expect(run(dist)).toEqual(before);
  });

  it("refuses a module that waits at load and imports LAX modules, naming it", async () => {
    const dist = fakeDist({
      "index.js": `import { v } from "./lib/waits.js";\nconsole.log(v);\n`,
      "lib/waits.js": `import { shared } from "./shared.js";\nexport const v = await Promise.resolve(shared);\n`,
      "lib/shared.js": `export const shared = 1;\n`,
    });
    await expect(bundleServer(dist)).rejects.toThrow(/lib\/waits\.js waits at load .* imports other LAX modules/);
  });

  // The bundle prints a tool's function differently from the unbundled file a
  // worker child loads; a check comparing that text refused every worker from
  // the bundled server (2026-12-03 to 12-12). Both sides read the build id.
  it("stamps a build id the bundle does not change, though it changes the functions' text", async () => {
    const tool = `export const tool = {\n  async execute(args) {\n    // what the tool does\n    return args.x;\n  },\n};\n`;
    const dist = fakeDist({
      "index.js": `import { tool } from "./lib/tool.js";\nimport { args } from "./lib/clash.js";\nconsole.log(JSON.stringify({ text: String(tool.execute), args }));\n`,
      "lib/tool.js": tool,
      "lib/clash.js": `export const args = 1;\n`,
      "worker.js": `import { tool } from "./lib/tool.js";\nconsole.log(JSON.stringify({ text: String(tool.execute) }));\n`,
    });
    const workerText = JSON.parse(execFileSync(process.execPath, [join(dist, "worker.js")], { encoding: "utf8" })).text;
    await bundleServer(dist);
    const id = readFileSync(join(dist, BUILD_ID_FILE), "utf8").trim();
    expect(id).toMatch(/^[a-f0-9]{64}$/);
    expect(run(dist).text).not.toBe(workerText); // the cause, pinned
    expect(writeBuildId(dist)).toBe(id); // the bundled entry is not part of the id
    writeFileSync(join(dist, "lib", "tool.js"), tool.replace("args.x", "args.y"));
    expect(writeBuildId(dist)).not.toBe(id); // a code change is a new build
  });

  it("leaves an entry that is already a bundle alone", async () => {
    const dist = fakeDist({ "index.js": `console.log(JSON.stringify(1));\n` });
    await bundleServer(dist);
    const once = readFileSync(join(dist, "index.js"), "utf8");
    expect((await bundleServer(dist)).skipped).toBe(true);
    expect(readFileSync(join(dist, "index.js"), "utf8")).toBe(once);
  });

  it("runs in every compile an install or update makes, after tsc and before the built-ref stamp", () => {
    const scripts = JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8")).scripts as Record<string, string>;
    const steps = scripts["build:runtime"].split("&&").map((s) => s.trim());
    const at = (re: RegExp) => steps.findIndex((s) => re.test(s));
    expect(at(/scripts\/bundle-server\.mjs/)).toBe(at(/scripts\/tsc\.mjs/) + 1);
    expect(at(/scripts\/bundle-server\.mjs/)).toBeLessThan(at(/write-built-ref/));
    // postinstall compiles too (scripts/prebuild-dist.mjs); it must not leave the unbundled entry.
    expect(readFileSync(join(process.cwd(), "scripts", "prebuild-dist.mjs"), "utf8")).toMatch(/execSync\("node [^"]*scripts\/tsc\.mjs"[\s\S]*bundle-server\.mjs/);
  });
});
