import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  registerDevServer,
  ensureDevServerRunning,
  stopDevServer,
  stopIdleDevServers,
  stopAllDevServers,
  makeRoomForDevServer,
  startKeptDevServers,
  MAX_RUNNING_DEV_SERVERS,
  readDevServerRecord,
  devConnectorName,
  formatStartupFailure,
  persistDevServerStartupFailure,
  _resetPortTrustForTest,
  type DevServerDeps,
} from "./dev-server.js";
import { formatBoundThenDied, waitForBackend } from "./dev-server-readiness.js";
import { SESSIONS, startSession, type ProcessSession } from "./process-session.js";
import { parseNetstatListenerPids } from "./port-holders.js";
import { appServeBackendTool } from "./dev-server-tools.js";
import { clearDevServerActivity, devServerActivity } from "./dev-server-access.js";

let tmpLax: string;
let prevDataDir: string | undefined;

// Fake process control so no real dev server is spawned. sessionId → alive.
// verifyStartup is stubbed to record its calls (the real one polls live SESSIONS
// and writes log files — neither wanted in a unit test).
function fakeDeps(): {
  deps: Required<DevServerDeps>;
  sessions: Map<string, boolean>;
  startTimes: Map<string, number>;
  starts: string[];
  verifyCalls: { appId: string; sessionId: string; port: number }[];
  reclaimCalls: number[];
  order: string[];
} {
  const sessions = new Map<string, boolean>();
  const startTimes = new Map<string, number>();   // sessionId → epoch-ms start (backdate to simulate a stuck one)
  const starts: string[] = [];
  const verifyCalls: { appId: string; sessionId: string; port: number }[] = [];
  const reclaimCalls: number[] = [];
  const order: string[] = [];
  let n = 0;
  const deps: Required<DevServerDeps> = {
    start: (command) => { const id = `s${++n}`; sessions.set(id, true); startTimes.set(id, Date.now()); starts.push(command); return { session: { sessionId: id } }; },
    isAlive: (sid) => sessions.get(sid) === true,
    kill: (sid) => { sessions.set(sid, false); order.push(`kill:${sid}`); },
    killForRespawn: (sid) => { sessions.set(sid, false); order.push(`killForRespawn:${sid}`); },
    portBound: () => true,   // default: an alive session is also bound to its port
    verifyStartup: (appId, sessionId, port) => { verifyCalls.push({ appId, sessionId, port }); },
    sessionStartedAt: (sid) => startTimes.get(sid) ?? null,
    reclaimPort: (port) => { reclaimCalls.push(port); order.push(`reclaim:${port}`); return []; },
  };
  return { deps, sessions, startTimes, starts, verifyCalls, reclaimCalls, order };
}

beforeEach(() => {
  tmpLax = mkdtempSync(join(tmpdir(), "lax-devsrv-"));
  prevDataDir = process.env.LAX_DATA_DIR;
  process.env.LAX_DATA_DIR = tmpLax;
  clearDevServerActivity();   // the activity map is module-level — isolate tests
  _resetPortTrustForTest();   // so is the trusted-port memo, keyed by (reused) fake session ids
});
afterEach(() => {
  if (prevDataDir === undefined) delete process.env.LAX_DATA_DIR;
  else process.env.LAX_DATA_DIR = prevDataDir;
  rmSync(tmpLax, { recursive: true, force: true });
});

const connectorFile = (name: string) => join(tmpLax, "connectors", `${name}.json`);

