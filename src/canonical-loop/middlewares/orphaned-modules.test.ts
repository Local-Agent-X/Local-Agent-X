import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { orphanedModules, orphanedModulesGate, recordImportsOf } from "./orphaned-modules.js";
import { mayName } from "./orphaned-modules-search.js";

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

const NODENEXT = { compilerOptions: { module: "NodeNext", moduleResolution: "NodeNext", strict: true }, include: ["src/**/*.ts"] };

/** A project on disk from a map of relative path -> content. */
function project(files: Record<string, string>, tsconfig: object = NODENEXT): string {
  const root = mkdtempSync(join(tmpdir(), "orphans-"));
  roots.push(root);
  const all: Record<string, string> = { "package.json": '{ "name": "p", "type": "module" }', "tsconfig.json": JSON.stringify(tsconfig), ...files };
  for (const [rel, text] of Object.entries(all)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
}

let opSeq = 0;
/** Record what `edited` import now, then apply `after` (path -> new content, or null to delete). */
async function removal(root: string, edited: string[], after: Record<string, string | null>): Promise<string> {
  const opId = `op-orphans-${++opSeq}`;
  await recordImportsOf(opId, edited.map((f) => join(root, f)));
  for (const [rel, text] of Object.entries(after)) {
    if (text === null) unlinkSync(join(root, rel));
    else writeFileSync(join(root, rel), text);
  }
  return opId;
}

// flag-removal-v2 (scoreboard 2026-12-11): beta-search.ts deleted, rerank.ts left behind.
const FLAG_REMOVAL = {
  "src/search/rerank.ts": "export const rerank = (xs: string[]) => xs;\n",
  "src/search/beta-search.ts": 'import { rerank } from "./rerank.js";\nexport const beta = (q: string) => rerank([q]);\n',
  "src/search/basic.ts": "export const basic = (q: string) => [q];\n",
  "src/search/index.ts": 'export { basic } from "./basic.js";\nexport { beta } from "./beta-search.js";\n',
  "src/app.ts": 'import { basic } from "./search/index.js";\nconsole.log(basic("x"));\n',
};

describe("orphaned modules, resolved by the compiler", () => {
  it("names the module a removal left behind, and not the index module an explicit ./search/index.js import keeps", async () => {
    const root = project(FLAG_REMOVAL);
    const op = await removal(root, ["src/search/beta-search.ts", "src/search/index.ts"], {
      "src/search/beta-search.ts": null,
      "src/search/index.ts": 'export { basic } from "./basic.js";\n',
    });
    expect(await orphanedModules(op)).toEqual(["src/search/rerank.ts"]);
  });

  it("reports a whole chain the removal left behind", async () => {
    const root = project({
      ...FLAG_REMOVAL,
      "src/search/rerank.ts": 'import { score } from "./score.js";\nexport const rerank = (xs: string[]) => xs.sort((a, b) => score(a) - score(b));\n',
      "src/search/score.ts": "export const score = (s: string) => s.length;\n",
    });
    const op = await removal(root, ["src/search/beta-search.ts"], { "src/search/beta-search.ts": null });
    // rerank was recorded; score only through it. The chain's head is what the request orphaned.
    expect(await orphanedModules(op)).toEqual(["src/search/rerank.ts"]);
  });

  it("counts an import through a tsconfig paths alias", async () => {
    const root = project({
      "src/lib/helper.ts": "export const help = 1;\n",
      "src/old.ts": 'import { help } from "@/lib/helper";\nexport const old = help;\n',
      "src/main.ts": 'import { help } from "@/lib/helper";\nconsole.log(help);\n',
    }, { compilerOptions: { module: "ESNext", moduleResolution: "Bundler", baseUrl: ".", paths: { "@/*": ["src/*"] } }, include: ["src/**/*.ts"] });
    const op = await removal(root, ["src/old.ts"], { "src/old.ts": null });
    expect(await orphanedModules(op)).toEqual([]);
  });

  it("counts a folder import that loads index.ts (Bundler resolution)", async () => {
    const root = project({
      "src/search/index.ts": "export const s = 1;\n",
      "src/old.ts": 'import { s } from "./search";\nexport const o = s;\n',
      "src/main.ts": 'import { s } from "./search";\nconsole.log(s);\n',
    }, { compilerOptions: { module: "ESNext", moduleResolution: "Bundler" }, include: ["src/**/*.ts"] });
    const op = await removal(root, ["src/old.ts"], { "src/old.ts": null });
    expect(await orphanedModules(op)).toEqual([]);
  });

  it("an import of a different file with the same name is not a use", async () => {
    const root = project({
      ...FLAG_REMOVAL,
      "src/other/rerank.ts": "export const rerank2 = 1;\n",
      "src/app.ts": 'import { basic } from "./search/index.js";\nimport { rerank2 } from "./other/rerank.js";\nconsole.log(basic("x"), rerank2);\n',
    });
    const op = await removal(root, ["src/search/beta-search.ts"], { "src/search/beta-search.ts": null });
    expect(await orphanedModules(op)).toEqual(["src/search/rerank.ts"]);
  });

  it("a tsconfig include glob says what compiles, not what loads", async () => {
    const root = project(FLAG_REMOVAL, { ...NODENEXT, include: ["src/**/*.ts", "src/search/*.ts"] });
    const op = await removal(root, ["src/search/beta-search.ts"], { "src/search/beta-search.ts": null });
    expect(await orphanedModules(op)).toEqual(["src/search/rerank.ts"]);
  });
});

describe("anything that could load the module keeps it off the list", () => {
  const keeps: Array<[string, Record<string, string>]> = [
    ["a build config's folder glob (round-2 review)", { "tsup.config.ts": 'export default { entry: ["src/search/*.ts"] };\n' }],
    ["a test config's setupFiles glob", { "vitest.config.ts": 'export default { test: { setupFiles: ["./src/search/r*.ts"] } };\n' }],
    ["a template dynamic import", { "src/load.ts": "export const load = (n: string) => import(`./search/${n}.js`);\n" }],
    ["package.json bin", { "package.json": '{ "name": "p", "type": "module", "bin": { "r": "dist/search/rerank.js" } }' }],
    ["a .vue component's import", { "src/App.vue": '<script setup lang="ts">import { rerank } from "./search/rerank";</script>\n' }],
    ["a bundler alias the compiler cannot resolve", { "src/view.ts": 'import { rerank } from "~search/rerank";\nconsole.log(rerank);\n' }],
    ["new URL() with import.meta.url", { "src/worker.ts": 'export const w = new URL("./search/rerank.ts", import.meta.url);\n' }],
    ["an HTML script tag", { "index.html": '<script type="module" src="/src/search/rerank.ts"></script>\n' }],
    ["a mention of a longer name that begins with the same one", { "src/x.json": '{ "a": "rerank-score", "b": "./search/rerank.js" }' }],
  ];
  for (const [what, extra] of keeps) {
    it(what, async () => {
      const root = project({ ...FLAG_REMOVAL, ...extra });
      const op = await removal(root, ["src/search/beta-search.ts"], { "src/search/beta-search.ts": null });
      expect(await orphanedModules(op)).toEqual([]);
    });
  }

  it("a computed path with no fixed folder or file name is no evidence, like import(variable)", async () => {
    const root = project({ ...FLAG_REMOVAL, "src/search/log.ts": "export const f = (d: string, n: string) => [`${d}/${n}`, `${n}.ts`];\n" });
    const op = await removal(root, ["src/search/beta-search.ts"], { "src/search/beta-search.ts": null });
    expect(await orphanedModules(op)).toEqual(["src/search/rerank.ts"]);
  });

  it("a markdown doc naming the file does not keep it", async () => {
    const root = project({ ...FLAG_REMOVAL, "README.md": "See src/search/rerank.ts for ranking.\n" });
    const op = await removal(root, ["src/search/beta-search.ts"], { "src/search/beta-search.ts": null });
    expect(await orphanedModules(op)).toEqual(["src/search/rerank.ts"]);
  });
});

describe("mayName", () => {
  it("compares names up to their first dot", () => {
    const cfg = { abs: join("/r", "src", "foo.config.ts"), projectRoot: "/r" };
    expect(mayName("./foo.config.js", "/r/x.json", "/r", cfg)).toBe(true);
    expect(mayName("./bar.config.js", "/r/x.json", "/r", cfg)).toBe(false);
  });

  const t = { abs: join("/r", "src", "search", "index.ts"), projectRoot: "/r" };
  it("names an index module by its folder, and never by a bare 'index'", () => {
    expect(mayName("@/search", "/r/src/a.ts", "/r", t)).toBe(true);
    expect(mayName("search/index.js", "/r/src/a.ts", "/r", t)).toBe(true);
    expect(mayName("./other/index.js", "/r/src/a.ts", "/r", t)).toBe(false);
  });
});

describe("orphanedModulesGate", () => {
  it("reopens once with the list, then stands", async () => {
    const root = project(FLAG_REMOVAL);
    const op = await removal(root, ["src/search/beta-search.ts"], { "src/search/beta-search.ts": null });
    const nudge = await orphanedModulesGate(op);
    expect(nudge).toContain("src/search/rerank.ts");
    await recordImportsOf(op, []); // another turn ran
    expect(await orphanedModulesGate(op)).toBeNull();
  });

  it("never turns unused into delete: a module holding anything else is kept and reported", async () => {
    const root = project(FLAG_REMOVAL);
    const op = await removal(root, ["src/search/beta-search.ts"], { "src/search/beta-search.ts": null });
    const nudge = (await orphanedModulesGate(op))!;
    expect(nudge).toContain("Unused is not the same as part of what you removed");
    expect(nudge).toMatch(/holds anything else[^\n]*keep it[^\n]*the user can decide/);
    expect(nudge).not.toMatch(/If nothing uses it[^.]*delete it/);
  });

  it("is silent when the request edited no source file", async () => {
    expect(await orphanedModulesGate("op-orphans-none")).toBeNull();
  });
});
