// What it costs to ask, again and again, whether the process that owns a claim
// still runs. Its start time comes from a process spawn on Windows; run
// synchronously that froze the whole server, so an op's wait for an earlier
// worker may do it neither blocking nor at every look.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const OWNER = process.ppid;
const NO_SUCH_PID = 999_999_999;
const lookups = vi.hoisted(() => ({ blocking: 0, background: 0, answer: "start-1" as string | null, land: [] as (() => void)[] }));
vi.mock("node:child_process", async importOriginal => {
  const real = await importOriginal<typeof import("node:child_process")>();
  const asksFor = (args: unknown): boolean => Array.isArray(args) && args.some(arg => new RegExp(`\\b${process.ppid}\\b`).test(String(arg)));
  return {
    ...real,
    execFileSync: (...call: Parameters<typeof real.execFileSync>) => {
      if (!asksFor(call[1])) return real.execFileSync(...call);
      lookups.blocking++;
      return lookups.answer ?? "";
    },
    execFile: ((...call: unknown[]) => {
      if (!asksFor(call[1])) return (real.execFile as (...args: unknown[]) => unknown)(...call);
      lookups.background++;
      const { answer } = lookups;
      const done = call.at(-1) as (error: Error | null, out: string) => void;
      lookups.land.push(() => done(answer === null ? new Error("denied") : null, answer ?? ""));
    }) as unknown as typeof real.execFile,
  };
});

const priorDataDir = process.env.LAX_DATA_DIR;
const dataDir = mkdtempSync(join(tmpdir(), "lax-owner-recheck-"));
process.env.LAX_DATA_DIR = dataDir;
const { processAliveAsRead, readProcessStart } = await import("../src/persistence/process-incarnation.js");
const { ProcessExecutionBackend, PROCESS_EXECUTION_BACKEND_ID, PROCESS_EXECUTION_TARGET_ID } =
  await import("../src/canonical-loop/process-execution-backend.js");
const { checkProcessExecutionRecoveryOwnership, claimProcessExecution, PROCESS_EXECUTION_CLAIM_FRESH_MS, readProcessExecutionClaim } =
  await import("../src/canonical-loop/process-execution-claim.js");

afterAll(() => {
  if (priorDataDir === undefined) delete process.env.LAX_DATA_DIR;
  else process.env.LAX_DATA_DIR = priorDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});
beforeEach(() => {
  vi.restoreAllMocks();
  Object.assign(lookups, { blocking: 0, background: 0, answer: "start-1", land: [] });
});
const land = async (): Promise<void> => {
  for (const answer of lookups.land.splice(0)) answer();
  await new Promise(resolve => setImmediate(resolve));
};

// An incarnation of its own per case: what was read is remembered by it.
let start = 0;
const nextStart = (): string => { lookups.answer = `start-${++start}-of-this-file`; return `${OWNER}:${lookups.answer}`; };

describe("processAliveAsRead", () => {
  it("reads as alive until the background read lands, then judges without spawning again", async () => {
    const owner = nextStart();
    expect(processAliveAsRead(OWNER, owner)).toBe(true);
    expect(processAliveAsRead(OWNER, owner)).toBe(true);
    expect(lookups.background).toBe(1);
    await land();
    for (let look = 0; look < 20; look++) expect(processAliveAsRead(OWNER, owner)).toBe(true);
    expect(lookups).toMatchObject({ background: 1, blocking: 0 });
  });

  it("a later process with the pid is gone for good once read", async () => {
    nextStart();
    const earlier = `${OWNER}:an-earlier-start-${start}`;
    const reading = readProcessStart(OWNER, earlier);
    await land();
    await reading;
    expect(processAliveAsRead(OWNER, earlier)).toBe(false);
    expect(processAliveAsRead(OWNER, earlier, Date.now() + 60_000)).toBe(false);
    expect(lookups.background).toBe(1);
  });

  it("asks again for a match older than the caller's reason to doubt it", async () => {
    const owner = nextStart();
    processAliveAsRead(OWNER, owner);
    await land();
    lookups.answer = "a-later-process";
    expect(processAliveAsRead(OWNER, owner, Date.now() + 1)).toBe(true);
    await land();
    expect(processAliveAsRead(OWNER, owner)).toBe(false);
    expect(lookups.background).toBe(2);
  });

  it("an unreadable start time reads as alive, and is asked for again only after a minute", async () => {
    const owner = nextStart();
    lookups.answer = null;
    processAliveAsRead(OWNER, owner);
    await land();
    expect(processAliveAsRead(OWNER, owner)).toBe(true);
    expect(lookups.background).toBe(1);
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 60_000);
    expect(processAliveAsRead(OWNER, owner)).toBe(true);
    expect(lookups.background).toBe(2);
  });

  it("a pid no process has needs no read", () => {
    expect(processAliveAsRead(NO_SUCH_PID, `${NO_SUCH_PID}:start`)).toBe(false);
    expect(lookups).toMatchObject({ background: 0, blocking: 0 });
  });
});