describe("registerDevServer — wires connector + record + starts the process", () => {
  it("writes a localhost connector manifest, persists a record, and starts the command", () => {
    const { deps, starts } = fakeDeps();
    const r = registerDevServer({ appId: "notes", command: "node server.js", port: 5180, cwd: "/tmp/notes/server" }, deps);
    expect(r.ok).toBe(true);
    if (!r.ok) return;

    expect(r.connector).toBe("dev-notes");
    expect(starts).toEqual(["node server.js"]);

    const manifest = JSON.parse(readFileSync(connectorFile("dev-notes"), "utf8"));
    expect(manifest.upstream).toBe("http://localhost:5180");
    expect(manifest.auth.type).toBe("none");
    expect(manifest.allow).toContain("GET /*");

    const rec = readDevServerRecord("notes");
    expect(rec?.command).toBe("node server.js");
    expect(rec?.port).toBe(5180);
    expect(rec?.sessionId).toBe(r.sessionId);
  });

  it("defaults cwd to the app ROOT (not /server) so `cd server` in the command works", () => {
    const { deps } = fakeDeps();
    registerDevServer({ appId: "myapp", command: "cd server && npm run dev", port: 5190 }, deps);  // no cwd
    const rec = readDevServerRecord("myapp");
    expect(rec?.cwd.endsWith(join("apps", "myapp"))).toBe(true);
    expect(rec?.cwd.endsWith(join("myapp", "server"))).toBe(false);
  });

  it("rejects a missing/invalid port without writing anything", () => {
    const { deps } = fakeDeps();
    const r = registerDevServer({ appId: "x", command: "node s.js", port: 0, cwd: "/tmp/x" }, deps);
    expect(r.ok).toBe(false);
    expect(existsSync(connectorFile("dev-x"))).toBe(false);
    expect(readDevServerRecord("x")).toBeNull();
  });

  it("restarts (kills the old session) when re-registering a live app", () => {
    const { deps, sessions } = fakeDeps();
    const first = registerDevServer({ appId: "notes", command: "v1", port: 5180, cwd: "/tmp/x" }, deps);
    expect(first.ok && first.restarted).toBe(false);
    const firstId = first.ok ? first.sessionId : "";

    const second = registerDevServer({ appId: "notes", command: "v2", port: 5180, cwd: "/tmp/x" }, deps);
    expect(second.ok && second.restarted).toBe(true);
    expect(sessions.get(firstId)).toBe(false);            // old killed
    expect(readDevServerRecord("notes")?.command).toBe("v2");
  });

  // The old server was killed with a spawned taskkill and was still holding the
  // port when the reclaim looked, so every restart killed it twice and logged
  // LAX's own server as an untracked process (habit-streaks, 2026-11-28).
  it("a restart kills the old session with the kill that waits, before the port is reclaimed", () => {
    const { deps, order } = fakeDeps();
    const first = registerDevServer({ appId: "notes", command: "v1", port: 5180, cwd: "/tmp/x" }, deps);
    const firstId = first.ok ? first.sessionId : "";
    order.length = 0;
    registerDevServer({ appId: "notes", command: "v2", port: 5180, cwd: "/tmp/x" }, deps);
    expect(order).toEqual([`killForRespawn:${firstId}`, "reclaim:5180"]);
  });
});

