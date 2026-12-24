// A build worker's dev server and emulator outlived the worker by days,
// sitting in its folder (2026-11-26). What a run starts in the background is
// ended with the run, and nobody else's is touched.
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { endRunPrograms, killSession, killSessionsStartedBy, killSessionsWhere, programsStillRunning, startSession, type ProcessSession } from "./process-session.js";

const node = process.platform === "win32" ? process.execPath.replace(/\\/g, "/") : process.execPath;
const STAY = `"${node}" -e "setInterval(()=>{},1000)"`;
const started: ProcessSession[] = [];
const dirs: string[] = [];

function start(owner: string | undefined): ProcessSession {
  const dir = mkdtempSync(join(tmpdir(), "lax-owned-proc-"));
  dirs.push(dir);
  const res = startSession(STAY, dir, undefined, owner);
  if ("error" in res) throw new Error(res.error);
  started.push(res.session);
  return res.session;
}
const ended = (s: ProcessSession, ms = 15_000) => Promise.race([s.exited.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), ms))]);

afterEach(async () => {
  for (const s of started.splice(0)) { killSession(s); await ended(s, 5_000); }
  for (const d of dirs.splice(0)) { try { rmSync(d, { recursive: true, force: true }); } catch { /* still held for a moment */ } }
});

describe("killSessionsStartedBy", () => {
  it("ends what that run started and still had running, and nothing another run or a chat started", async () => {
    const worker = `agent-worker-${Date.now().toString(36)}`;
    const mine = [start(worker), start(worker)];
    const anothers = start(`${worker}-other`);
    const unowned = start(undefined);

    expect(killSessionsStartedBy(worker)).toBe(2);
    for (const s of mine) expect(await ended(s)).toBe(true);
    expect(anothers.exitedAt).toBeNull();
    expect(unowned.exitedAt).toBeNull();
    // Nothing left of that run's to end.
    expect(killSessionsStartedBy(worker)).toBe(0);
  }, 60_000);
});

// An approved caller's turn: what it started in its thread, from its start
// (mcp-serve/handed-on-work.ts), found by who started it and when.
describe("killSessionsWhere", () => {
  it("ends the running programs picked by who started them and when, and no other", async () => {
    const thread = `peer-abc-${Date.now().toString(36)}`;
    const earlier = start(thread);
    const from = Date.now() + 1;
    while (Date.now() < from) { /* the next program starts after `from` */ }
    const later = start(thread);
    const owners = start("owner-chat");
    expect(killSessionsWhere((s) => s.startedBy === thread && s.startedAt >= from)).toBe(1);
    expect(await ended(later)).toBe(true);
    expect(earlier.exitedAt).toBeNull();
    expect(owners.exitedAt).toBeNull();
  }, 60_000);
});

// A spawned worker's servers outlived it; the build ended its workers' and
// agent_spawn did not (worker parity audit, gap 32).
describe("endRunPrograms", () => {
  it("ends what the finished run started, except a program it was told to keep running", async () => {
    const run = `agent-run-${Date.now().toString(36)}`;
    const server = start(run);
    const kept = start(run);
    kept.keptAs = "kept-test";
    const anothers = start(`${run}-other`);
    expect(endRunPrograms(run)).toBe(1);
    expect(await ended(server)).toBe(true);
    expect(kept.exitedAt).toBeNull();
    expect(anothers.exitedAt).toBeNull();
    kept.keptAs = undefined;
  }, 60_000);
});

// A scheduled run ended while it was still polling a program it had started
// (2026-12-23): what its report's reader is told (cron/mission-report.ts).
describe("programsStillRunning", () => {
  it("names what a run started that is still running, less what it was told to keep and what has ended", async () => {
    const run = `cron-run-${Date.now().toString(36)}`;
    const polling = start(run);
    const kept = start(run);
    kept.keptAs = "kept-test";
    const over = start(run);
    start(`${run}-other`);
    killSession(over);
    expect(await ended(over)).toBe(true);
    expect(programsStillRunning(run)).toEqual([polling.command]);
    expect(programsStillRunning("a-run-that-started-nothing")).toEqual([]);
    kept.keptAs = undefined;
  }, 60_000);
});
