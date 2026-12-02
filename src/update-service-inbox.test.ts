// An available update reaches the user's inbox once per version, however
// often the check runs, and the notice is resolved once the install is current.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const git = { remoteCommit: "def5678", version: "9.9.9", behind: "3", failFetch: false };

function answer(cmd: string): string {
  if (/rev-parse --short HEAD/.test(cmd)) return "abc1234\n";
  if (/fetch origin main/.test(cmd)) { if (git.failFetch) throw new Error("fatal: unable to access"); return ""; }
  if (/rev-parse --short origin\/main/.test(cmd)) return `${git.remoteCommit}\n`;
  if (/show origin\/main:package\.json/.test(cmd)) return JSON.stringify({ version: git.version });
  if (/log -1/.test(cmd)) return "subject line\n";
  // `behind` commits on origin/main, none of this checkout's own unmatched.
  if (/rev-list .*--right-only/.test(cmd)) return Array.from({ length: Number(git.behind) }, (_, i) => `${i}`.repeat(40)).join("\n");
  if (/rev-list/.test(cmd)) return "";
  return "";
}

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    // execGit (git-safety.ts) runs git through execFile, off the event loop.
    execFile: (file: string, args: string[], _opts: unknown, cb: (err: Error | null, stdout: string, stderr: string) => void) => {
      const cmd = [file, ...args].join(" ");
      setImmediate(() => { try { cb(null, answer(cmd), ""); } catch (e) { cb(e as Error, "", ""); } });
      return {};
    },
  };
});
vi.mock("./local-only-policy.js", () => ({ isLocalOnlyMode: () => false, LOCAL_ONLY_BLOCK_MESSAGE: "blocked" }));

const { checkForUpdate, bustUpdateCache } = await import("./update-service.js");
const { inboxStore } = await import("./inbox/index.js");

let dir: string;
const prev = process.env.LAX_DATA_DIR;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lax-update-inbox-"));
  process.env.LAX_DATA_DIR = dir;
  Object.assign(git, { remoteCommit: "def5678", version: "9.9.9", behind: "3", failFetch: false });
  bustUpdateCache();
});
afterEach(() => { if (prev === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prev; rmSync(dir, { recursive: true, force: true }); });

const updates = () => inboxStore().list().filter((i) => i.kind === "update");

describe("update availability in the inbox", () => {
  it("one item per version: repeated checks of the same version do not duplicate", async () => {
    await checkForUpdate(true);
    await checkForUpdate(true);
    expect(updates()).toHaveLength(1);
    expect(updates()[0]).toMatchObject({ title: "Update available: 9.9.9", needsYou: false });
    expect(updates()[0].body).toContain("def5678");

    git.version = "10.0.0";
    git.remoteCommit = "fff0000";
    await checkForUpdate(true);
    expect(updates().map((i) => i.title).sort()).toEqual(["Update available: 10.0.0", "Update available: 9.9.9"]);
  });

  it("a failed check posts and resolves nothing; a current install resolves the open notice", async () => {
    await checkForUpdate(true);
    git.failFetch = true;
    await checkForUpdate(true);
    expect(updates()[0].resolvedAt).toBeUndefined();

    git.failFetch = false;
    git.behind = "0";
    await checkForUpdate(true);
    expect(updates()).toHaveLength(1);
    expect(updates()[0].resolvedAt).toBeDefined();
  });
});

describe("the ready flag", () => {
  const gate = { ok: true, skipped: false, durationMs: 0, detail: "" };
  const prepared = (upstream: string) => ({
    route: "git" as const, base: "a".repeat(40), target: upstream, upstream, preparedAt: 0,
    gates: { deps: gate, build: gate, bind: gate, smoke: gate },
    worktree: "update-x", worktreePath: "/tmp/update-x", branch: "update/x", depsChanged: false, desktopBuilt: false,
  });

  it("is set only when the prepared update is the newest on offer, not one a later push superseded", async () => {
    const { stageReady, takeReady } = await import("./update-staging.js");
    await stageReady(prepared(`def5678${"0".repeat(33)}`), async () => {});
    expect((await checkForUpdate(true)).ready).toBe(true);

    git.remoteCommit = "fff0000";
    expect((await checkForUpdate(true)).ready).toBeUndefined();
    takeReady();
  });
});