describe("ensureDevServerRunning — lazy start-on-access", () => {
  it("returns 'none' for an app with no registered backend", () => {
    const { deps } = fakeDeps();
    expect(ensureDevServerRunning("never-registered", deps).status).toBe("none");
  });

  it("is a no-op when the session is already alive", () => {
    const { deps, starts } = fakeDeps();
    registerDevServer({ appId: "notes", command: "node s.js", port: 5180, cwd: "/tmp/x" }, deps);
    const res = ensureDevServerRunning("notes", deps);
    expect(res.status).toBe("running");
    expect(starts).toHaveLength(1);                        // not restarted
  });

  it("restarts a dead backend (the survives-restart path) and updates the record", () => {
    const { deps, sessions } = fakeDeps();
    const reg = registerDevServer({ appId: "notes", command: "node s.js", port: 5180, cwd: "/tmp/x" }, deps);
    const oldId = reg.ok ? reg.sessionId : "";
    sessions.set(oldId, false);                            // simulate server restart wiping the process

    const res = ensureDevServerRunning("notes", deps);
    expect(res.status).toBe("started");
    if (res.status === "started") expect(res.record.sessionId).not.toBe(oldId);
    expect(readDevServerRecord("notes")?.sessionId).not.toBe(oldId);
  });

  it("self-heals a STALE session: alive flag set but the port is DEAD (past bind grace) → restart, not a wedge", () => {
    // The real-world bug: a dev server killed externally leaves its session flag
    // 'alive' in memory, so ensureDevServerRunning returned 'running' and the
    // proxy connected to a dead port forever (ECONNREFUSED). The port probe fixes it.
    const { deps, sessions, startTimes, starts } = fakeDeps();
    const reg = registerDevServer({ appId: "stale", command: "vite", port: 5210, cwd: "/tmp/x" }, deps);
    expect(reg.ok && sessions.get(reg.sessionId)).toBe(true);   // session reads alive
    if (reg.ok) startTimes.set(reg.sessionId, Date.now() - 60_000); // long-alive → genuinely stuck, not booting
    const portDead = { ...deps, portBound: () => false };       // ...but nothing on the port

    const res = ensureDevServerRunning("stale", portDead);
    expect(res.status).toBe("started");   // restarted, NOT a no-op 'running'
    expect(starts).toHaveLength(2);       // original register + the heal restart
  });

  it("does NOT kill a still-BOOTING dev server: alive + unbound but freshly started → wait, no restart", () => {
    // The wedge fix: a dev server spawned moments ago hasn't bound its port yet.
    // The cold-start holding page polls this route every 1.5s; without the bind
    // grace each poll would SIGKILL the booting server and it would NEVER bind
    // (silent infinite restart — the "stuck on Starting…" bug). Within the grace,
    // an alive-but-unbound (young) session is left to finish booting.
    const { deps, sessions, starts } = fakeDeps();
    const reg = registerDevServer({ appId: "booting", command: "vite", port: 5211, cwd: "/tmp/x" }, deps);
    const sid = reg.ok ? reg.sessionId : "";
    expect(sessions.get(sid)).toBe(true);
    const portDead = { ...deps, portBound: () => false };       // still coming up — not listening yet

    const res = ensureDevServerRunning("booting", portDead);
    expect(res.status).toBe("started");
    if (res.status === "started") expect(res.record.sessionId).toBe(sid);  // SAME session — not restarted
    expect(starts).toHaveLength(1);        // only the original register; NO kill+restart
    expect(sessions.get(sid)).toBe(true);  // the booting session was NOT killed
  });

  it("an unanswered port lookup never kills a live session, however old", () => {
    // netstat timed out on a loaded box: nobody knows who holds the port. That
    // used to read as "nothing listening" and restart a healthy dev server.
    const { deps, sessions, startTimes, starts } = fakeDeps();
    const reg = registerDevServer({ appId: "unknown", command: "vite", port: 5212, cwd: "/tmp/x" }, deps);
    const sid = reg.ok ? reg.sessionId : "";
    startTimes.set(sid, Date.now() - 60_000);
    const probeFailed = { ...deps, portBound: () => null };

    const res = ensureDevServerRunning("unknown", probeFailed);
    expect(res.status).toBe("running");
    expect(starts).toHaveLength(1);
    expect(sessions.get(sid)).toBe(true);
  });

  it("a booting server with no port answer yet waits on the holding page, and is not killed", () => {
    // The default lookup answers from the background (port-holders.ts): right
    // after a start there is no answer yet. That is "still booting", not "running"
    // (the proxy would hit a port nothing listens on) and never "dead".
    const { deps, sessions, starts } = fakeDeps();
    const reg = registerDevServer({ appId: "fresh", command: "vite", port: 5214, cwd: "/tmp/x" }, deps);
    const sid = reg.ok ? reg.sessionId : "";
    const noAnswerYet = { ...deps, portBound: () => null };

    expect(ensureDevServerRunning("fresh", noAnswerYet).status).toBe("started");
    expect(starts).toHaveLength(1);
    expect(sessions.get(sid)).toBe(true);
  });

  it("asks the OS once per trust window for a live session, and afresh for a restarted one", () => {
    // Every request to an app passes through here; the lookup reads the whole
    // socket table synchronously, so a recent "bound" is trusted for a while.
    const { deps, sessions } = fakeDeps();
    const portBound = vi.fn(() => true);
    const probed = { ...deps, portBound };
    const reg = registerDevServer({ appId: "busy", command: "vite", port: 5213, cwd: "/tmp/x" }, probed);
    for (let i = 0; i < 5; i++) expect(ensureDevServerRunning("busy", probed).status).toBe("running");
    expect(portBound).toHaveBeenCalledTimes(1);

    // The session dies and is restarted: the new session has no trusted answer.
    sessions.set(reg.ok ? reg.sessionId : "", false);
    expect(ensureDevServerRunning("busy", probed).status).toBe("started");
    expect(ensureDevServerRunning("busy", probed).status).toBe("running");
    expect(portBound).toHaveBeenCalledTimes(2);
  });

  // Regression for the silent-502 bug: the idle-sweep kills a dev server, the
  // phone/desktop reopens the app → ensureDevServerRunning lazily restarts it, but
  // NOTHING verified the restart bound its port, so a child that died left the
  // proxy to spin 12s → ECONNREFUSED with the cause lost to session eviction.
  it("fires verifyStartup on a lazy restart (so a never-bound restart is captured)", () => {
    const { deps, sessions, verifyCalls } = fakeDeps();
    const reg = registerDevServer({ appId: "notes", command: "npm run dev", port: 5180, cwd: "/tmp/x" }, deps);
    const oldId = reg.ok ? reg.sessionId : "";
    sessions.set(oldId, false);                           // server restart wiped the process

    verifyCalls.length = 0;                               // ignore the register-time call
    const res = ensureDevServerRunning("notes", deps);
    expect(res.status).toBe("started");
    expect(verifyCalls).toHaveLength(1);
    expect(verifyCalls[0]).toMatchObject({ appId: "notes", port: 5180 });
    if (res.status === "started") expect(verifyCalls[0].sessionId).toBe(res.record.sessionId);
  });

  it("does NOT fire verifyStartup when the server is already healthy (no restart)", () => {
    const { deps, verifyCalls } = fakeDeps();
    registerDevServer({ appId: "notes", command: "npm run dev", port: 5180, cwd: "/tmp/x" }, deps);
    verifyCalls.length = 0;
    const res = ensureDevServerRunning("notes", deps);   // alive + port bound
    expect(res.status).toBe("running");
    expect(verifyCalls).toHaveLength(0);
  });
});