describe("launching and recovering over an earlier worker's claim", () => {
  const placement = {
    schemaVersion: 1 as const, backendId: PROCESS_EXECUTION_BACKEND_ID, targetId: PROCESS_EXECUTION_TARGET_ID,
    disposition: "ready" as const, wakeToken: null, wakeRequestedAt: null, revision: 1,
  };
  const spawn = vi.fn(() => { throw new Error("spawned a worker"); });
  let clock = Date.now();
  const launch = (opId: string): Promise<void> => new ProcessExecutionBackend({ spawn: spawn as never, now: () => clock })
    .startWithoutAdapter({ op: { id: opId } as never, placement }).done;
  const claimed = (opId: string, incarnation: string): string => {
    const at = new Date(clock).toISOString();
    expect(claimProcessExecution({
      schemaVersion: 1, opId, backendId: PROCESS_EXECUTION_BACKEND_ID, targetId: PROCESS_EXECUTION_TARGET_ID,
      placementRevision: 1, token: "owner", pid: OWNER, processStartedAt: at, incarnation, heartbeatAt: at,
    })).toBe(true);
    return opId;
  };
  beforeEach(() => {
    clock = Date.now();
    vi.spyOn(ProcessExecutionBackend, "isEligible").mockReturnValue(true);
  });

  it("every recheck of a running owner is refused with one read, and one more once it falls silent", async () => {
    const opId = claimed("op-recheck-alive", nextStart());
    const first = expect(launch(opId)).rejects.toThrow("live process owner");
    await land();
    await first;
    for (let look = 0; look < 5; look++) await expect(launch(opId)).rejects.toThrow("live process owner");
    expect(lookups.background).toBe(1);

    clock += PROCESS_EXECUTION_CLAIM_FRESH_MS + 1_000;
    const now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now + PROCESS_EXECUTION_CLAIM_FRESH_MS + 1_000);
    const silent = expect(launch(opId)).rejects.toThrow("live process owner");
    await land();
    await silent;
    for (let look = 0; look < 5; look++) await expect(launch(opId)).rejects.toThrow("live process owner");
    expect(lookups).toMatchObject({ background: 2, blocking: 0 });
  });

  it("takes over at the first launch from an owner whose pid was reused", async () => {
    nextStart();
    const opId = claimed("op-recheck-reused", `${OWNER}:an-earlier-start-${start}`);
    const launched = expect(launch(opId)).rejects.toThrow("spawned a worker");
    await land();
    await launched;
    expect(readProcessExecutionClaim(opId)).toBeNull();
    expect(lookups).toMatchObject({ background: 1, blocking: 0 });
  });

  it("launches when the owner lets go while it is being looked at", async () => {
    const opId = claimed("op-recheck-let-go", nextStart());
    const { removeProcessExecutionClaim } = await import("../src/canonical-loop/process-execution-claim.js");
    const launched = expect(launch(opId)).rejects.toThrow("spawned a worker");
    expect(removeProcessExecutionClaim(readProcessExecutionClaim(opId)!)).toBe(true);
    await land();
    await launched;
  });

  it("the recovery sweep leaves a claim it has not judged yet, and clears it on a later pass", async () => {
    nextStart();
    const opId = claimed("op-recheck-sweep", `${OWNER}:an-earlier-start-${start}`);
    expect(checkProcessExecutionRecoveryOwnership(opId, true)).toBe("live");
    await land();
    expect(checkProcessExecutionRecoveryOwnership(opId, true)).toBe("clear");
    expect(lookups).toMatchObject({ background: 1, blocking: 0 });
  });
});
