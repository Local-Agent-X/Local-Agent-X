// A place on another computer that is named inside what a call carries or a
// project file holds (a SQL statement, a `.git` pointer, a tsconfig), and is then
// followed by the database engine, git or the compiler: judged from its spelling
// before any of them looks. Counted by the same kind of pipe as
// other-computer-touch.test.ts, which covers the paths a call names outright.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import Database from "better-sqlite3";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { commonGitDirFromFiles, gitPlaceElsewhere } from "../agency/git-common-dir.js";
import { locateInRepo } from "../agency/repo-locate.js";
import { git, gitAsync } from "../agency/worktree-core.js";
import { judgeUnownedWorktree } from "../agency/worktree-unowned.js";
import { getApprovalManager } from "../approval-manager.js";
import { prepareAndroidTarget } from "../auto-build/scenario-scorer/android-target.js";
import { saveProfileName } from "../autonomy/profile-store.js";
import { getRuntimeConfig, setRuntimeConfig } from "../config.js";
import { composeGitArgs, execGit, execGitSync } from "../git-safety.js";
import { disposeLanguageIntel, getLanguageIntel } from "../language-intel/index.js";
import { SecurityLayer } from "../security/index.js";
import { acquireTurn, releaseTurn } from "../session/turn-lock.js";
import { OWNER_TURN, recordTurnStarter } from "../session/turn-starter.js";
import { staticBuildDistDir } from "../tools/app-run-target.js";
import { collectRuntimeTools } from "../tools/runtime-tool-names.js";
import type { LAXConfig, ServerEvent, ToolDefinition } from "../types.js";
import { dispatchOne } from "./dispatch-one.test-helper.js";
import { countPipeOpens, type PipeCounter } from "./pipe-counter.test-helper.js";

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "lax-far-in-"))), workspace = join(root, "workspace"), outside = join(root, "outside");
const NAME = `lax-far-in-${process.pid}.ts`, FAR = `//localhost/pipe/${NAME}`, FAR_WIN = FAR.replace(/\//g, "\\");
const MODES = ["workspace", "common", "unrestricted"] as const;
const DB = join(workspace, "data.db");
let pipe: PipeCounter | undefined, saved: LAXConfig | undefined, n = 0, chat = "";
let tools = new Map<string, ToolDefinition>();
const opensDuring = (act: () => unknown): Promise<number> => pipe!.opensDuring(act);

beforeAll(async () => {
  try { saved = getRuntimeConfig(); } catch { saved = undefined; }
  setRuntimeConfig({ ...(saved ?? {}), workspace, enableShell: true, enableHttp: true, enableBrowser: true } as unknown as LAXConfig);
  vi.stubEnv("LAX_DATA_DIR", join(root, "data"));
  mkdirSync(workspace, { recursive: true });
  mkdirSync(outside);
  const db = new Database(DB);
  db.exec("CREATE TABLE t (a TEXT); INSERT INTO t VALUES ('kept')");
  db.close();
  saveProfileName("Autonomous", true);
  tools = await collectRuntimeTools();
  if (process.platform === "win32") pipe = await countPipeOpens(NAME);
}, 120_000);
afterAll(async () => {
  disposeLanguageIntel();
  await pipe?.stop();
  vi.unstubAllEnvs();
  if (saved) setRuntimeConfig(saved);
  rmSync(root, { recursive: true, force: true });
});
beforeEach(() => {
  releaseTurn(chat);
  chat = `far-in-${++n}`;
  acquireTurn(chat, new AbortController());
  recordTurnStarter(chat, OWNER_TURN);
});

/** The call through every real gate and the real tool; any card is answered no. */
async function run(name: string, args: Record<string, unknown>, mode: (typeof MODES)[number]): Promise<{ said: string; cards: number }> {
  let cards = 0;
  const onEvent = (e: ServerEvent): void => { if (e.type === "approval_requested") { cards++; getApprovalManager().resolveApproval(e.approvalId, false); } };
  const result = await dispatchOne({ id: `call-${++n}`, name, args }, { toolMap: new Map([[name, tools.get(name)!]]), security: new SecurityLayer(workspace, mode), sessionId: chat, callContext: "local", onEvent });
  return { said: String(result.content), cards };
}
const sql = (query: string, mode: (typeof MODES)[number] = "common") => run("sql_query", { database: DB, query, readonly: false }, mode);
let folders = 0;
/** A new folder in the workspace holding `files`. */
function project(files: Record<string, string>): string {
  const dir = join(workspace, `p${++folders}`);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}
const gitIn = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf-8" }).trim();

const FAR_SQL = [
  `ATTACH DATABASE '${FAR_WIN}' AS z`, `ATTACH '${FAR}' AS z`, `/* a */ ATTACH "${FAR_WIN}" AS z`, `-- a\nATTACH '${FAR_WIN}' AS z KEY 'k'`,
  `ATTACH 'file:${FAR.replace("//localhost", "////localhost")}?mode=ro' AS z`, `ATTACH 'file://localhost//localhost/pipe/${NAME}' AS z`, `ATTACH 'FILE:${FAR}' AS z`,
  `ATTACH '\\\\' || 'localhost\\pipe\\${NAME}' AS z`, `ATTACH (SELECT '${FAR_WIN}') AS z`, `ATTACH CASE WHEN random() > 0 THEN 'a.db' ELSE '${FAR_WIN}' END AS z`,
  `ATTACH '\\\\?\\UNC\\localhost\\pipe\\${NAME}' AS z`, `ATTACH '\\\\.\\pipe\\${NAME}' AS z`, `ATTACH '\\\\\\localhost\\pipe\\${NAME}' AS z`,
  `VACUUM INTO '${FAR_WIN}'`, `VACUUM main INTO '${FAR}'`, `VACUUM INTO (SELECT '${FAR_WIN}' FROM t)`, `VACUUM INTO 'file:${FAR}'`,
  `PRAGMA temp_store_directory = '${FAR_WIN}'`, `PRAGMA main."temp_store_directory"('${FAR_WIN}')`, `EXPLAIN PRAGMA temp_store_directory = '${FAR_WIN}'`,
  `/**/PRAGMA data_store_directory = '${FAR_WIN}'`, `; PRAGMA temp_store_directory = '${FAR_WIN}'`, `SELECT load_extension('${FAR_WIN}')`,
];

describe.runIf(process.platform === "win32")("on Windows, a place another computer holds", () => {
  it("is heard by the pipe when something looks", async () => {
    expect(await opensDuring(() => { try { statSync(FAR); } catch { /* the pipe hangs up */ } })).toBeGreaterThan(0);
  });

  it.each(FAR_SQL)("is not opened by the database for: %s", async (query) => {
    for (const mode of MODES) {
      let said = "", cards = 0;
      expect(await opensDuring(async () => { ({ said, cards } = await sql(query, mode)); }), mode).toBe(0);
      expect(cards, said).toBe(0);
      expect(await opensDuring(() => run("sql_explain", { database: DB, query }, mode)), `explained, ${mode}`).toBe(0);
      expect(await opensDuring(() => run("sql_query", { database: DB, query }, mode)), `read-only, ${mode}`).toBe(0);
    }
  }, 60_000);

  it("is refused in the words every path gets", async () => {
    for (const query of [`ATTACH '${FAR_WIN}' AS z`, `VACUUM INTO '${FAR_WIN}'`]) expect((await sql(query)).said).toContain("is not on this computer");
  });

  const DOT_GIT: Array<[string, () => string]> = [
    ["a .git file's gitdir", () => project({ ".git": `gitdir: ${FAR}\n` })],
    ["a .git file's gitdir, spelled the Windows way", () => project({ ".git": `gitdir: ${FAR_WIN}` })],
    ["a commondir", () => project({ ".git": "gitdir: real\n", "real/HEAD": "ref: refs/heads/main\n", "real/commondir": `${FAR}\n` })],
    ["an alternates list", () => { const dir = project({}); mkdirSync(dir); gitIn(dir, "init", "-q"); writeFileSync(join(dir, ".git/objects/info/alternates"), `# a\n${FAR}\n`); return dir; }],
    ["a quoted alternates entry", () => { const dir = project({}); mkdirSync(dir); gitIn(dir, "init", "-q"); writeFileSync(join(dir, ".git/objects/info/alternates"), `"${FAR}"\n`); return dir; }],
    ["a config include", () => { const dir = project({}); mkdirSync(dir); gitIn(dir, "init", "-q"); gitIn(dir, "config", "include.path", FAR); return dir; }],
    ["a config an included config includes", () => { const dir = project({}); mkdirSync(dir); gitIn(dir, "init", "-q"); writeFileSync(join(dir, ".git/more"), `[include] path = "${FAR}"\n`); gitIn(dir, "config", "include.path", "more"); return dir; }],
    ["a worktree setting", () => { const dir = project({}); mkdirSync(dir); gitIn(dir, "init", "-q"); gitIn(dir, "config", "core.worktree", FAR_WIN); return dir; }],
    ["a submodule's .git file", () => {
      const dir = project({ ".gitmodules": '[submodule "s"]\n\tpath = s\n\turl = ./s\n', "s/a.txt": "a" });
      gitIn(dir, "init", "-q"); gitIn(join(dir, "s"), "init", "-q"); gitIn(join(dir, "s"), "add", "-A"); gitIn(join(dir, "s"), "commit", "-qm", "a");
      gitIn(dir, "add", "-A"); gitIn(dir, "commit", "-qm", "a");
      rmSync(join(dir, "s/.git"), { recursive: true, force: true }); writeFileSync(join(dir, "s/.git"), `gitdir: ${FAR}\n`);
      return dir;
    }],
  ];
  it.each(DOT_GIT)("is not followed out of %s", async (_name, make) => {
    const dir = make(), file = join(dir, "a.txt");
    const swallow = async (act: () => unknown): Promise<void> => { try { await act(); } catch { /* no repository here */ } };
    expect(gitPlaceElsewhere(dir)).not.toBeNull();
    const looks: Record<string, () => unknown> = {
      commonGitDirFromFiles: () => commonGitDirFromFiles(dir), locateInRepo: () => locateInRepo(file), judgeUnownedWorktree: () => judgeUnownedWorktree(dir, false),
      git: () => git("status --porcelain", dir), gitAsync: () => gitAsync("status --porcelain", dir),
      execGit: () => execGit(composeGitArgs("add -A"), { cwd: dir }), execGitSync: () => execGitSync(composeGitArgs("log -1"), { cwd: dir, encoding: "utf-8", stdio: "pipe" }),
    };
    const opened: Record<string, number> = {};
    for (const [name, look] of Object.entries(looks)) opened[name] = await opensDuring(() => swallow(look));
    opened.write = await opensDuring(() => run("write", { path: file, content: "x" }, "workspace"));
    opened.edit = await opensDuring(() => run("edit", { path: file, old_string: "x", new_string: "y" }, "workspace"));
    expect(Object.entries(opened).filter(([, count]) => count > 0)).toEqual([]);
    expect(existsSync(file)).toBe(true);
  }, 60_000);

  it("is not followed out of a .git file the model writes", async () => {
    const dir = project({ "a.txt": "a" });
    expect(await opensDuring(async () => {
      await run("write", { path: join(dir, ".git"), content: `gitdir: ${FAR}` }, "workspace");
      await run("write", { path: join(dir, "b.txt"), content: "b" }, "workspace");
    })).toBe(0);
  });

  const CONFIG = (extra: object): string => JSON.stringify({ compilerOptions: { module: "nodenext", noEmit: true }, include: ["*.ts"], ...extra });
  const CODE: Array<[string, Record<string, string>]> = [
    ["a reference path", { "a.ts": `/// <reference path="${FAR}" />\nexport const a = 1;\n` }],
    ["a reference path under a tsconfig", { "tsconfig.json": CONFIG({}), "a.ts": `/// <reference path="${FAR}" />\nexport const a = 1;\n` }],
    ["imports", { "a.ts": `import x from "${FAR}";\nimport y from "${FAR.replace(".ts", ".js")}";\nimport z = require("${FAR}");\nexport const a = [x, y, z, import("${FAR}")];\n` }],
    ["a types reference", { "a.ts": `/// <reference types="${FAR}" />\nexport const a = 1;\n` }],
    ["extends", { "tsconfig.json": CONFIG({ extends: FAR.replace(".ts", ".json") }), "a.ts": "export const a = 1;\n" }],
    ["extends, as named", { "tsconfig.json": CONFIG({ extends: [FAR] }), "a.ts": "export const a = 1;\n" }],
    ["files", { "tsconfig.json": CONFIG({ files: ["a.ts", FAR] }), "a.ts": "export const a = 1;\n" }],
    ["include", { "tsconfig.json": CONFIG({ include: ["*.ts", `${FAR}/**/*`] }), "a.ts": "export const a = 1;\n" }],
    ["only a far include", { "tsconfig.json": CONFIG({ include: [`${FAR}/*`] }), "a.ts": "export const a = 1;\n" }],
    ["paths", { "tsconfig.json": CONFIG({ compilerOptions: { module: "nodenext", paths: { "@/*": [`${FAR}/*`], x: [FAR] } } }), "a.ts": 'import a from "@/a.js"; import x from "x"; export { a, x };\n' }],
    ["baseUrl", { "tsconfig.json": CONFIG({ compilerOptions: { module: "esnext", moduleResolution: "bundler", baseUrl: FAR } }), "a.ts": 'import a from "q"; export { a };\n' }],
    ["rootDirs", { "tsconfig.json": CONFIG({ compilerOptions: { module: "nodenext", rootDirs: [".", FAR] } }), "a.ts": 'import a from "./q.js"; export { a };\n' }],
    ["references", { "tsconfig.json": JSON.stringify({ files: [], references: [{ path: FAR }] }), "a.ts": "export const a = 1;\n" }],
    ["references beside files", { "tsconfig.json": CONFIG({ include: ["b/*.ts"], references: [{ path: FAR }] }), "a.ts": "export const a = 1;\n" }],
    ["typeRoots", { "tsconfig.json": CONFIG({ compilerOptions: { module: "nodenext", typeRoots: [FAR], types: ["q"] } }), "a.ts": "export const a = 1;\n" }],
    ["a package's entry", { "tsconfig.json": CONFIG({}), "node_modules/q/package.json": JSON.stringify({ name: "q", version: "1.0.0", types: FAR, main: FAR }), "a.ts": 'import a from "q"; export { a };\n' }],
  ];
  it.each(CODE)("is not looked at by the compiler for %s", async (_name, files) => {
    const dir = project(files), file = join(dir, "a.ts"), intel = getLanguageIntel();
    const opened: Record<string, number> = {
      diagnostics: await opensDuring(() => intel.getDiagnostics([file])),
      references: await opensDuring(() => intel.findReferences({ file, line: 1, column: 14 })),
      imports: await opensDuring(async () => (await intel.importResolver()).importsOf(file, files["a.ts"])),
      search: await opensDuring(() => run("structural_search", { symbol: "a", path: dir }, "common")),
    };
    expect(Object.entries(opened).filter(([, count]) => count > 0)).toEqual([]);
  }, 60_000);

  it("is not looked at for a finished app's output folder, or an APK its launch file names", async () => {
    const app = project({ ".lax/run-target.json": JSON.stringify({ mode: "static-build", distDir: FAR, framework: "vite" }) });
    expect(await opensDuring(() => expect(staticBuildDistDir(app)).toBeNull())).toBe(0);
    const launch = { start: "", readyUrl: "", readyTimeoutMs: 5_000, android: { apk: FAR, package: "com.x" } };
    expect(await opensDuring(() => expect(prepareAndroidTarget(app, launch)).rejects.toThrow("is not on this computer"))).toBe(0);
  });
});

describe("a file on this computer that a SQL statement names", () => {
  const file = (dir: string, name: string): string => join(dir, name).replace(/\\/g, "/");

  it("is written where the write tool may write, and nowhere else", async () => {
    for (const mode of ["workspace", "common"] as const) for (const query of ["VACUUM INTO '%'", "ATTACH '%' AS z"]) {
      const target = file(outside, `${mode}-${query.slice(0, 3)}.db`);
      const wrote = await run("write", { path: target, content: "x" }, mode), said = (await sql(query.replace("%", target), mode)).said;
      expect([existsSync(target), wrote.said.includes("outside workspace"), said.includes("outside workspace")], said).toEqual([false, true, true]);
    }
    const inside = file(workspace, "copy.db");
    expect((await sql(`VACUUM INTO '${inside}'`, "workspace")).said).toContain("Query executed");
    expect(existsSync(inside)).toBe(true);
    expect((await sql(`ATTACH '${inside}' AS z`, "workspace")).said).toContain("Query executed");
  });

  it("is refused when the statement works its name out, or gives it as a URI", async () => {
    const target = file(workspace, "worked-out.db");
    for (const query of [`VACUUM INTO '${target.slice(0, -3)}' || '.db'`, `ATTACH (SELECT '${target}') AS z`, `ATTACH 'file:${target}' AS z`]) {
      expect((await sql(query, "unrestricted")).said, query).toContain("plain path");
      expect(existsSync(target), query).toBe(false);
    }
  });

  it("changes nothing for the statements that name none", async () => {
    for (const query of ["VACUUM", "PRAGMA user_version = 3", "BEGIN", "REINDEX", "ANALYZE", "ATTACH ':memory:' AS z", "ATTACH '' AS z", "INSERT INTO t VALUES ('PRAGMA temp_store_directory')", "-- a note\nUPDATE t SET a = a", "CREATE TABLE u (b)"]) {
      expect((await sql(query, "workspace")).said, query).toContain("Query executed");
    }
    expect((await sql("PRAGMA user_version", "workspace")).said).toContain("| 3 |");
    expect((await sql("EXPLAIN SELECT * FROM t", "workspace")).said).toContain("opcode");
    expect((await run("sql_explain", { database: DB, query: "SELECT * FROM t" }, "workspace")).said).toContain("SCAN t");
  });
});

describe("a project on this computer", () => {
  it("keeps its repository, its linked worktrees, submodules, alternates and a remote on a share", async () => {
    const dir = project({ "a.txt": "a" });
    gitIn(dir, "init", "-q"); gitIn(dir, "add", "-A"); gitIn(dir, "commit", "-qm", "a");
    gitIn(dir, "remote", "add", "origin", "//nas/repos/a.git");
    writeFileSync(join(dir, ".git/objects/info/alternates"), `${join(workspace, "none").replace(/\\/g, "/")}\n`);
    const linked = join(workspace, "linked");
    gitIn(dir, "worktree", "add", "-q", linked);
    for (const at of [dir, linked]) {
      expect(gitPlaceElsewhere(at, true)).toBeNull();
      expect(await gitAsync("rev-parse --abbrev-ref HEAD", at)).toBeTruthy();
    }
    expect(locateInRepo(join(linked, "a.txt"))?.repoKey).toBe(locateInRepo(join(dir, "a.txt"))?.repoKey);
  });

  it("is still type-checked, through what its config names", async () => {
    const dir = project({
      "tsconfig.json": JSON.stringify({ extends: "./base.json", files: [], references: [{ path: "./app" }] }), "base.json": "{}",
      "app/tsconfig.json": JSON.stringify({ compilerOptions: { strict: true, module: "nodenext", paths: { "@/*": ["./lib/*"] } }, include: ["**/*.ts"] }),
      "app/lib/n.ts": "export const n: number = 1;\n", "app/a.ts": 'import { n } from "@/n.js";\nexport const s: string = n;\n',
    });
    const found = await getLanguageIntel().getDiagnostics([join(dir, "app/a.ts")]);
    expect(found.map((d) => d.message).join()).toContain("not assignable");
    expect(found).toHaveLength(1);
  });
});