// The restart-storm regression: after a LAX restart the record's session is
// unknown to the new process, but the ORPHANED dev server still holds the port.
// Every request then spawned a replacement that died instantly on --strictPort
// while the port probe read "listening" — one doomed spawn per request, forever.
// The fix: reclaim (kill) untracked port holders BEFORE every respawn.
describe("port reclaim before spawn", () => {
  it("ensureDevServerRunning reclaims the port before a lazy restart", () => {
    const { deps, sessions, reclaimCalls } = fakeDeps();
    const reg = registerDevServer({ appId: "storm", command: "npx vite --strictPort", port: 5220, cwd: "/tmp/x" }, deps);
    const oldId = reg.ok ? reg.sessionId : "";
    sessions.set(oldId, false);       // LAX restarted: session unknown/dead...
    reclaimCalls.length = 0;          // ...but the orphan still holds 5220

    const res = ensureDevServerRunning("storm", deps);
    expect(res.status).toBe("started");
    expect(reclaimCalls).toEqual([5220]);                       // orphan killed first
    if (res.status === "started") expect(res.record.sessionId).not.toBe(oldId);
  });

  it("ensureDevServerRunning does NOT reclaim on the healthy fast path", () => {
    const { deps, reclaimCalls } = fakeDeps();
    registerDevServer({ appId: "healthy", command: "vite", port: 5221, cwd: "/tmp/x" }, deps);
    reclaimCalls.length = 0;
    expect(ensureDevServerRunning("healthy", deps).status).toBe("running");
    expect(reclaimCalls).toHaveLength(0);   // nothing killed under a live server
  });

  it("registerDevServer reclaims the port before starting (restart race + orphan)", () => {
    const { deps, reclaimCalls } = fakeDeps();
    registerDevServer({ appId: "reg", command: "vite", port: 5222, cwd: "/tmp/x" }, deps);
    expect(reclaimCalls).toEqual([5222]);
  });
});

describe("startup-failure capture (survives session eviction)", () => {
  it("formatStartupFailure surfaces the exit code + captured stderr tail", () => {
    const crashed = formatStartupFailure("notes", "s1", 5180, {
      status: "crashed", code: 127, signal: null, output: "sh: vite: command not found",
    });
    expect(crashed).toMatch(/exited \(code 127\)/);
    expect(crashed).toMatch(/vite: command not found/);

    // A signal death (the "code null" gremlin) names the signal, not "code null".
    const signalled = formatStartupFailure("notes", "s1", 5180, {
      status: "crashed", code: null, signal: "SIGKILL", output: "",
    });
    expect(signalled).toMatch(/killed by SIGKILL/);
    expect(signalled).not.toMatch(/code null/);

    const timedOut = formatStartupFailure("notes", "s1", 5180, { status: "timeout", output: "" });
    expect(timedOut).toMatch(/did NOT bind port 5180/);
    expect(timedOut).toMatch(/no output captured/);
  });

  it("formatBoundThenDied names the foreign port owner (the storm's false 'listening')", () => {
    // Port still bound after our child died = something we don't track owns it.
    const foreign = formatBoundThenDied("notes", "s1", 5220, {
      code: 1, signal: null, output: "Port 5220 is already in use", portStillBound: true,
    });
    expect(foreign).toMatch(/session then exited \(code 1\)/);
    expect(foreign).toMatch(/STILL bound/);
    expect(foreign).toMatch(/does not track/);
    expect(foreign).toMatch(/already in use/);

    const flap = formatBoundThenDied("notes", "s1", 5220, {
      code: null, signal: "SIGKILL", output: "", portStillBound: false,
    });
    expect(flap).toMatch(/killed by SIGKILL/);
    expect(flap).toMatch(/no longer bound/);
  });

  it("persistDevServerStartupFailure appends the diagnostic to a per-app log file", () => {
    persistDevServerStartupFailure("notes", "lazy restart FAILED: process exited (code 1)");
    const logFile = join(tmpLax, "logs", "dev-servers", "notes.log");
    expect(existsSync(logFile)).toBe(true);
    expect(readFileSync(logFile, "utf8")).toMatch(/process exited \(code 1\)/);

    // Appends (doesn't clobber) so repeated restart failures accumulate.
    persistDevServerStartupFailure("notes", "second failure");
    const body = readFileSync(logFile, "utf8");
    expect(body).toMatch(/process exited \(code 1\)/);
    expect(body).toMatch(/second failure/);
  });
});

