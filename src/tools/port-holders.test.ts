
// The port probe's contract: an OS lookup that fails answers null, never [].
// Every caller that kills or restarts on "nothing listening" reads the
// difference; an empty answer from a timed-out netstat used to read as a free
// port and restart a healthy dev server. The asynchronous forms keep that
// contract and never run the lookup on the caller's thread.
import { afterEach, describe, expect, it, vi } from "vitest";

const os = vi.hoisted(() => ({ table: "" as string, fail: false, proc: null as number[] | null, syncCalls: 0, asyncCalls: 0 }));
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFileSync: () => {
    os.syncCalls++;
    if (os.fail) throw new Error("ETIMEDOUT");
    return os.table;
  },
  // Callback form, as promisify reads it: (error, { stdout }).
  execFile: (_file: string, _args: string[], _opts: unknown, cb: (e: Error | null, r?: { stdout: string }) => void) => {
    os.asyncCalls++;
    const table = os.table;
    const fail = os.fail;
    setTimeout(() => (fail ? cb(new Error("ETIMEDOUT")) : cb(null, { stdout: table })), 5);
  },
}));
// Linux reads /proc first (owned-listeners.ts), which would answer from this
// machine's real socket table; null here is "/proc unavailable", so the cases
// below exercise the command each platform falls back to.
vi.mock("./owned-listeners.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./owned-listeners.js")>()),
  linuxListeningPids: () => os.proc,
}));

import { _resetPortAnswersForTest, isPortBound, pidsOnPort, pidsOnPortAsync, portBoundRefresh, portBoundWithoutWaiting } from "./port-holders.js";

const LISTENING_5180 = process.platform === "win32"
  ? "  TCP    0.0.0.0:5180           0.0.0.0:0              LISTENING       4242\n"
  : "4242\n";

afterEach(() => {
  os.fail = false;
  os.table = "";
  os.syncCalls = 0;
  os.asyncCalls = 0;
  _resetPortAnswersForTest();
  vi.useRealTimers();
});

describe("pidsOnPort / isPortBound", () => {
  it("names the listener when the OS answers", () => {
    os.table = LISTENING_5180;
    expect(pidsOnPort(5180)).toEqual([4242]);
    expect(isPortBound(5180)).toBe(true);
  });

  it("answers [] / false when the OS lists no listener", () => {
    expect(pidsOnPort(5180)).toEqual([]);
    expect(isPortBound(5180)).toBe(false);
  });

  it("answers null when the OS lookup itself fails", () => {
    os.fail = true;
    expect(pidsOnPort(5180)).toBeNull();
    expect(isPortBound(5180)).toBeNull();
  });

  it("an invalid port has no listeners, whatever the OS would say", () => {
    os.fail = true;
    expect(pidsOnPort(0)).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("on Linux, /proc answers before lsof is asked", () => {
    os.fail = true; // lsof would fail: the /proc answer stands
    os.proc = [4242];
    try {
      expect(pidsOnPort(5180)).toEqual([4242]);
    } finally {
      os.proc = null;
    }
  });
});

describe("pidsOnPortAsync", () => {
  it("gives the synchronous lookup's answers without running a synchronous command", async () => {
    os.table = LISTENING_5180;
    expect(await pidsOnPortAsync(5180)).toEqual([4242]);
    os.table = "";
    expect(await pidsOnPortAsync(5180)).toEqual([]);
    os.fail = true;
    expect(await pidsOnPortAsync(5180)).toBeNull();
    expect(await pidsOnPortAsync(0)).toEqual([]);
    expect(os.syncCalls).toBe(0);
  });
});

describe("portBoundWithoutWaiting", () => {
  it("never looks up on the caller's thread: unknown first, then the answer the background lookup kept", async () => {
    os.table = LISTENING_5180;
    expect(portBoundWithoutWaiting(5180)).toBeNull();
    await portBoundRefresh(5180);
    expect(portBoundWithoutWaiting(5180)).toBe(true);
    expect(os.syncCalls).toBe(0);
  });

  it("shares one lookup among callers, and keeps a failed lookup as unknown, not free", async () => {
    os.fail = true;
    for (let i = 0; i < 5; i++) portBoundWithoutWaiting(5180);
    await portBoundRefresh(5180);
    expect(os.asyncCalls).toBe(1);
    expect(portBoundWithoutWaiting(5180)).toBeNull();
  });

  it("serves a recent answer while it refreshes, and none once that answer is stale", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    os.table = LISTENING_5180;
    await portBoundRefresh(5180);
    os.table = "";                                   // the server stops listening
    vi.setSystemTime(Date.now() + 2_000);
    expect(portBoundWithoutWaiting(5180)).toBe(true); // last answer stands meanwhile...
    expect(os.asyncCalls).toBe(2);                   // ...and a fresh lookup has started
    await portBoundRefresh(5180);
    expect(portBoundWithoutWaiting(5180)).toBe(false);
    vi.setSystemTime(Date.now() + 60_000);
    expect(portBoundWithoutWaiting(5180)).toBeNull(); // too old to stand for anything
  });
});
