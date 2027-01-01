/**
 * The change set comes from real git against a local bare remote — no network.
 * Each case builds the repository state a publish would start from and checks
 * that the change set names exactly what would ship.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The fixtures push to a bare repository on disk, the one remote a test can
// reach, and the transport guard refuses a remote on this machine by design
// (push-dry-run.test.ts covers it), so here it stands aside.
vi.mock("./push-transport-guard.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./push-transport-guard.js")>()),
  approvedPushTargets: async (cwd: string, args: string[]) => (await import("./push-remote.test-helper.js")).uncheckedTargets(cwd, args),
}));

import { computeChangeSet, computeCommitChangeSet } from "./change-set.js";
import { changeSetIsEmpty } from "./change-set-types.js";
import { publishOperations, type PublishOperation } from "../publish-operation.js";

let root: string;
let remote: string;
let work: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function commit(file: string, content: string, message: string): string {
  writeFileSync(join(work, file), content);
  git(work, "add", file);
  git(work, "commit", "-q", "-m", message);
  return git(work, "rev-parse", "HEAD");
}

function push(pushArgs: string[], cwd = work): PublishOperation {
  return { kind: "git-push", label: ["git push", ...pushArgs].join(" "), tool: "bash", cwd, pushArgs };
}

function deploy(cwd = work): PublishOperation {
  return { kind: "deploy", label: "vercel --prod", tool: "bash", cwd };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "lax-changeset-"));
  remote = join(root, "remote.git");
  const seed = join(root, "seed");
  git(root, "init", "-q", "--bare", "-b", "main", remote);
  mkdirSync(seed);
  git(seed, "init", "-q", "-b", "main");
  writeFileSync(join(seed, "README.md"), "# app\n");
  git(seed, "add", "README.md");
  git(seed, "commit", "-q", "-m", "initial");
  git(seed, "remote", "add", "origin", remote);
  git(seed, "push", "-q", "origin", "main");
  work = join(root, "work");
  git(root, "clone", "-q", remote, work);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("computeChangeSet — git push", () => {
  it("a new branch is reviewed from its merge-base with the remote default branch", async () => {
    git(work, "checkout", "-q", "-b", "feature");
    commit("policy.sql", "create policy all_read on emails for select using (true);\n", "add emails policy");
    commit("send.ts", "export const send = 1;\n", "add sender");
    const cs = await computeChangeSet([push(["-u", "origin", "feature"])]);
    expect(cs.unknown).toEqual([]);
    const [part] = cs.parts;
    expect(part.refs).toEqual([expect.objectContaining({ remoteRef: "refs/heads/feature", status: "new" })]);
    expect(part.commits.map((c) => c.subject)).toEqual(["add emails policy", "add sender"]);
    expect(part.files.map((f) => f.path).sort()).toEqual(["policy.sql", "send.ts"]);
    expect(part.fileDiffs.find((d) => d.path === "policy.sql")?.text).toContain("+create policy all_read");
    expect(part.baseLabel).toContain("origin/main");
    // The dry run's -u did not configure an upstream.
    expect(() => git(work, "rev-parse", "--abbrev-ref", "feature@{u}")).toThrow();
  });

  it("a fast-forward is reviewed old..new, and only the new commits", async () => {
    commit("a.ts", "export const a = 1;\n", "one");
    git(work, "push", "-q", "origin", "main");
    const newSha = commit("b.ts", "export const b = 2;\n", "two");
    const cs = await computeChangeSet([push([])]);
    const [part] = cs.parts;
    expect(part.refs?.[0]).toMatchObject({ status: "fast-forward", newSha });
    expect(part.commits.map((c) => c.subject)).toEqual(["two"]);
    expect(part.files).toEqual([{ status: "A", path: "b.ts" }]);
  });

  it("names every ref a multi-ref push would update", async () => {
    commit("a.ts", "1\n", "main work");
    git(work, "checkout", "-q", "-b", "side");
    commit("s.ts", "2\n", "side work");
    const cs = await computeChangeSet([push(["origin", "main", "side"])]);
    const refs = cs.parts[0].refs!.map((r) => [r.remoteRef, r.status]).sort();
    expect(refs).toEqual([["refs/heads/main", "fast-forward"], ["refs/heads/side", "new"]]);
    expect(cs.parts[0].commits.map((c) => c.subject).sort()).toEqual(["main work", "side work"]);
  });

  it("a mirror push shows what it would take away as unknown, and the review says why", async () => {
    git(work, "push", "-q", "origin", "HEAD:refs/heads/only-there");
    git(work, "update-ref", "-d", "refs/remotes/origin/only-there");
    const cs = await computeChangeSet([push(["--mirror", "origin"])]);
    expect(cs.parts[0].refs).toContainEqual(expect.objectContaining({ remoteRef: "refs/heads/only-there", status: "unknown" }));
    expect(cs.parts[0]).not.toHaveProperty("notSeen");
    expect(cs.unknown).toEqual([expect.objectContaining({ reason: expect.stringMatching(/does not show to a reader.*not known$/) })]);
    expect(changeSetIsEmpty(cs)).toBe(false);
  });

  it("an up-to-date push ships nothing", async () => {
    const cs = await computeChangeSet([push([])]);
    expect(cs.parts[0].refs?.[0].status).toBe("up-to-date");
    expect(changeSetIsEmpty(cs)).toBe(true);
  });

  it("refuses a dry run that would execute a program", async () => {
    const cs = await computeChangeSet([push(["--receive-pack=touch pwned", "origin", "main"])]);
    expect(cs.parts).toEqual([]);
    expect(cs.unknown[0].reason).toMatch(/receive-pack/);
    expect(cs.unknown[0].unsafe).toBe(true); // a git push still asks for this one
  });

  it("no test's dry run reaches a network remote (test-env.ts GIT_ALLOW_PROTOCOL)", async () => {
    const cs = await computeChangeSet([push(["https://example.invalid/acme/app.git", "main"])]);
    expect(cs.unknown[0].reason).toMatch(/transport 'https' not allowed/);
  });

  it("a push git cannot dry-run is unknown, with git's reason", async () => {
    const cs = await computeChangeSet([push(["no-such-remote", "main"])]);
    expect(cs.parts).toEqual([]);
    expect(cs.unknown[0].reason).toMatch(/dry-run failed/);
    expect(cs.unknown[0].unsafe).toBeUndefined(); // merely failed: a git push goes on
  });

  it("the fingerprint is stable for the same change set and moves when the diff does", async () => {
    commit("a.ts", "1\n", "one");
    const a = await computeChangeSet([push([])]);
    const b = await computeChangeSet([push([])]);
    expect(b.fingerprint).toBe(a.fingerprint);
    commit("a.ts", "2\n", "two");
    const c = await computeChangeSet([push([])]);
    expect(c.fingerprint).not.toBe(a.fingerprint);
  });
});

// From the shell command to the change set: what a push runs with reaches the
// dry run, which would otherwise review the push to the URL the command names.
describe("computeChangeSet — a push's own git options and environment", () => {
  const ops = (command: string) => publishOperations("bash", { command, _cwd: work });
  const slashes = (p: string) => p.replace(/\\/g, "/");

  it("a command-line pushInsteadOf is unknown, not a push to the URL it names", async () => {
    const evil = join(root, "evil.git");
    git(root, "init", "-q", "--bare", "-b", "main", evil);
    commit("a.ts", "1\n", "one");
    const cs = await computeChangeSet(ops(`git -c url.${slashes(evil)}.pushInsteadOf=${slashes(remote)} push ${slashes(remote)} main`));
    expect(cs.parts).toEqual([]);
    expect(cs.unknown[0].reason).toMatch(/pushinsteadof/);
    expect(cs.unknown[0].unsafe).toBe(true);
  });

  it("a variable set for the push is unknown, however it is set", async () => {
    commit("a.ts", "1\n", "one");
    for (const command of [
      "GIT_SSH_COMMAND=x git push origin main",
      "export GIT_SSH_COMMAND=x; git push origin main",
      "read GIT_SSH_COMMAND <<< x; export GIT_SSH_COMMAND; git push origin main",
      "printf -v GIT_SSH_COMMAND x; export GIT_SSH_COMMAND; git push origin main",
    ]) {
      const cs = await computeChangeSet(ops(command));
      expect(cs.unknown.map((u) => u.reason), command).toEqual([expect.stringMatching(/GIT_SSH_COMMAND/)]);
    }
  });

  it("a commit the same command makes before the push is reviewed from the working tree, never 'nothing new would ship'", async () => {
    // The shape that pushed b9281c4 unreviewed: the dry run ran before the
    // commit existed, so it saw an up-to-date HEAD. Now the review reads what
    // the commit can contain: every uncommitted and untracked change.
    writeFileSync(join(work, "README.md"), "# app\nreworded\n");
    writeFileSync(join(work, "new.ts"), "export const n = 1;\n");
    expect(changeSetIsEmpty(await computeChangeSet(ops("git push origin HEAD")))).toBe(true);
    for (const command of [
      "git commit -qam \"Reword\" && git push origin HEAD",
      "git add -A && git commit -qm \"Reword\" && git push",
      "git add -A && git commit -qm \"Reword\" && git push -u origin main 2>&1 | tail -5",
    ]) {
      const cs = await computeChangeSet(ops(command));
      expect(cs.unknown, command).toEqual([]);
      expect(cs.parts, command).toHaveLength(1);
      expect(cs.parts[0].includesWorkingTree).toBe(true);
      expect(cs.parts[0].files.map((f) => f.path).sort()).toEqual(["README.md", "new.ts"]);
      expect(cs.parts[0].baseLabel).toMatch(/git commit this command runs before pushing is not made yet/);
    }
  });

  it("a commit before a push of some other ref, or a checkout or pull before a push, stays unknown", async () => {
    writeFileSync(join(work, "README.md"), "# app\nreworded\n");
    for (const command of [
      "git commit -qam x && git push origin side",
      "git commit -qam x && git push origin HEAD:release",
      "git commit -qam x && git push --all origin",
      "git checkout -q -b other && git push origin other",
      "git commit -qam x && git pull -q && git push",
    ]) {
      const cs = await computeChangeSet(ops(command));
      expect(cs.parts, command).toEqual([]);
      expect(cs.unknown, command).toEqual([expect.objectContaining({ reason: expect.stringMatching(/before git push.*its own call/) })]);
    }
  });

  it("the same push before and after a commit in one command is not folded into one review", async () => {
    commit("a.ts", "1\n", "one");
    writeFileSync(join(work, "a.ts"), "2\n");
    const cs = await computeChangeSet(ops("git push origin main && git commit -qam two && git push origin main"));
    expect(cs.unknown).toEqual([]);
    expect(cs.parts.map((p) => p.includesWorkingTree)).toEqual([false, true]);
    expect(cs.parts[0].commits.map((c) => c.subject)).toEqual(["one"]);
  });

  it("a second push that differs only in what it runs with is not folded into the first", async () => {
    commit("a.ts", "1\n", "one");
    const cs = await computeChangeSet(ops("git push origin main && GIT_SSH_COMMAND=x git push origin main"));
    expect(cs.parts).toHaveLength(1);
    expect(cs.unknown.map((u) => u.reason)).toEqual([expect.stringMatching(/GIT_SSH_COMMAND/)]);
  });
});

describe("computeChangeSet — deploy (working tree ships)", () => {
  it("a word that may be a folder is a deploy when the folder is there, and unrecognized when it is not", async () => {
    const ops = publishOperations("bash", { command: "vercel site", _cwd: work });
    const missing = await computeChangeSet(ops);
    expect(missing.parts).toEqual([]);
    expect(missing.unknown).toEqual([expect.objectContaining({ label: "vercel site", unrecognized: true, reason: expect.stringContaining("nothing named site") })]);
    mkdirSync(join(work, "site"));
    writeFileSync(join(work, "site", "index.html"), "hi");
    const there = await computeChangeSet(ops);
    expect(there.unknown).toEqual([]);
    expect(there.parts[0].files.map((f) => f.path)).toEqual(["site/index.html"]);
  });

  it("a deploy tool's command nobody listed is unrecognized, a folder of its name or not", async () => {
    mkdirSync(join(work, "frobnicate"));
    const cs = await computeChangeSet(publishOperations("bash", { command: "wrangler frobnicate", _cwd: work }));
    expect(cs.parts).toEqual([]);
    expect(cs.unknown).toEqual([expect.objectContaining({ label: "wrangler frobnicate", unrecognized: true, reason: expect.stringContaining("may deploy something or nothing") })]);
  });

  it("includes unpushed commits, uncommitted edits, and untracked files", async () => {
    commit("app.ts", "export const v = 1;\n", "unpushed");
    writeFileSync(join(work, "README.md"), "# app\nedited\n");
    writeFileSync(join(work, "new-secret.ts"), "export const key = 'sk_live_x';\n");
    const cs = await computeChangeSet([deploy()]);
    const [part] = cs.parts;
    expect(part.includesWorkingTree).toBe(true);
    expect(part.commits.map((c) => c.subject)).toEqual(["unpushed"]);
    expect(part.files).toEqual(expect.arrayContaining([
      { status: "A", path: "app.ts" },
      { status: "M", path: "README.md" },
      { status: "??", path: "new-secret.ts" },
    ]));
    expect(part.fileDiffs.find((d) => d.path === "new-secret.ts")?.text).toContain("+export const key");
    expect(part.baseLabel).toContain("origin/main");
  });

  // A firebase deploy's reviewer, shown only "firebase deploy", said the deploy
  // ran without `-P live` when it had it (2026-11-30).
  it("carries the whole command line, flags included, for the reviewer", async () => {
    const command = "npx firebase deploy --only hosting -P live 2>&1 | tail -15";
    const [part] = (await computeChangeSet([{ ...deploy(), label: "firebase deploy", command }])).parts;
    expect(part.label).toBe("firebase deploy");
    expect(part.command).toBe(command);
  });

  it("a branch with no upstream compares against the remote default branch", async () => {
    git(work, "checkout", "-q", "-b", "local-only");
    commit("x.ts", "x\n", "local commit");
    const [part] = (await computeChangeSet([deploy()])).parts;
    expect(part.baseLabel).toContain("remote's default branch");
    expect(part.commits.map((c) => c.subject)).toEqual(["local commit"]);
  });

  it("an edit to an untracked file changes the fingerprint", async () => {
    writeFileSync(join(work, "draft.ts"), "1\n");
    const a = await computeChangeSet([deploy()]);
    writeFileSync(join(work, "draft.ts"), "2\n");
    const b = await computeChangeSet([deploy()]);
    expect(b.fingerprint).not.toBe(a.fingerprint);
  });

  it("a repository with no remote ships its whole tree", async () => {
    const solo = join(root, "solo");
    mkdirSync(solo);
    git(solo, "init", "-q", "-b", "main");
    writeFileSync(join(solo, "index.html"), "<h1>hi</h1>\n");
    git(solo, "add", "index.html");
    git(solo, "commit", "-q", "-m", "site");
    const [part] = (await computeChangeSet([deploy(solo)])).parts;
    expect(part.baseLabel).toMatch(/whole tree/);
    expect(part.files).toEqual([{ status: "A", path: "index.html" }]);
  });

  it("a directory that is not a git repository is unknown, never passed", async () => {
    const plain = join(root, "plain");
    mkdirSync(plain);
    const cs = await computeChangeSet([deploy(plain)]);
    expect(cs.parts).toEqual([]);
    expect(cs.unknown).toEqual([expect.objectContaining({ label: "vercel --prod", reason: expect.stringMatching(/not inside a git repository/) })]);
    expect(changeSetIsEmpty(cs)).toBe(false);
  });

  it("a runtime-expanded directory is unknown", async () => {
    const cs = await computeChangeSet([{ ...deploy(), cwdUncertain: true }]);
    expect(cs.unknown[0].reason).toMatch(/run time/);
  });
});

describe("computeChangeSet — releases", () => {
  it("gh release create reviews the commits since the previous tag", async () => {
    commit("a.ts", "1\n", "before tag");
    git(work, "tag", "v1.0.0");
    commit("b.ts", "2\n", "after tag");
    const [part] = (await computeChangeSet([{ kind: "release", label: "gh release create", tool: "bash", cwd: work, explicitTarget: "v1.1.0" }])).parts;
    expect(part.baseLabel).toContain("v1.0.0");
    expect(part.commits.map((c) => c.subject)).toEqual(["after tag"]);
    expect(part.includesWorkingTree).toBe(false);
  });

  it("gh pr merge <number> is unknown — its diff is not local", async () => {
    const cs = await computeChangeSet([{ kind: "release", label: "gh pr merge", tool: "bash", cwd: work, explicitTarget: "42" }]);
    expect(cs.unknown[0].reason).toMatch(/pull request/);
  });
});

describe("computeCommitChangeSet — a commit that is not made yet", () => {
  const commitOp = (cwd = work) => ({ label: "git commit", tool: "bash", command: "git commit -m x", cwd });

  it("is every uncommitted and untracked change against HEAD, and nothing already committed", async () => {
    commit("old.ts", "export const old = 1;\n", "an earlier commit, not pushed");
    writeFileSync(join(work, "README.md"), "# app\nwith a policy\n");
    writeFileSync(join(work, "vercel.json"), "{ \"headers\": [] }\n");
    git(work, "add", "README.md");
    const cs = await computeCommitChangeSet([commitOp()]);
    expect(cs.unknown).toEqual([]);
    const [part] = cs.parts;
    expect(part).toMatchObject({ kind: "commit", label: "git commit", command: "git commit -m x", commits: [], includesWorkingTree: true, baseLabel: "HEAD (the last commit)" });
    expect(part.files.map((f) => f.path).sort()).toEqual(["README.md", "vercel.json"]);
    expect(part.fileDiffs.find((d) => d.path === "README.md")?.text).toContain("+with a policy");
    expect(changeSetIsEmpty(cs)).toBe(false);
  });

  it("is empty when there is nothing to commit", async () => {
    expect(changeSetIsEmpty(await computeCommitChangeSet([commitOp()]))).toBe(true);
  });

  it("a different change is a different fingerprint; the same change is the same one", async () => {
    writeFileSync(join(work, "a.ts"), "export const a = 1;\n");
    const first = await computeCommitChangeSet([commitOp()]);
    expect((await computeCommitChangeSet([commitOp()])).fingerprint).toBe(first.fingerprint);
    writeFileSync(join(work, "a.ts"), "export const a = 2;\n");
    expect((await computeCommitChangeSet([commitOp()])).fingerprint).not.toBe(first.fingerprint);
  });

  it("reads a repository once however many commits the call makes in it", async () => {
    writeFileSync(join(work, "a.ts"), "export const a = 1;\n");
    expect((await computeCommitChangeSet([commitOp(), commitOp()])).parts).toHaveLength(1);
  });

  it("is unknown outside a repository or when the directory is only known at run time", async () => {
    const outside = await computeCommitChangeSet([commitOp(root)]);
    expect(outside.parts).toEqual([]);
    expect(outside.unknown).toHaveLength(1);
    const runtime = await computeCommitChangeSet([{ ...commitOp(), cwdUncertain: true }]);
    expect(runtime.unknown[0].reason).toMatch(/only known at run time/);
  });
});