describe("stopDevServer — plain stop vs forget-on-delete", () => {
  it("forget removes the connector + record and kills the session", () => {
    const { deps, sessions } = fakeDeps();
    const reg = registerDevServer({ appId: "notes", command: "node s.js", port: 5180, cwd: "/tmp/x" }, deps);
    const id = reg.ok ? reg.sessionId : "";

    stopDevServer("notes", deps, { forget: true });
    expect(sessions.get(id)).toBe(false);
    expect(existsSync(connectorFile("dev-notes"))).toBe(false);
    expect(readDevServerRecord("notes")).toBeNull();
  });

  it("plain stop kills the session but keeps the record for a later lazy restart", () => {
    const { deps, sessions } = fakeDeps();
    const reg = registerDevServer({ appId: "notes", command: "node s.js", port: 5180, cwd: "/tmp/x" }, deps);
    const id = reg.ok ? reg.sessionId : "";

    stopDevServer("notes", deps);
    expect(sessions.get(id)).toBe(false);
    expect(readDevServerRecord("notes")?.command).toBe("node s.js");  // record kept
  });
});

describe("idle auto-stop + shutdown cleanup (so a backend doesn't run forever)", () => {
  it("stopIdleDevServers kills a backend past the idle window but KEEPS its record", () => {
    const { deps, sessions } = fakeDeps();
    const reg = registerDevServer({ appId: "stale", command: "x", port: 5191, cwd: "/tmp/x" }, deps);
    const id = reg.ok ? reg.sessionId : "";

    const stopped = stopIdleDevServers(0, Date.now() + 1000, deps);  // window 0 → idle
    expect(stopped).toContain("stale");
    expect(sessions.get(id)).toBe(false);                  // process killed
    expect(readDevServerRecord("stale")).not.toBeNull();   // record kept → reopening restarts it
    expect(devServerActivity().has("stale")).toBe(false);  // dropped from the active set
  });

  it("stopIdleDevServers leaves a freshly-used backend running", () => {
    const { deps, sessions } = fakeDeps();
    const reg = registerDevServer({ appId: "fresh", command: "x", port: 5192, cwd: "/tmp/x" }, deps);
    const id = reg.ok ? reg.sessionId : "";

    const stopped = stopIdleDevServers(60_000, Date.now(), deps);    // used <60s ago
    expect(stopped).not.toContain("fresh");
    expect(sessions.get(id)).toBe(true);                   // still alive
  });

  it("stopAllDevServers kills every running backend (LAX-shutdown path)", () => {
    const { deps, sessions } = fakeDeps();
    const a = registerDevServer({ appId: "a", command: "x", port: 5193, cwd: "/tmp/x" }, deps);
    const b = registerDevServer({ appId: "b", command: "x", port: 5194, cwd: "/tmp/x" }, deps);
    stopAllDevServers(deps);
    expect(sessions.get(a.ok ? a.sessionId : "")).toBe(false);
    expect(sessions.get(b.ok ? b.sessionId : "")).toBe(false);
    expect(devServerActivity().size).toBe(0);
  });
});

describe("at most MAX_RUNNING_DEV_SERVERS run at once", () => {
  afterEach(() => { vi.useRealTimers(); });

  // Registers each app a second apart, so their last use is in that order.
  function registerApart(deps: DevServerDeps, ids: string[]): Record<string, string> {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const sessionOf: Record<string, string> = {};
    ids.forEach((id, i) => {
      vi.setSystemTime(1_000_000 + i * 1000);
      const r = registerDevServer({ appId: id, command: "vite", port: 5300 + i, cwd: "/tmp/x" }, deps);
      sessionOf[id] = r.ok ? r.sessionId : "";
    });
    return sessionOf;
  }

  it("starting a fourth stops the least recently used, and keeps its record", () => {
    const { deps, sessions } = fakeDeps();
    const s = registerApart(deps, ["a", "b", "c", "d"]);
    expect(MAX_RUNNING_DEV_SERVERS).toBe(3);
    expect(sessions.get(s.a)).toBe(false);
    for (const id of ["b", "c", "d"]) expect(sessions.get(s[id])).toBe(true);
    expect(readDevServerRecord("a")).not.toBeNull();
    expect(devServerActivity().has("a")).toBe(false);
  });

  it("an app used since it started is kept over one left alone", () => {
    const { deps, sessions } = fakeDeps();
    const s = registerApart(deps, ["a", "b", "c"]);
    vi.setSystemTime(1_010_000);
    expect(ensureDevServerRunning("a", deps).status).toBe("running");   // the user went back to a
    vi.setSystemTime(1_011_000);
    registerDevServer({ appId: "d", command: "vite", port: 5310, cwd: "/tmp/x" }, deps);
    expect(sessions.get(s.a)).toBe(true);
    expect(sessions.get(s.b)).toBe(false);
  });

  it("reopening a stopped app restarts it and stops the next least recently used", () => {
    const { deps, sessions } = fakeDeps();
    const s = registerApart(deps, ["a", "b", "c", "d"]);
    vi.setSystemTime(1_020_000);
    expect(ensureDevServerRunning("a", deps).status).toBe("started");
    expect(sessions.get(s.b)).toBe(false);
    for (const id of ["c", "d"]) expect(sessions.get(s[id])).toBe(true);
  });

  it("an already-running app's own server never counts against it, and a dead one makes no room", () => {
    const { deps, sessions } = fakeDeps();
    const s = registerApart(deps, ["a", "b", "c"]);
    expect(makeRoomForDevServer("c", deps)).toEqual([]);
    sessions.set(s.a, false);                                             // a crashed on its own
    expect(makeRoomForDevServer("d", deps)).toEqual([]);
    expect(sessions.get(s.b)).toBe(true);
  });
});

