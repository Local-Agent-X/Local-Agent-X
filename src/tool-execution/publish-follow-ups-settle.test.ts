/**
 * A follow-up closes when its fix is out everywhere the problem went, and on nothing
 * less. Real git, with a bare repository as the remote; only the reviewer is a stand-in,
 * and the call's result is given.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PublishReview } from "../canonical-loop/public/publish-review.js";
import { inboxStore } from "../inbox/index.js";
import { publishFollowUpsOf } from "../inbox/publish-follow-ups.js";
import { publishOperations } from "../publish-operation.js";
import { computeChangeSet } from "../publish-review/change-set.js";
import type { ToolCallContext } from "./context.js";
import { noteFixesFound, settlePublishFollowUps } from "./publish-follow-ups-settle.js";

const prev = process.env.LAX_DATA_DIR;
let dir: string;
let repo: string;
const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: repo, stdio: "pipe" }).toString().trim();
const write = (path: string, text: string) => { mkdirSync(join(repo, path, ".."), { recursive: true }); writeFileSync(join(repo, path), text); };
const commit = (path: string, text: string) => { write(path, text); git("add", "-A"); git("commit", "-q", "-m", `change ${path}`); };

const FILE = "apps/web/approve.ts";
const FOUND: PublishReview["findings"] = [{ severity: "amber", location: `${FILE}:1`, problem: "a phone can approve itself", why: "w", fix: "refuse a phone" }];
const PUSH = "git push origin main";
const DEPLOY = "cd apps/web && npm run deploy";

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "lax-settle-")));
  process.env.LAX_DATA_DIR = join(dir, "data");
  repo = join(dir, "shop");
  mkdirSync(repo);
  mkdirSync(process.env.LAX_DATA_DIR);
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", join(dir, "remote.git")]);
  git("init", "-q", "-b", "main");
  git("remote", "add", "origin", join(dir, "remote.git"));
  commit("README.md", "shop\n");
  git("push", "-q", "-u", "origin", "main");
});
afterEach(() => {
  if (prev === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prev;
  rmSync(dir, { recursive: true, force: true });
});

interface Published { findings?: PublishReview["findings"]; says?: "FIXED" | "OPEN"; evidence?: string; runs?: () => void; exit?: number; blocked?: boolean }

/** One publishing call, from its change set to its settled result; `runs` is what the command does. */
async function publish(command: string, { findings = [], says, evidence = `${FILE}:1`, runs, exit = 0, blocked }: Published = {}): Promise<string> {
  const set = await computeChangeSet(publishOperations("bash", { command, _cwd: repo }));
  // A push to a folder is refused by the dry run (push-transport-guard.ts), so its part is given.
  const parts = set.parts.length > 0 ? set.parts : [{
    kind: "git-push" as const, label: PUSH, repoRoot: git("rev-parse", "--show-toplevel"), remote: "origin",
    refs: [{ remoteRef: "refs/heads/main", localRef: "refs/heads/main", status: "fast-forward" as const }],
    baseLabel: "", commits: [], commitsTruncated: false, files: [], fileDiffs: [], diffTruncated: false, includesWorkingTree: false, identity: "",
  }];
  const root = parts[0].repoRoot;
  const review: PublishReview = {
    status: findings.length ? "AMBER" : "GREEN", findings, repoRoot: root, fingerprint: `${git("rev-parse", "HEAD")}${command}`, summary: command, unknown: [],
    ...(says ? { followUps: publishFollowUpsOf(root).map(({ id }) => ({ id, fixed: says === "FIXED", evidence })) } : {}),
  };
  await noteFixesFound(review);
  if (blocked) return "";
  runs?.();
  const ctx = { tc: { id: "tc", name: "bash", arguments: "{}" }, publishReview: review, publishParts: parts, result: { content: "ran", metadata: { exit_code: exit } } } as unknown as ToolCallContext;
  await settlePublishFollowUps(ctx);
  return String(ctx.result!.content);
}
const pushes = () => { git("push", "-q", "origin", "main"); };
const item = () => inboxStore().list()[0];
const shipProblem = async () => { commit(FILE, "broken\n"); await publish(PUSH, { findings: FOUND, runs: pushes }); };

