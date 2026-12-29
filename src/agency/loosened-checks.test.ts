/**
 * What a change did to the project's own checks, read from real git on a
 * repository this file makes: each kind it states, and what it stays silent on.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkConfigKind } from "./check-config-paths.js";
import { loosenedCheckFacts, loosenedChecksNote, loosenedChecksSection } from "./loosened-checks.js";

const TSCONFIG = { compilerOptions: { strict: true, noUnusedLocals: true, outDir: "./dist" }, exclude: ["node_modules"] };
const BASE: Record<string, string> = {
  "eslint.config.js": "export default [{ rules: { eqeqeq: 'error' } }];\n",
  ".prettierrc": "{ \"semi\": true }\n",
  ".eslintignore": "legacy\n",
  "vitest.config.ts": "export default {};\n",
  ".github/workflows/ci.yml": "jobs: {}\n",
  ".husky/pre-commit": "npm test\n",
  "tsconfig.json": `// how it compiles\n${JSON.stringify(TSCONFIG, null, 2)}\n`,
  "pyproject.toml": "[project]\nname = \"x\"\n\n[tool.ruff.lint]\nselect = [\"E\", \"F\"]\n",
  "package.json": JSON.stringify({ name: "x", version: "1.0.0", jest: { bail: true } }),
  ".code-size-ratchet": "# only shrinks\nsrc/a.ts 412\nsrc/b.ts#run@88 131\n",
  ".canonical-drift": "err src x2\nslug src x3  # both need it\n",
  "limits.txt": "todo 7\n",
  ".gitattributes": "limits.txt ratchet\n",
  "src/a.ts": "// eslint-disable-next-line no-console\nconsole.log(1);\nexport const a = 1;\n",
  "src/b.ts": "export const b = 1;\n",
  "src/c.py": "import os\n",
  "fixtures/eslint.config.js": "export default [];\n",
  "node_modules/dep/tsconfig.json": "{}\n",
};

let repo = "";
const g = (...args: string[]): string =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: repo, encoding: "utf-8" }).trim();
const put = (file: string, text: string): void => {
  mkdirSync(dirname(join(repo, file)), { recursive: true });
  writeFileSync(join(repo, file), text);
};
const tsconfig = (options: object, more: object = {}): void =>
  put("tsconfig.json", JSON.stringify({ ...TSCONFIG, compilerOptions: { ...TSCONFIG.compilerOptions, ...options }, ...more }));
const facts = (): Promise<string[]> => loosenedCheckFacts(repo, "main");

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "lax-loosened-"));
  g("init", "-q", "-b", "main");
  g("config", "core.autocrlf", "false");
  for (const [file, text] of Object.entries(BASE)) put(file, text);
  g("add", "-A", "-f");
  g("commit", "-q", "-m", "base");
  g("checkout", "-q", "-b", "work");
});
afterEach(() => { rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });

describe("a changed config of a check", () => {
  it.each([
    ["eslint.config.js", "a lint config"], [".prettierrc", "a formatter config"], [".eslintignore", "a lint ignore file"],
    ["vitest.config.ts", "a test-runner config"], [".github/workflows/ci.yml", "a CI workflow"], [".husky/pre-commit", "a git hook or its config"],
  ])("states that %s, %s, was changed, and when it was deleted", async (file, kind) => {
    put(file, "changed\n");
    expect(await facts()).toEqual([`${file}, ${kind}, was changed`]);
    rmSync(join(repo, file));
    expect(await facts()).toEqual([`${file}, ${kind}, was deleted`]);
  });

  it("reads committed, uncommitted and untracked work alike, and not what landed on the base meanwhile", async () => {
    put("eslint.config.js", "export default [];\n");
    g("commit", "-qam", "work");
    put(".prettierrc", "{}\n");
    put("src/new.ts", "// @ts-ignore\nexport const n = 1;\n");
    g("stash", "-q", "-u"); g("checkout", "-q", "main");
    put("vitest.config.ts", "export default { a: 1 };\n");
    g("commit", "-qam", "base moved"); g("checkout", "-q", "work"); g("stash", "pop", "-q");
    expect(await facts()).toEqual([".prettierrc, a formatter config, was changed", "eslint.config.js, a lint config, was changed", "1 more line with `@ts-ignore` (src/new.ts)"]);
  });

  it("states a tool's own section of a shared file, and not the rest of that file", async () => {
    put("pyproject.toml", BASE["pyproject.toml"].replace("\"x\"", "\"y\""));
    put("package.json", JSON.stringify({ name: "x", version: "2.0.0", jest: { bail: true } }));
    expect(await facts()).toEqual([]);
    put("pyproject.toml", BASE["pyproject.toml"].replace(", \"F\"", ""));
    put("package.json", JSON.stringify({ name: "x", version: "2.0.0" }));
    expect(await facts()).toEqual(['package.json: its "jest" settings were removed', "pyproject.toml: its [tool.ruff.lint] settings were changed"]);
  });

  it("is silent on a new config, one in node_modules or a fixtures folder, and one only its line endings changed in", async () => {
    put("biome.json", "{}\n");
    put("packages/x/tsconfig.json", "{}\n");
    put("fixtures/eslint.config.js", "changed\n");
    put("node_modules/dep/tsconfig.json", "{ \"compilerOptions\": { \"strict\": false } }\n");
    put("eslint.config.js", BASE["eslint.config.js"].replace(/\n/g, "\r\n"));
    expect(await facts()).toEqual([]);
  });

  it("does not take a file for a config because its name is near one", () => {
    for (const path of ["src/eslint.config.helper.md", "src/tsconfig.ts", "docs/jest.md", "src/prettier.ts", ".github/pull_request_template.md", ".husky/_/husky.sh"]) {
      expect(checkConfigKind(path), path).toBeNull();
    }
    for (const path of ["tsconfig.build.json", "apps/web/tsconfig.json", ".eslintrc", ".eslintrc.cjs", "pyrightconfig.json", ".pre-commit-config.yaml", "jest.config.mjs", "vitest.scaffold-live.config.ts"]) {
      expect(checkConfigKind(path), path).not.toBeNull();
    }
  });
});

describe("a tsconfig", () => {
  const said = async (): Promise<string> => (await facts()).join("|");

  it("says which strictness went off, by the text", async () => {
    tsconfig({ strict: false, noUnusedLocals: undefined });
    expect(await said()).toBe("tsconfig.json, a type-check config, was changed: `strict` was set to false, `noUnusedLocals: true` was removed");
    tsconfig({ strictNullChecks: false });
    expect(await said()).toContain(": `strictNullChecks` was set to false");
  });

  it("says skipLibCheck went on and what exclude gained", async () => {
    tsconfig({ skipLibCheck: true }, { exclude: ["node_modules", "./src/legacy/**"] });
    expect(await said()).toContain(": `skipLibCheck` was turned on, `exclude` gained src/legacy");
  });

  it("claims nothing past `was changed` for a change that turned nothing off, or a file it cannot read", async () => {
    const plain = "tsconfig.json, a type-check config, was changed";
    tsconfig({ noImplicitReturns: true, noImplicitAny: true, checkJs: false }, { exclude: ["node_modules/"] });
    expect(await said()).toBe(plain);
    put("tsconfig.json", "{ \"compilerOptions\": { \"strict\": ");
    expect(await said()).toBe(plain);
  });
});

describe("comments that suppress a check", () => {
  it("counts the net increase per kind and names the files", async () => {
    put("src/b.ts", "/* eslint-disable */\n// @ts-expect-error no types\nexport const b = 1; // eslint-disable-line\n{/* @ts-ignore */}\n");
    put("src/c.py", "import os  # noqa: F401\nx = f()  # type: ignore[no-any]\n");
    put("src/d.ts", "// @ts-ignore\nexport const d = 1;\n");
    expect((await facts()).sort()).toEqual([
      "1 more line with `# noqa` (src/c.py)", "1 more line with `# type: ignore` (src/c.py)", "1 more line with `@ts-expect-error` (src/b.ts)",
      "1 more line with `eslint-disable-line` (src/b.ts)", "1 more line with `eslint-disable` (src/b.ts)", "2 more lines with `@ts-ignore` (src/b.ts, src/d.ts)",
    ]);
  });

  it("is silent when one moved to another line or file, or went away", async () => {
    put("src/a.ts", "export const a = 1;\n");
    put("src/b.ts", "export const b = 1;\n// eslint-disable-next-line no-console\nconsole.log(1);\n");
    expect(await facts()).toEqual([]);
    rmSync(join(repo, "src/b.ts"));
    expect(await facts()).toEqual([]);
    put("src/a.ts", BASE["src/a.ts"]);
    renameSync(join(repo, "src/a.ts"), join(repo, "src/moved.ts"));
    expect(await facts()).toEqual([]);
  });

  it("is silent on the words in a string, in prose, in another language's file, and in a fixture", async () => {
    put("src/b.ts", "const s = \"// @ts-ignore\";\nconst r = /eslint-disable/;\n// we never use eslint-disable here\n");
    put("notes.md", "Write `// @ts-ignore` only with a reason.\n# noqa\n");
    put("fixtures/x.ts", "// @ts-ignore\n");
    expect(await facts()).toEqual([]);
  });
});