describe("keepRunning — a backend used straight at its port is never stopped by LAX", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("the idle sweep leaves a keepRunning backend running however long it went unseen", () => {
    const { deps, sessions } = fakeDeps();
    const kept = registerDevServer({ appId: "sim", command: "node s.js", port: 4870, cwd: "/tmp/x", keepRunning: true }, deps);
    const idle = registerDevServer({ appId: "page", command: "node s.js", port: 4871, cwd: "/tmp/x" }, deps);
    const stopped = stopIdleDevServers(0, Date.now() + 60 * 60_000, deps);
    expect(stopped).toEqual(["page"]);
    expect(sessions.get(kept.ok ? kept.sessionId : "")).toBe(true);
    expect(sessions.get(idle.ok ? idle.sessionId : "")).toBe(false);
  });

  it("re-registering without the flag keeps the earlier choice; an explicit false clears it", () => {
    const { deps } = fakeDeps();
    registerDevServer({ appId: "sim", command: "a", port: 4870, cwd: "/tmp/x", keepRunning: true }, deps);
    const again = registerDevServer({ appId: "sim", command: "b", port: 4870, cwd: "/tmp/x" }, deps);
    expect(again.ok && again.keepRunning).toBe(true);
    expect(readDevServerRecord("sim")?.keepRunning).toBe(true);
    registerDevServer({ appId: "sim", command: "b", port: 4870, cwd: "/tmp/x", keepRunning: false }, deps);
    expect(readDevServerRecord("sim")?.keepRunning).toBeUndefined();
  });

  it("is neither stopped nor counted when another app needs room", () => {
    vi.useFakeTimers();
    const { deps, sessions } = fakeDeps();
    const ids: Record<string, string> = {};
    ["kept", "a", "b", "c"].forEach((id, i) => {
      vi.setSystemTime(1_000_000 + i * 1000);
      const r = registerDevServer({ appId: id, command: "x", port: 5400 + i, cwd: "/tmp/x", keepRunning: id === "kept" }, deps);
      ids[id] = r.ok ? r.sessionId : "";
    });
    for (const id of ["kept", "a", "b", "c"]) expect(sessions.get(ids[id])).toBe(true);
    vi.setSystemTime(1_010_000);
    registerDevServer({ appId: "d", command: "x", port: 5410, cwd: "/tmp/x" }, deps);
    expect(sessions.get(ids.kept)).toBe(true);
    expect(sessions.get(ids.a)).toBe(false);
  });

  it("the sweep starts a keepRunning backend that is down, as after a LAX restart, and no other", () => {
    const { deps, sessions, starts } = fakeDeps();
    const kept = registerDevServer({ appId: "sim", command: "node kept.js", port: 4870, cwd: "/tmp/x", keepRunning: true }, deps);
    const other = registerDevServer({ appId: "page", command: "node page.js", port: 4871, cwd: "/tmp/x" }, deps);
    sessions.set(kept.ok ? kept.sessionId : "", false);
    sessions.set(other.ok ? other.sessionId : "", false);
    clearDevServerActivity();                       // a restarted LAX remembers no activity
    expect(startKeptDevServers(deps)).toEqual(["sim"]);
    expect(starts.at(-1)).toBe("node kept.js");
    expect(startKeptDevServers(deps)).toEqual([]);  // already up: nothing to do
  });
});

