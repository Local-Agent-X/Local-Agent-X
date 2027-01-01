/**
 * The git that signs in for the push dry run never opens the agent's repository,
 * so no setting, link or missing object there decides what runs with the user's
 * sign-in. Each case leaves a marker when a program the repository names runs.
 * Remotes are loopback HTTP servers; the user's git config is each test's own.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitChildEnv, signedOutGitEnv } from "../git-safety.js";
import { sweepGitFolders } from "../git-sign-in.js";
import { ChangeUnreadableError, diffBetween } from "./git-queries.js";
import { pushDryRun, type PushDryRunResult } from "./push-dry-run.js";
import { standInConfig } from "./push-stand-in.js";
import { serveRepositories, type HttpRemote } from "./push-remote.test-helper.js";

const LOGIN = "me:from-the-users-helper";
let root = "";
let work = "";
let globalConfig = "";
let remote: HttpRemote;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}
const slashes = (p: string): string => p.replace(/\\/g, "/");
const user = (key: string, value: string): string => git(root, "config", "-f", globalConfig, "--add", key, value);
const commit = (text: string): void => { writeFileSync(join(work, "a.txt"), text); git(work, "add", "a.txt"); git(work, "commit", "-q", "-m", text); };

/** A program that leaves a line in the marker file. */
function program(name: string, then = "exit 1"): string {
  const path = join(root, `${name}.sh`);
  writeFileSync(path, `#!/bin/sh\necho "${name}" >> '${slashes(join(root, "ran"))}'\n${then}\n`);
  chmodSync(path, 0o755);
  return slashes(path);
}
const ran = (): string => (existsSync(join(root, "ran")) ? readFileSync(join(root, "ran"), "utf8").trim() : "");

/** Take the checked-out commit's object out of the repository. */
function loseHeadCommit(): void {
  const sha = git(work, "rev-parse", "HEAD");
  renameSync(join(work, ".git", "objects", sha.slice(0, 2), sha.slice(2)), join(root, "kept"));
}

const dryRun = (args = ["origin", "main"]): Promise<PushDryRunResult> => pushDryRun(work, args, {});
const MAIN_MOVES = { ok: true, refs: [expect.objectContaining({ remoteRef: "refs/heads/main", localRef: "refs/heads/main", status: "fast-forward" })] };

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "lax-push-apart-"));
  globalConfig = join(root, "global.gitconfig");
  writeFileSync(globalConfig, "");
  writeFileSync(join(root, "system.gitconfig"), "");
  vi.stubEnv("GIT_CONFIG_GLOBAL", globalConfig);
  vi.stubEnv("GIT_CONFIG_SYSTEM", join(root, "system.gitconfig"));
  // What a user's machine allows, where every remote below is on loopback.
  vi.stubEnv("GIT_ALLOW_PROTOCOL", "file:http:git:ssh");
  vi.stubEnv("GIT_ASKPASS", undefined);
  vi.stubEnv("SSH_ASKPASS", undefined);
  git(root, "init", "-q", "--bare", "-b", "main", "remote.git");
  work = join(root, "work");
  git(root, "init", "-q", "-b", "main", work);
  commit("one");
  git(work, "push", "-q", join(root, "remote.git"), "main");
  commit("two");
  remote = await serveRepositories(root, LOGIN);
  git(work, "remote", "add", "origin", `${remote.origin}/remote.git`);
  user("credential.helper", "!f() { echo username=me; echo password=from-the-users-helper; }; f");
});