describe("a ratchet", () => {
  it("states an entry raised, one added, a copy allowed in one more place, and a file the repo marks as one", async () => {
    put(".code-size-ratchet", "# only shrinks\nsrc/a.ts 450\nsrc/b.ts#run@88 131\nsrc/new.ts 500\n");
    put(".canonical-drift", "err src x3\nslug src,desktop x3  # both need it\n");
    put("limits.txt", "todo 9\n");
    expect(await facts()).toEqual([
      ".canonical-drift, a list that may only shrink: err raised from 2 to 3, slug now also allowed in desktop",
      ".code-size-ratchet, a list that may only shrink: src/a.ts raised from 412 to 450, src/new.ts added at 500",
      "limits.txt, a list that may only shrink: todo raised from 7 to 9",
    ]);
  });

  it("is silent on an entry lowered or taken out, one that followed its code, a note, and a ratchet newly adopted", async () => {
    put(".code-size-ratchet", "# only shrinks, reworded\nlib/a.ts 400\nsrc/b.ts#run@120 131\n");
    put(".canonical-drift", "slug src x2  # still both\n");
    put("apps/web/.code-size-ratchet", "src/big.ts 900\n");
    expect(await facts()).toEqual([]);
  });
});

describe("how the facts are told", () => {
  it("is nothing when there are none, and never throws where git cannot answer", async () => {
    expect(loosenedChecksNote([]) + loosenedChecksSection([])).toBe("");
    expect(await loosenedCheckFacts(join(repo, "no-such-folder"), "main")).toEqual([]);
    expect(await loosenedCheckFacts(repo, "no-such-branch")).toEqual([]);
  });

  it("stays short however much changed", async () => {
    put(".code-size-ratchet", Array.from({ length: 400 }, (_, i) => `src/${"long".repeat(20)}${i}.ts 900`).join("\n"));
    for (let i = 0; i < 30; i++) put(`p${i}/tsconfig.json`, "{}\n");
    g("add", "-A"); g("commit", "-qm", "many"); g("branch", "-f", "main");
    for (let i = 0; i < 30; i++) put(`p${i}/tsconfig.json`, "{ }\n");
    put(".code-size-ratchet", readFileSync(join(repo, ".code-size-ratchet"), "utf-8").replace(/900/g, "901"));
    const all = await facts();
    expect(all).toHaveLength(31);
    expect(loosenedChecksSection(all).length).toBeLessThan(3_000);
    expect(loosenedChecksNote(all)).toContain("and 23 more of the kind");
  });
});