describe("registerDevServer kind — backend vs frontend", () => {
  it("backend (default) writes a connector manifest; the record is kind=backend", () => {
    const { deps } = fakeDeps();
    const r = registerDevServer({ appId: "api", command: "node s.js", port: 5200, cwd: "/tmp/x" }, deps);
    expect(r.ok && r.kind).toBe("backend");
    expect(existsSync(connectorFile("dev-api"))).toBe(true);
    expect(readDevServerRecord("api")?.kind).toBe("backend");
  });

  it("frontend writes NO connector manifest (it's reverse-proxied, not an API) and records kind=frontend", () => {
    const { deps } = fakeDeps();
    const r = registerDevServer({ appId: "spa", command: "npm run dev", port: 5201, cwd: "/tmp/x", kind: "frontend" }, deps);
    expect(r.ok && r.kind).toBe("frontend");
    expect(existsSync(connectorFile("dev-spa"))).toBe(false);   // frontend ≠ connector
    expect(readDevServerRecord("spa")?.kind).toBe("frontend");
  });

  it("a record written before the kind field reads back as backend (back-compat)", () => {
    const { deps } = fakeDeps();
    registerDevServer({ appId: "legacy", command: "x", port: 5202, cwd: "/tmp/x" }, deps);
    // readDevServerRecord defaults a missing kind to "backend".
    expect(readDevServerRecord("legacy")?.kind).toBe("backend");
  });
});

describe("appServeBackendTool", () => {
  // About crash reporting, not confinement. Where the Windows cage is
  // installed a guarded start is refused until the cage's startup proof
  // lands, and then runs under the cage's own logon.
  let prevSandbox: string | undefined;
  beforeEach(() => {
    prevSandbox = process.env.LAX_SANDBOX;
    process.env.LAX_SANDBOX = "host";
  });
  afterEach(() => {
    if (prevSandbox === undefined) delete process.env.LAX_SANDBOX;
    else process.env.LAX_SANDBOX = prevSandbox;
  });

  it("validates inputs (numeric port required)", async () => {
    const r = await appServeBackendTool.execute({ app_id: "notes", command: "node s.js", port: "not-a-number" });
    expect(r.isError).toBe(true);
  });

  // Real spawn: an immediately-exiting command must be reported as a FAILURE
  // (not a dead "running" backend) and not left registered for auto-retry.
  // Regression for the notes build where `cd server` (from inside server/)
  // crashed instantly, npm install never ran, and the app shipped backend-less.
  it("reports a crashing command instead of a dead 'running' backend", async () => {
    const r = await appServeBackendTool.execute({ app_id: "crashy", command: "exit 7", port: 39517, cwd: tmpLax });
    expect(r.isError).toBe(true);
    expect(String(r.content)).toMatch(/exited/i);
    expect(existsSync(connectorFile("dev-crashy"))).toBe(false);   // forgot the bad registration
  }, 10_000);

  it("devConnectorName is always dev-<appId>", () => {
    expect(devConnectorName("my-app")).toBe("dev-my-app");
  });
});

function spawnInTmp(command: string): ProcessSession {
  const r = startSession(command, tmpLax);
  if ("error" in r) throw new Error(r.error);
  return r.session;
}

describe("waitForBackend — a crash is reported when it happens, not after the next probe", () => {
  // These are about readiness, not confinement. Where the Windows cage is
  // installed it launches the shell under its own logon, which cannot always
  // enter a fresh temp cwd and then exits with its own error, not the child's.
  let prevSandbox: string | undefined;
  beforeEach(() => {
    prevSandbox = process.env.LAX_SANDBOX;
    process.env.LAX_SANDBOX = "host";
  });
  afterEach(() => {
    if (prevSandbox === undefined) delete process.env.LAX_SANDBOX;
    else process.env.LAX_SANDBOX = prevSandbox;
  });

  // The child exits only once the bind probe has been entered, and the probe
  // never returns: the crash can be seen only if the exit is awaited as an
  // event rather than checked between probes.
  it("reports a child that dies while a bind probe is still in flight", async () => {
    // A script file: the shell policy refuses `;` chaining in a command line.
    writeFileSync(join(tmpLax, "wait-for-go.sh"), "while [ ! -f go ]; do sleep 0.05; done\nexit 7\n");
    const s = spawnInTmp("bash wait-for-go.sh");
    let probeCalls = 0;
    const hungProbe = (): Promise<boolean> => {
      probeCalls++;
      writeFileSync(join(tmpLax, "go"), "");
      return new Promise<boolean>(() => {});
    };
    const outcome = await waitForBackend(s.sessionId, 39518, 30_000, hungProbe);
    expect(outcome).toMatchObject({ status: "crashed", code: 7 });
    expect(probeCalls).toBe(1);
  }, 10_000);

  it("waits for the crashed child's stderr before reporting it", async () => {
    const s = spawnInTmp("echo boom >&2 && exit 7");
    const outcome = await waitForBackend(s.sessionId, 39519, 30_000, async () => false);
    expect(outcome.status).toBe("crashed");
    if (outcome.status === "crashed") expect(outcome.output).toContain("boom");
  }, 10_000);

  // A real child's stderr usually lands before its exit, so ordering is forced
  // here: output that arrives between the exit and the stdio close is reported.
  it("reads the crash output only once the child's stdio has closed", async () => {
    const child = new EventEmitter() as unknown as ChildProcess;
    let markExited!: () => void;
    const s: ProcessSession = {
      sessionId: "px-drain", command: "x", pid: 1, child, startedAt: Date.now(),
      exitedAt: null, exitCode: null, exitSignal: null,
      exited: new Promise<void>((r) => { markExited = r; }),
      stdout: "", stderr: "", truncated: false, totalBytes: 0,
    };
    SESSIONS.set(s.sessionId, s);
    try {
      const pending = waitForBackend(s.sessionId, 39521, 30_000, async () => false);
      s.exitCode = 7;
      s.exitedAt = Date.now();
      markExited();
      await Promise.resolve();
      (s as { stderr: string }).stderr = "late boom";
      child.emit("close");
      expect(await pending).toEqual({ status: "crashed", code: 7, signal: null, output: "late boom" });
    } finally {
      SESSIONS.delete(s.sessionId);
    }
  });

  it("still settles on a bind or the deadline when nothing exits", async () => {
    expect(await waitForBackend("px-unknown", 39520, 5_000, async () => true)).toEqual({ status: "listening" });
    expect(await waitForBackend("px-unknown", 39520, 50, async () => false)).toEqual({ status: "timeout", output: "" });
  });

  it("rejects when the bind probe throws, instead of polling on silently until the deadline", async () => {
    const failing = async (): Promise<boolean> => { throw new Error("probe failed"); };
    await expect(waitForBackend("px-unknown", 39522, 5_000, failing)).rejects.toThrow("probe failed");
  });
});