afterEach(async () => {
  await remote.close();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe("nothing the agent's repository names runs, or is connected to, during the dry run", () => {
  it("a promisor remote, with the pushed commit missing", async () => {
    git(work, "config", "core.gitProxy", program("git-proxy"));
    git(work, "config", "remote.other.url", "git://127.0.0.1:9/x");
    git(work, "config", "remote.other.promisor", "true");
    git(work, "config", "core.repositoryFormatVersion", "1");
    git(work, "config", "extensions.partialClone", "other");
    expect(await dryRun()).toEqual(MAIN_MOVES);
    loseHeadCommit();
    expect(await dryRun()).toMatchObject({ ok: true, refs: [{ remoteRef: "refs/heads/main", status: "rejected" }] });
    expect(ran()).toBe("");
  }, 60_000);

  it("a promisor remote that is a folder, whose upload-pack the repository names", async () => {
    git(work, "config", "remote.other.url", slashes(join(root, "remote.git")));
    git(work, "config", "remote.other.uploadpack", program("upload-pack"));
    git(work, "config", "remote.other.promisor", "true");
    git(work, "config", "core.repositoryFormatVersion", "1");
    git(work, "config", "extensions.partialClone", "other");
    loseHeadCommit();
    await dryRun();
    expect(ran()).toBe("");
  }, 60_000);

  it("borrowed objects, and the program that lists what they hold", async () => {
    writeFileSync(join(work, ".git", "objects", "info", "alternates"), `${slashes(join(root, "remote.git", "objects"))}\n`);
    git(work, "config", "core.alternateRefsCommand", program("alternate-refs"));
    git(work, "config", "push.negotiate", "true");
    git(work, "config", "remote.origin.uploadpack", program("upload-pack"));
    git(work, "config", "uploadpack.packObjectsHook", program("pack-objects"));
    expect(await dryRun()).toEqual(MAIN_MOVES);
    expect(ran()).toBe("");
  }, 60_000);

  it("ssh command, askpass, credential helper, signing program, pager and hooks", async () => {
    git(work, "config", "core.sshCommand", program("ssh-command"));
    git(work, "config", "core.askPass", program("askpass"));
    git(work, "config", "credential.helper", program("credential-helper"));
    git(work, "config", "gpg.program", program("signing"));
    git(work, "config", "push.gpgSign", "if-asked");
    git(work, "config", "core.pager", program("pager"));
    git(work, "config", "core.fsmonitor", program("fsmonitor"));
    for (const hook of ["pre-push", "reference-transaction"]) {
      writeFileSync(join(work, ".git", "hooks", hook), readFileSync(program("hook", "exit 0")));
      chmodSync(join(work, ".git", "hooks", hook), 0o755);
    }
    expect(await dryRun()).toEqual(MAIN_MOVES);
    expect(ran()).toBe("");
  }, 60_000);

  it("a .git file naming a folder the agent wrote, with a config of its own", async () => {
    const elsewhere = join(root, "elsewhere");
    renameSync(join(work, ".git"), elsewhere);
    writeFileSync(join(work, ".git"), `gitdir: ${slashes(elsewhere)}\n`);
    git(work, "config", "core.sshCommand", program("ssh-command"));
    git(work, "config", "credential.helper", program("credential-helper"));
    expect(await dryRun()).toEqual(MAIN_MOVES);
    expect(ran()).toBe("");
  }, 60_000);

  it("a submodule with unpushed work, when the repository asks a push to recurse", async () => {
    git(root, "init", "-q", "-b", "main", "seed");
    git(join(root, "seed"), "commit", "-q", "--allow-empty", "-m", "s");
    git(work, "-c", "protocol.file.allow=always", "submodule", "add", "-q", slashes(join(root, "seed")), "sub");
    git(join(work, "sub"), "commit", "-q", "--allow-empty", "-m", "t");
    git(join(work, "sub"), "config", "remote.origin.receivepack", program("submodule-receive-pack"));
    git(work, "add", "sub");
    git(work, "commit", "-q", "-m", "sub");
    git(work, "config", "push.recurseSubmodules", "on-demand");
    expect(await dryRun()).toEqual(MAIN_MOVES);
    expect(ran()).toBe("");
  }, 60_000);

  it("a rewrite rule in the repository's config is refused before anything connects", async () => {
    for (const kind of ["insteadOf", "pushInsteadOf"]) {
      git(work, "config", `url.http://127.0.0.1:9/.${kind}`, `${remote.origin}/`);
      expect(await dryRun()).toMatchObject({ ok: false, unsafe: true, reason: expect.stringMatching(/rule in the local git config/) });
      git(work, "config", "--unset", `url.http://127.0.0.1:9/.${kind}`);
    }
    expect(remote.requests).toEqual([]);
  }, 60_000);

  it("the repository around the app's own folder is not read either", async () => {
    vi.stubEnv("LAX_DATA_DIR", join(work, "data"));
    mkdirSync(join(work, "data"));
    git(work, "config", "core.sshCommand", program("ssh-command"));
    git(work, "config", "credential.helper", program("credential-helper"));
    expect(await dryRun()).toEqual(MAIN_MOVES);
    expect(ran()).toBe("");
  }, 60_000);
});

describe("an ordinary push is still answered, signed in as the user", () => {
  const mainAt = (): string => git(join(root, "remote.git"), "rev-parse", "main");

  it("over HTTP with a helper from the user's global config, and nothing is pushed", async () => {
    const before = mainAt();
    expect(await dryRun()).toEqual(MAIN_MOVES);
    expect(remote.requests.some((line) => line.includes("git-upload-pack"))).toBe(true);
    expect(remote.requests.join("\n")).not.toContain("git-receive-pack");
    expect(mainAt()).toBe(before);
  }, 60_000);

  it("without the user's helper the same push says git could not sign in", async () => {
    writeFileSync(globalConfig, "");
    expect(await dryRun()).toMatchObject({ ok: false, reason: expect.stringMatching(/^git push --dry-run failed: .*(?:Authentication|could not read Username|terminal prompts disabled)/s) });
  }, 60_000);

  it("a helper the user lends only inside this folder (includeIf) still signs in", async () => {
    writeFileSync(join(root, "here.gitconfig"), readFileSync(globalConfig));
    writeFileSync(globalConfig, "");
    const top = slashes(git(work, "rev-parse", "--absolute-git-dir"));
    user(`includeIf.gitdir/i:${top}.path`, slashes(join(root, "here.gitconfig")));
    expect(await dryRun()).toEqual(MAIN_MOVES);
  }, 60_000);

  it("through a rewrite rule of the user's own, a prefix or the whole address", async () => {
    for (const from of ["http://git.example.invalid/", "http://git.example.invalid/remote.git"]) {
      writeFileSync(globalConfig, "");
      user("credential.helper", "!f() { echo username=me; echo password=from-the-users-helper; }; f");
      user(`url.${remote.origin}/${from.endsWith(".git") ? "remote.git" : ""}.insteadOf`, from);
      git(work, "remote", "set-url", "origin", "http://git.example.invalid/remote.git");
      expect(await dryRun(), from).toEqual(MAIN_MOVES);
    }
  }, 60_000);

  it("over SSH with the user's own ssh command and agent", async () => {
    // Stands in for ssh: notes the agent socket it was given, then serves the repository.
    const ssh = program("users-ssh", `echo "agent=$SSH_AUTH_SOCK" >> '${slashes(join(root, "ran"))}'\nexec git -C '${slashes(root)}' upload-pack remote.git`);
    user("core.sshCommand", ssh);
    user("ssh.variant", "simple");
    vi.stubEnv("SSH_AUTH_SOCK", "/the/users/agent");
    git(work, "remote", "set-url", "origin", "ssh://git.example.invalid/remote.git");
    expect(await dryRun()).toEqual(MAIN_MOVES);
    // Once: the git in the repository connects nowhere.
    expect(ran().split("\n")).toEqual(["users-ssh", "agent=/the/users/agent"]);
  }, 60_000);

  it("a push that names no remote signs in only to the one git picks", async () => {
    const other = await serveRepositories(root, LOGIN);
    try {
      git(work, "remote", "add", "backup", `${other.origin}/remote.git`);
      git(work, "config", "push.default", "current");
      expect(await dryRun([])).toEqual(MAIN_MOVES);
      expect(other.requests).toEqual([]);
    } finally { await other.close(); }
  }, 60_000);

  it("a new branch, a delete, a forced move, tags and an empty remote", async () => {
    const only = async (...args: string[]) => {
      const answer = await dryRun(args);
      if (!answer.ok) throw new Error(answer.reason);
      return answer.refs.map((ref) => `${ref.status} ${ref.remoteRef}`);
    };
    git(work, "tag", "v1");
    expect(await only("origin", "HEAD:refs/heads/topic")).toEqual(["new refs/heads/topic"]);
    expect(await only("origin", ":main")).toEqual(["deleted refs/heads/main"]);
    expect(await only("origin", "--tags")).toEqual(["new refs/tags/v1"]);
    git(work, "commit", "-q", "--amend", "-m", "other");
    git(work, "update-ref", "refs/remotes/origin/main", git(join(root, "remote.git"), "rev-parse", "main"));
    expect(await only("--force", "origin", "HEAD~1:main")).toEqual(["up-to-date refs/heads/main"]);
    git(root, "init", "-q", "--bare", "-b", "main", "empty.git");
    expect(await only(`${remote.origin}/empty.git`, "main")).toEqual(["new refs/heads/main"]);
  }, 60_000);

  it("a repository that uses sha256", async () => {
    git(root, "init", "-q", "--bare", "-b", "main", "--object-format=sha256", "remote256.git");
    work = join(root, "work256");
    git(root, "init", "-q", "-b", "main", "--object-format=sha256", work);
    commit("one");
    git(work, "remote", "add", "origin", `${remote.origin}/remote256.git`);
    expect(await dryRun()).toMatchObject({ ok: true, refs: [{ remoteRef: "refs/heads/main", status: "new" }] });
    git(work, "push", "-q", join(root, "remote256.git"), "main");
    commit("two");
    expect(await dryRun()).toEqual(MAIN_MOVES);
  }, 60_000);

  it("leaves nothing in the app's folder", async () => {
    vi.stubEnv("LAX_DATA_DIR", join(root, "data"));
    await dryRun();
    expect(readdirSync(join(root, "data", "git-sign-in"))).toEqual([]);
  }, 60_000);
});

const CHANGED = { ok: false, unsafe: true, reason: "where the push goes changed while it was being checked; not run before approval" };

describe("a repository that changes where the push goes while it is checked", () => {
  /** A dry run during whose signed-in call `change` is made to the repository. */
  async function during(change: () => void, args = ["origin", "main"]): Promise<PushDryRunResult> {
    let made = false;
    const watched = await serveRepositories(root, undefined, { asked: () => { if (!made) { made = true; change(); } } });
    try {
      git(work, "remote", "set-url", "origin", `${watched.origin}/remote.git`);
      return await pushDryRun(work, args, {});
    } finally { await watched.close(); }
  }

  it("an address added, as a url or a pushurl, is refused", async () => {
    expect(await during(() => git(work, "config", "--add", "remote.origin.url", "http://127.0.0.1:9/added.git"))).toEqual(CHANGED);
    git(work, "config", "--unset", "remote.origin.url", "added");
    expect(await during(() => git(work, "config", "--add", "remote.origin.pushurl", "http://127.0.0.1:9/added.git"))).toEqual(CHANGED);
  }, 60_000);

  it("an address replaced, by another remote or a folder, is refused for that, and the folder is left alone", async () => {
    expect(await during(() => git(work, "config", "remote.origin.url", "http://127.0.0.1:9/other.git"))).toEqual(CHANGED);
    const folder = join(root, "folder");
    mkdirSync(folder);
    const startedAt = Date.now();
    expect(await during(() => git(work, "config", "remote.origin.url", slashes(folder)))).toEqual(CHANGED);
    expect(readdirSync(folder)).toEqual([]);
    expect(Date.now() - startedAt).toBeLessThan(12_000);
  }, 60_000);

  it("another branch checked out, when the push names no remote, is refused; an unrelated setting is not", async () => {
    git(work, "config", "push.default", "current");
    git(work, "remote", "add", "backup", "http://127.0.0.1:9/backup.git");
    git(work, "config", "branch.main.remote", "origin");
    git(work, "branch", "other");
    git(work, "config", "branch.other.remote", "backup");
    expect(await during(() => git(work, "symbolic-ref", "HEAD", "refs/heads/other"), [])).toEqual(CHANGED);
    git(work, "symbolic-ref", "HEAD", "refs/heads/main");
    expect(await during(() => git(work, "config", "branch.main.description", "x"), [])).toEqual(MAIN_MOVES);
  }, 60_000);
});

describe("what the user's own config asks of a push", () => {
  it("push.gpgSign does not fail the review, and nothing is signed", async () => {
    user("push.gpgSign", "true");
    user("gpg.program", program("signing"));
    expect(await dryRun()).toEqual(MAIN_MOVES);
    expect(await dryRun(["--signed", "origin", "main"])).toEqual(MAIN_MOVES);
    expect(ran()).toBe("");
  }, 60_000);

  it("the proxy they set for that remote is the one the refs are asked through", async () => {
    // The address resolves nowhere: only the proxy, which serves it, can answer.
    const proxied: string[] = [];
    const proxy = createServer((req, res) => { proxied.push(req.url ?? ""); res.writeHead(404).end(); });
    await new Promise<void>((ready) => proxy.listen(0, "127.0.0.1", ready));
    git(work, "remote", "set-url", "origin", "http://git.example.invalid/remote.git");
    user("remote.origin.proxy", `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`);
    expect(await dryRun()).toMatchObject({ ok: false });
    await new Promise((done) => proxy.close(done));
    expect(proxied[0]).toMatch(/^http:\/\/git\.example\.invalid\/remote\.git\/info\/refs/);
  }, 60_000);
});

describe("refs the listing cannot answer for", () => {
  it("lists every ref of a large push", async () => {
    const sha = git(work, "rev-parse", "HEAD");
    execFileSync("git", ["update-ref", "--stdin"], { cwd: work, input: Array.from({ length: 5_000 }, (_, i) => `create refs/tags/a-tag-with-a-name-of-some-length-${i} ${sha}\n`).join("") });
    const answer = await dryRun(["origin", "--tags"]);
    expect(answer.ok && answer.refs.length).toBe(5_000);
  }, 120_000);

  it("a mirror push does not say a ref is deleted, and says what it cannot know", async () => {
    git(join(root, "remote.git"), "branch", "only-there", "main");
    git(join(root, "remote.git"), "update-ref", "refs/hidden/one", "main");
    const hiding = await serveRepositories(root, undefined, { config: ["receive.hideRefs=refs/hidden", "uploadpack.hideRefs=refs/heads/only-there"] });
    try {
      git(work, "remote", "set-url", "origin", `${hiding.origin}/remote.git`);
      const byOption = await dryRun(["--mirror", "origin"]);
      git(work, "config", "remote.origin.mirror", "true");
      for (const answer of [byOption, await dryRun(["origin"])]) {
        expect(answer).toMatchObject({ ok: true, notSeen: expect.stringMatching(/does not show/) });
        expect(answer.ok && answer.refs.map((r) => `${r.status} ${r.remoteRef}`).sort()).toEqual(["fast-forward refs/heads/main", "unknown refs/hidden/one"]);
      }
    } finally { await hiding.close(); }
  }, 60_000);
});

describe("the folder the app signs in from", () => {
  const settingsOnDisk = (folder: string): string => readdirSync(folder, { withFileTypes: true }).map((e) => (e.isDirectory() ? settingsOnDisk(join(folder, e.name)) : readFileSync(join(folder, e.name), "utf8"))).join("\n");

  it("never holds a login: the user's header goes to the one process by its environment", async () => {
    vi.stubEnv("LAX_DATA_DIR", join(root, "data"));
    user("http.extraHeader", "X-Login: the-sign-in");
    user("remote.spare.url", "https://me:the-sign-in@example.invalid/x.git");
    let onDisk = "";
    const watched = await serveRepositories(root, LOGIN, { asked: () => { onDisk += settingsOnDisk(join(root, "data", "git-sign-in")); } });
    git(work, "remote", "set-url", "origin", `${watched.origin}/remote.git`);
    onDisk += standInConfig([{ key: "http.extraheader", value: "the-sign-in" }, { key: "remote.spare.url", value: "https://me:the-sign-in@example.invalid/x.git" }, { key: "remote.spare.proxy", value: "me:the-sign-in@127.0.0.1:9" }]);
    expect(await dryRun()).toEqual(MAIN_MOVES);
    await watched.close();
    expect(onDisk).toContain("spare");
    expect(onDisk).not.toContain("the-sign-in");
  }, 60_000);

  it("takes away what a run that was ended left, and nothing of one still going", async () => {
    vi.stubEnv("LAX_DATA_DIR", join(root, "data"));
    const parent = join(root, "data", "git-sign-in"), old = new Date(Date.now() - 10 * 60_000), ancient = new Date(Date.now() - 2 * 3_600_000);
    const gone = spawnSync(process.execPath, ["-e", ""]).pid;
    for (const [name, when] of [[`run-${gone}-old`, old], [`run-${gone}-now`, new Date()], [`run-${process.pid}-old`, old], [`run-${process.pid}-ancient`, ancient], ["run-unnamed", ancient]] as const) {
      mkdirSync(join(parent, name), { recursive: true });
      writeFileSync(join(parent, name, "settings"), "x");
      utimesSync(join(parent, name), when, when);
    }
    await sweepGitFolders();
    expect(readdirSync(parent).sort()).toEqual([`run-${gone}-now`, `run-${process.pid}-old`].sort());
    utimesSync(join(parent, `run-${gone}-now`), old, old);
    await dryRun();
    expect(readdirSync(parent)).toEqual([`run-${process.pid}-old`]);
  }, 60_000);

  it("a link in its place is refused, not followed", async () => {
    vi.stubEnv("LAX_DATA_DIR", join(root, "data"));
    mkdirSync(join(root, "data"));
    mkdirSync(join(root, "elsewhere", "run-1-old"), { recursive: true });
    utimesSync(join(root, "elsewhere", "run-1-old"), new Date(0), new Date(0));
    symlinkSync(join(root, "elsewhere"), join(root, "data", "git-sign-in"), "junction");
    expect(await dryRun()).toMatchObject({ ok: false, unsafe: true, reason: expect.stringMatching(/git-sign-in is a link to another place/) });
    expect(readdirSync(join(root, "elsewhere"))).toEqual(["run-1-old"]);
    expect(remote.requests).toEqual([]);
  }, 60_000);
});

describe("the git that reads the agent's repository holds no sign-in", () => {
  it("gets only what git needs to run here: no proxy, token or stray git variable", () => {
    vi.stubEnv("GIT_CEILING_DIRECTORIES", "/c");
    for (const name of ["HTTPS_PROXY", "http_proxy", "ALL_PROXY", "GIT_PAT", "GIT_INDEX_FILE", "GIT_TRACE", "MY_PAT", "NODE_OPTIONS", "GIT_SSL_CERT", "GIT_HTTP_USER_AGENT"]) vi.stubEnv(name, "http://me:the-sign-in@h/");
    vi.stubEnv("GIT_CONFIG_COUNT", "4");
    const handed = [["http.https://h/it's/.extraHeader", "the-sign-in"], ["url.https://me:the-sign-in@h/.insteadOf", "https://h/"], ["url.https://h/.pushInsteadOf", "https://me:the-sign-in@h/"], ["github.token", "the-sign-in"]];
    handed.forEach(([key, value], i) => { vi.stubEnv(`GIT_CONFIG_KEY_${i}`, key); vi.stubEnv(`GIT_CONFIG_VALUE_${i}`, value); });
    vi.stubEnv("GIT_CONFIG_PARAMETERS", "'http.https://h/it'\\''s/.extraHeader'='the-sign-in' 'credential.helper=the-sign-in' 'push.default'='current'");
    const env = signedOutGitEnv();
    expect(JSON.stringify(env)).not.toContain("the-sign-in");
    expect(Object.keys(env).filter((name) => name.startsWith("GIT_") && !/^GIT_CONFIG_(?:KEY|VALUE)_/.test(name)).sort()).toEqual(["GIT_ALLOW_PROTOCOL", "GIT_CEILING_DIRECTORIES", "GIT_CONFIG_COUNT", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_NO_LAZY_FETCH"]);
    // Still seen, so a review can say the setting is there.
    const given = Array.from({ length: Number(env.GIT_CONFIG_COUNT) }, (_, i) => [env[`GIT_CONFIG_KEY_${i}`], env[`GIT_CONFIG_VALUE_${i}`]]);
    expect(given).toEqual([["http.https://h/it's/.extraHeader", ""], ["url.https://h/.insteadOf", "https://h/"], ["url.https://h/.pushInsteadOf", "https://"], ["http.https://h/it's/.extraHeader", ""], ["credential.helper", ""], ["push.default", "current"]]);
  });

  it("the signed-in git gets the user's ways to sign in, and no stray git variable", () => {
    for (const name of ["GIT_INDEX_FILE", "GIT_WORK_TREE", "GIT_PAT", "GIT_TRACE"]) vi.stubEnv(name, "x");
    vi.stubEnv("SSH_AUTH_SOCK", "/agent");
    vi.stubEnv("GIT_SSH_COMMAND", "ssh -i k");
    vi.stubEnv("GIT_SSL_CAINFO", "/ca.pem");
    const env = gitChildEnv(process.env, "signed-in");
    expect(env).toMatchObject({ SSH_AUTH_SOCK: "/agent", GIT_SSH_COMMAND: "ssh -i k", GIT_SSL_CAINFO: "/ca.pem" });
    for (const name of ["GIT_INDEX_FILE", "GIT_WORK_TREE", "GIT_PAT", "GIT_TRACE"]) expect(env).not.toHaveProperty(name);
  });

  it("is given no askpass program, agent socket, ssh command or login setting, and no transport", () => {
    for (const name of ["SSH_AUTH_SOCK", "SSH_ASKPASS", "GIT_ASKPASS", "GIT_SSH_COMMAND"]) vi.stubEnv(name, "the-sign-in");
    vi.stubEnv("GIT_CONFIG_COUNT", "2");
    vi.stubEnv("GIT_CONFIG_KEY_0", "http.extraHeader");
    vi.stubEnv("GIT_CONFIG_VALUE_0", "Authorization: the-sign-in");
    vi.stubEnv("GIT_CONFIG_KEY_1", "url.https://mirror.example/.insteadOf");
    vi.stubEnv("GIT_CONFIG_VALUE_1", "https://example.invalid/");
    const env = signedOutGitEnv();
    expect(JSON.stringify(env)).not.toContain("the-sign-in");
    expect(env).toMatchObject({ GIT_ALLOW_PROTOCOL: "none", GIT_NO_LAZY_FETCH: "1", GIT_CONFIG_KEY_0: "http.extraHeader", GIT_CONFIG_VALUE_1: "https://example.invalid/" });
  });
});

describe("a change git cannot read is not shown as no change", () => {
  it("says so when an object of the pushed commit is missing", async () => {
    const base = git(work, "rev-parse", "HEAD~1"), tree = git(work, "rev-parse", "HEAD^{tree}");
    renameSync(join(work, ".git", "objects", tree.slice(0, 2), tree.slice(2)), join(root, "kept"));
    await expect(diffBetween(work, base, "HEAD")).rejects.toThrow(ChangeUnreadableError);
  });
});
