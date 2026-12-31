// Every file under src/ and desktop/src that starts git itself, and what stands in
// front of it. A repository's own files say where git goes next, so a git started
// without git-safety.ts's check (refuseGitElsewhere) follows them; the app's own flags
// and reduced environment come from there too. A new direct spawn fails here.
//
// The scan reads the compiler's syntax tree: a program named "git" handed to something
// that runs one, kept in a constant or a `file:`/`program:` field, or found by one of the
// two functions that locate it. A program name worked out at run time is not seen.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

interface Starter { file: string; why: string }

/** Each runs refuseGitElsewhere before git starts, itself or through gitLaunch. */
const GUARDED: readonly Starter[] = [
  { file: "src/git-safety.ts", why: "the owner: execGitSync and execGit, and the one `git --exec-path` that finds the program and opens no repository" },
  { file: "src/agency/worktree-core.ts", why: "gitAsync: kills the whole process tree at its time limit and caps the output" },
  { file: "src/auto-build/git-helpers.ts", why: "gitRun: runs git in the shell cage, as its account" },
  { file: "src/canonical-loop/turn-loop/diff-evidence.ts", why: "cagedGit: runs git in the shell cage, and is ended by the turn's signal" },
  { file: "src/publish-review/git-exec.ts", why: "runGit: hashes the whole output and keeps a bounded part of it" },
];

/** Started with no check, each for a reason that holds without one. */
const UNGUARDED: readonly Starter[] = [
  { file: "src/doctor.ts", why: "`git --version`, which opens no repository" },
  { file: "src/machine-facts/probe.ts", why: "`git --version`, and the account's own name and email from the global config, in the server's own folder" },
  { file: "desktop/src/dist-freshness.ts", why: "a diff of two commits in the app's own checkout, which no session writes; the desktop app cannot import src/" },
  { file: "src/app-scaffold/kit/check-doc-paths.mjs", why: "the structure kit's own check, a synced copy that runs alone in every project it is dropped into" },
];
const REGISTRY = [...GUARDED, ...UNGUARDED];

const STARTS = /^(?:exec|spawn|fork|run|launch|start(?!sWith))|(?:Exec|Spawn|Run|Launch)/;
const PROGRAM_FIELD = /^(?:file|cmd|command|program|bin|exe|executable)$/i;
const LOCATORS = new Set(["gitArgv", "gitExecutable"]);

const leadingText = (node: ts.Node | undefined): string =>
  !node ? "" : ts.isStringLiteralLike(node) ? node.text : ts.isTemplateExpression(node) ? node.head.text : ts.isArrayLiteralExpression(node) ? leadingText(node.elements[0]) : "";
const isGit = (node: ts.Node | undefined): boolean => /^git(?:\.exe)?$/i.test(leadingText(node));
const isGitCommand = (node: ts.Node | undefined): boolean => /^git(?:\.exe)?(?:\s|$)/i.test(leadingText(node));

function startsGit(name: string, text: string): boolean {
  let found = false;
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : ts.isIdentifier(node.expression) ? node.expression.text : "";
      if (STARTS.test(callee) && isGitCommand(node.arguments[0])) found = true;
    } else if (ts.isPropertyAssignment(node) && PROGRAM_FIELD.test(node.name.getText()) && isGit(node.initializer)) found = true;
    else if (ts.isVariableDeclaration(node) && isGit(node.initializer)) found = true;
    else if (ts.isImportSpecifier(node) && LOCATORS.has((node.propertyName ?? node.name).text)) found = true;
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true));
  return found;
}

function sourcesUnder(folder: string): string[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const path = `${folder}/${entry.name}`;
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : sourcesUnder(path);
    return /\.(?:[cm]?[jt]s|[jt]sx)$/.test(entry.name) && !/\.test\.|test-helper|\.d\.ts$/.test(entry.name) ? [path] : [];
  });
}

describe("every file that starts git is registered with what stands in front of it", () => {
  const read = (file: string): string => readFileSync(join(process.cwd(), file), "utf-8");

  it("sees each way a file starts git, and not a mention of it", () => {
    for (const text of ['spawn("git", a)', 'execSync(`git log ${x}`)', 'cp.execFileSync("git.exe")', 'await execFileAsync("git", [])', 'runCaged({ file: "git", args })', 'const GIT = "git"; go(GIT)', 'import { gitArgv as g } from "x.js"', 'run(["git", "log"])']) expect(startsGit("a.ts", text), text).toBe(true);
    for (const text of ['w.startsWith("git ")', '// spawn("git")', 'const a = "git push"', 'execGit(["log"])', 'row({ command: "git push" })', 'run("github")']) expect(startsGit("a.ts", text), text).toBe(false);
  });

  it("a file that starts git is registered, and a registered one still does", () => {
    const found = [...sourcesUnder("src"), ...sourcesUnder("desktop/src")].filter((file) => startsGit(file, read(file)));
    expect(found.sort(), "a new direct git: run it through execGit, execGitSync or gitAsync; a runner of its own spawns what gitLaunch (src/git-safety.ts) returns and is added above").toEqual(REGISTRY.map((r) => r.file).sort());
  }, 120_000);

  it("a guarded one asks before it starts, and every entry says why", () => {
    for (const { file } of GUARDED) expect(read(file), file).toMatch(/\b(?:refuseGitElsewhere|gitLaunch)\(/);
    expect(REGISTRY.filter((r) => r.why.length < 20)).toEqual([]);
  });
});
