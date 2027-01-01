/**
 * `wrangler pages deploy .` uploads one folder, and its review covered the whole
 * repository around it: 21 commits and 111 files for one changed email, stopped by
 * findings in files the deploy did not send (2027-01-01). The review now reads the
 * folder, and the whole tree, saying why, whenever the upload may hold more than
 * git shows there. Real git in a temp directory, no network.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeChangeSet } from "./change-set.js";
import { publishOperations } from "../publish-operation.js";

let repo: string;
let outside: string;

function git(...args: string[]): void {
  execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], {
    cwd: repo, stdio: ["ignore", "pipe", "pipe"],
  });
}

function write(file: string, content: string): void {
  mkdirSync(join(repo, file, ".."), { recursive: true });
  writeFileSync(join(repo, file), content);
}

const deployOp = (command: string) => publishOperations("bash", { command, cwd: repo }).find((op) => op.label.startsWith("wrangler pages"))!;

async function reviewed(command: string): Promise<{ files: string[]; base: string; commits: string[] }> {
  const { parts: [part], unknown } = await computeChangeSet([deployOp(command)]);
  expect(unknown).toEqual([]);
  return { files: part.files.map((f) => f.path).sort(), base: part.baseLabel, commits: part.commits.map((c) => c.subject) };
}

const DEPLOY = "cd apps/landing && npx wrangler pages deploy . --project-name site --branch main 2>&1 | tail -5";

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "lax-pages-scope-"));
  outside = mkdtempSync(join(tmpdir(), "lax-pages-outside-"));
  git("init", "-q", "-b", "main");
  write("apps/api/src/session.ts", "export const session = 1;\n");
  git("add", "-A");
  git("commit", "-q", "-m", "api");
  write("apps/landing/index.html", "<a href=\"mailto:old@example.com\">Write to us</a>\n");
  write("apps/landing/css/site.css", "a { color: red }\n");
  git("add", "-A");
  git("commit", "-q", "-m", "landing");
});

afterEach(() => {
  for (const dir of [repo, outside]) rmSync(dir, { recursive: true, force: true });
});

describe("wrangler pages deploy: the command names the folder", () => {
  it.each([
    ["npx wrangler pages deploy . --project-name site", "."],
    ["wrangler pages deploy --project-name site --branch main --commit-message 'new mail' dist", "dist"],
    ["wrangler pages publish ./out --commit-dirty=true", "./out"],
    ["wrangler pages deploy --project-name site", undefined],
    ["wrangler pages deploy dist --not-known-here value", undefined],
    ["wrangler pages deploy dist --config other.toml", undefined],
  ])("%s", (command, directory) => {
    expect(deployOp(command).uploads).toEqual({ tool: "wrangler", ...(directory ? { directory } : {}) });
  });

  it("a project's name in front of the subcommand does not hide the deploy", () => {
    expect(deployOp("wrangler --project-name site pages deploy dist")?.uploads).toEqual({ tool: "wrangler", directory: "dist" });
  });

  it("wrangler deploy bundles a Worker from anywhere, and names nothing", () => {
    expect(publishOperations("bash", { command: "wrangler deploy", cwd: repo })[0].uploads).toBeUndefined();
  });

  it("says what ran first when that may write files, and not what only reads or moves", () => {
    expect(deployOp("npm run build && wrangler pages deploy dist").ranBefore).toBe("npm");
    expect(deployOp("cat a > dist/b.html; wrangler pages deploy dist").ranBefore).toBe("cat");
    expect(deployOp("cd apps && git status && ls 2>/dev/null && wrangler pages deploy dist > out.log && npm test").ranBefore).toBeUndefined();
  });
});

describe("wrangler pages deploy: the review reads the folder", () => {
  it("its files and its commits, not the repository around it", async () => {
    write("apps/api/src/session.ts", "export const session = 2;\n");
    write("apps/landing/new.html", "<p>new</p>\n");
    const { files, base, commits } = await reviewed(DEPLOY);
    expect(files).toEqual(["apps/landing/css/site.css", "apps/landing/index.html", "apps/landing/new.html"]);
    expect(base).toContain("limited to what wrangler pages deploy uploads (apps/landing)");
    expect(commits).toEqual(["landing"]);
  });

  it("an edit in the folder changes the fingerprint; an edit elsewhere does not", async () => {
    const fingerprint = async () => (await computeChangeSet([deployOp("wrangler pages deploy apps/landing")])).fingerprint;
    const first = await fingerprint();
    write("apps/api/src/session.ts", "export const session = 2;\n");
    expect(await fingerprint()).toBe(first);
    write("apps/landing/index.html", "<a href=\"mailto:new@example.com\">Write to us</a>\n");
    expect(await fingerprint()).not.toBe(first);
  });

  it("with what wrangler never uploads in it", async () => {
    write(".gitignore", "node_modules\n.wrangler\n");
    write("apps/landing/node_modules/x/index.js", "1\n");
    write("apps/landing/.wrangler/cache.json", "{}\n");
    expect((await reviewed(DEPLOY)).base).toContain("limited to");
  });
});

describe("wrangler pages deploy: the whole tree, and why, where the folder may not be all", () => {
  const wholeTree = async (why: string, command = DEPLOY) => {
    const { files, base } = await reviewed(command);
    expect(base).not.toContain("limited to");
    expect(base).toContain(`the whole working tree and not only the folder it names, because ${why}`);
    expect(files).toContain("apps/api/src/session.ts");
  };

  it("functions beside where it runs", async () => {
    write("apps/landing/functions/api.ts", "export { session } from '../../api/src/session';\n");
    await wholeTree("the functions folder");
  });

  it("functions where it runs, above the folder", async () => {
    write("functions/api.ts", "export const onRequest = 1;\n");
    await wholeTree("the functions folder", "wrangler pages deploy apps/landing");
  });

  it("a _worker.js in the folder", async () => {
    write("apps/landing/_worker.js", "export default {};\n");
    await wholeTree("its _worker.js");
  });

  it.each(["apps/landing/wrangler.toml", "wrangler.jsonc", "apps/wrangler.json", ".wrangler/deploy/config.json"])("a config at %s", async (file) => {
    write(file, "{}\n");
    await wholeTree(join(repo, file));
  });

  it("a folder git ignores", async () => {
    write(".gitignore", "dist\n");
    write("dist/index.html", "<p>built</p>\n");
    await wholeTree("git ignores dist/", "wrangler pages deploy dist");
  });

  it("a file in the folder that git ignores", async () => {
    write(".gitignore", ".env\n");
    write("apps/landing/.env", "A=1\n");
    await wholeTree("git ignores apps/landing/.env");
  });

  it("a link in the folder", async () => {
    writeFileSync(join(outside, "a.html"), "<p>outside</p>\n");
    symlinkSync(outside, join(repo, "apps/landing/linked"), "junction");
    await wholeTree("linked in it is a link");
  });

  it("a repository of its own in the folder", async () => {
    write("apps/landing/theme/.git", "gitdir: elsewhere\n");
    await wholeTree("theme is a git repository of its own");
  });

  it("a command before it that may write the folder", async () => {
    await wholeTree("the command runs npm first", "npm run build && wrangler pages deploy apps/landing");
  });

  it("no folder named, one that is not there, the whole repository, or one outside it", async () => {
    await wholeTree("the command names no single folder", "wrangler pages deploy --project-name site");
    await wholeTree("$OUT is not a folder", "wrangler pages deploy '$OUT'");
    await wholeTree("it is the whole repository", "wrangler pages deploy .");
    await wholeTree("it is outside the repository", `wrangler pages deploy "${outside.replace(/\\/g, "/")}"`);
  });
});