describe("parseNetstatListenerPids", () => {
  const table = [
    "",
    "Active Connections",
    "",
    "  Proto  Local Address          Foreign Address        State           PID",
    "  TCP    0.0.0.0:5180           0.0.0.0:0              LISTENING       1111",
    "  TCP    127.0.0.1:5180         127.0.0.1:62001        ESTABLISHED     2222",
    "  TCP    0.0.0.0:51800          0.0.0.0:0              LISTENING       3333",
    "  TCP    [::]:5180              [::]:0                 LISTENING       1111",
    "  TCP    [::1]:5180             [::1]:62002            ESTABLISHED     6666",
    "  TCP    [::1]:5181             [::]:0                 LISTENING       4444",
    "  UDP    0.0.0.0:5180           *:*                                    5555",
  ].join("\r\n");

  it("returns IPv4 and IPv6 listeners once each, never a connection on the same port", () => {
    expect(parseNetstatListenerPids(table, 5180)).toEqual([1111]);
    expect(parseNetstatListenerPids(table, 5181)).toEqual([4444]);
  });

  it("matches the whole port, so 5180 and 51800 stay apart", () => {
    expect(parseNetstatListenerPids(table, 51800)).toEqual([3333]);
    expect(parseNetstatListenerPids(table, 518)).toEqual([]);
  });

  it("parses a localized table without reading the state word", () => {
    const german = [
      "Aktive Verbindungen",
      "  Proto  Lokale Adresse         Remoteadresse          Status           PID",
      "  TCP    0.0.0.0:5180           0.0.0.0:0              ABHÖREN          1111",
      "  TCP    127.0.0.1:5180         127.0.0.1:62001        HERGESTELLT      2222",
    ].join("\r\n");
    expect(parseNetstatListenerPids(german, 5180)).toEqual([1111]);
  });
});

describe("a dev server on a Vite with CVE-2026-140097 is never started", () => {
  const vulnerableApp = () => {
    const appDir = join(tmpLax, "app");
    const viteDir = join(appDir, "node_modules", "vite");
    mkdirSync(viteDir, { recursive: true });
    writeFileSync(join(viteDir, "package.json"), JSON.stringify({ name: "vite", version: "8.3.0" }));
    return appDir;
  };

  it("registerDevServer refuses with the upgrade command and starts nothing", () => {
    const { deps, starts } = fakeDeps();
    const r = registerDevServer({ appId: "web", command: "npm run dev", port: 5230, cwd: vulnerableApp(), kind: "frontend" }, deps);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toContain("npm install -D vite@^8.3.7");
    expect(starts).toEqual([]);
  });

  it("the lazy restart on app open refuses too", () => {
    const { deps, sessions, starts } = fakeDeps();
    const appDir = join(tmpLax, "app");
    mkdirSync(appDir, { recursive: true });
    const reg = registerDevServer({ appId: "web", command: "npm run dev", port: 5231, cwd: appDir, kind: "frontend" }, deps);
    expect(reg.ok).toBe(true);
    if (!reg.ok) return;
    sessions.set(reg.sessionId, false);
    vulnerableApp();
    const r = ensureDevServerRunning("web", deps);
    expect(r.status).toBe("error");
    expect(starts).toEqual(["npm run dev"]);
  });
});