describe("a problem that was pushed", () => {
  beforeEach(shipProblem);

  it("closes when the push that holds the fix has landed", async () => {
    expect(item()).toMatchObject({ needsYou: true, title: "1 follow-up from publishing shop" });
    commit(FILE, "fixed\n");
    expect(await publish(PUSH, { says: "FIXED", runs: pushes })).toContain("1 follow-up in the user's inbox from earlier publishes closed");
    expect(item().resolvedAt).toBeDefined();
    expect(item().body).toContain("Fixed, and the fix is published.");
    expect(inboxStore().counts().needsYou).toBe(0);
  });

  it("stays open while the fix is only on this machine, and says so once it is committed", async () => {
    commit(FILE, "fixed\n");
    await publish(PUSH, { says: "FIXED", blocked: true });
    expect(item().resolvedAt).toBeUndefined();
    expect(item().title).toBe("Fixed, not published yet: 1 follow-up from publishing shop");
  });

  it("stays open when the call ended in 0 but the remote did not take the push", async () => {
    commit(FILE, "fixed\n");
    await publish(`${PUSH} 2>&1 | tail -3`, { says: "FIXED" });
    expect(item().resolvedAt).toBeUndefined();
  });

  it("stays open when the fix the reviewer read was not committed", async () => {
    commit("other.ts", "x\n");
    write(FILE, "fixed\n");
    expect(await publish(PUSH, { says: "FIXED", runs: pushes })).toContain("uncommitted changes");
    expect(item().resolvedAt).toBeUndefined();
    expect(item().title).toBe("1 follow-up from publishing shop");
  });

  it("stays open when the code named as the fix is a file git does not have", async () => {
    commit("other.ts", "x\n");
    write("guard.ts", "fix\n");
    await publish(PUSH, { says: "FIXED", evidence: "guard.ts:1", runs: pushes });
    expect(item().resolvedAt).toBeUndefined();
  });

  it("stays open on a clean review that did not answer, and on one that says it is still there", async () => {
    commit("other.ts", "x\n");
    await publish(PUSH, { runs: pushes });
    commit("other.ts", "y\n");
    await publish(PUSH, { says: "OPEN", runs: pushes });
    expect(item().resolvedAt).toBeUndefined();
  });

  it("takes the fixed mark back when newer code has the problem again", async () => {
    commit(FILE, "fixed\n");
    await publish(PUSH, { says: "FIXED", blocked: true });
    commit(FILE, "broken again\n");
    await publish(PUSH, { says: "OPEN", runs: pushes });
    expect(item()).toMatchObject({ title: "1 follow-up from publishing shop" });
    expect(item().resolvedAt).toBeUndefined();
  });

  it("keeps the item read and is not news when only part of it changes", async () => {
    inboxStore().markRead(item().id);
    commit(FILE, "fixed\n");
    await publish(PUSH, { says: "FIXED", blocked: true });
    expect(item().readAt).toBeDefined();
    expect(item().updatedAt).toBeUndefined();
  });
});

describe("a problem that was pushed and then deployed", () => {
  beforeEach(async () => { await shipProblem(); await publish(DEPLOY); });
  const fixAndPush = async () => { commit(FILE, "fixed\n"); await publish(PUSH, { says: "FIXED", runs: pushes }); };

  it("waits for the site after the push, and closes on the deploy, which needs no review", async () => {
    await fixAndPush();
    expect(item().resolvedAt).toBeUndefined();
    expect(item().title).toMatch(/^Fixed, not published yet/);
    expect(item().body).toContain("not yet shown to be out at npm run deploy in apps/web");
    await publish(DEPLOY);
    expect(item().resolvedAt).toBeDefined();
  });

  it("stays open when the command hides whether the deploy worked, and the agent reads why", async () => {
    await fixAndPush();
    expect(await publish(`${DEPLOY} 2>&1 | tail -5; echo done`)).toContain("exit code does not show whether npm run deploy in apps/web itself worked");
    expect(item().resolvedAt).toBeUndefined();
  });

  it("is not closed by a deploy to somewhere else, from another folder, or of older code", async () => {
    await fixAndPush();
    expect(await publish("cd apps/web && npm run deploy -- --env staging")).toBe("ran");
    write("apps/api/x.ts", "x\n");
    await publish("cd apps/api && npm run deploy");
    rmSync(join(repo, "apps/api"), { recursive: true });
    git("checkout", "-q", "HEAD~1");
    await publish(DEPLOY);
    expect(item().resolvedAt).toBeUndefined();
  });
});

it("closes each finding of one item on its own, and the item with the last", async () => {
  commit(FILE, "broken\n");
  await publish(PUSH, { findings: [...FOUND, { ...FOUND[0], severity: "red", problem: "second" }], runs: pushes });
  const [first, second] = publishFollowUpsOf(git("rev-parse", "--show-toplevel"));
  const { updatePublishFollowUps } = await import("../inbox/publish-follow-ups.js");
  const out = first.out.map((p) => p.id);
  expect(updatePublishFollowUps([{ id: first.id, fixOutAt: out }])).toBe(1);
  expect(item()).toMatchObject({ title: "1 follow-up from publishing shop", body: expect.stringContaining("second") });
  expect(item().body).not.toContain("a phone can approve itself");
  expect(updatePublishFollowUps([{ id: second.id, fixOutAt: out }])).toBe(1);
  expect(item().resolvedAt).toBeDefined();
});
