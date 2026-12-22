import { describe, it, expect, afterEach, vi } from "vitest";
import {
  _setOwnedListenerQueriesForTest, linuxListeningPids, liveGroups, ownedLoopbackPorts, ownedLoopbackPortsCurrent, ownedUnixSockets, parseLsof, parseProcNetTcp,
  parseProcNetUnix, parseProcStat, parsePs, parseWinTable, portsOwnedBy, registerOwnedProcess, socketsOwnedBy, subscribeOwnedLoopbackPorts, unregisterOwnedProcess,
} from "./owned-listeners.js";
import { evaluateWebFetch } from "../security/layer/network-policy.js";

describe("portsOwnedBy — a port is the agent's when its listener descends from a process_start session", () => {
  // bash(100) → npm(200) → node(300) listening on 2024; an unrelated app(900) on 5432.
  const procs = [
    { pid: 100, ppid: 1 }, { pid: 200, ppid: 100 }, { pid: 300, ppid: 200 }, { pid: 900, ppid: 1 },
  ];
  const listeners = [{ port: 2024, pid: 300 }, { port: 5432, pid: 900 }, { port: 7007, pid: 1 }];

  it("includes a port held by a descendant of the session, and nothing else", () => {
    expect([...portsOwnedBy(listeners, procs, new Set([100]))]).toEqual(["2024"]);
  });

  it("a session that owns nothing yields nothing", () => {
    expect(portsOwnedBy(listeners, procs, new Set([555])).size).toBe(0);
    expect(portsOwnedBy(listeners, procs, new Set()).size).toBe(0);
  });

  it("survives a parent cycle in a stale process table", () => {
    const cyclic = [{ pid: 300, ppid: 200 }, { pid: 200, ppid: 300 }];
    expect(portsOwnedBy(listeners, cyclic, new Set([100])).size).toBe(0);
  });

  // A server a shell backgrounded, reparented to init once the shell exited:
  // the parent chain lost it, the process group the shell led did not.
  it("includes a port held by a process in a group the agent's shell led, whatever its parent", () => {
    const orphaned = [{ pid: 400, ppid: 1, pgid: 150 }, { pid: 900, ppid: 1, pgid: 900 }];
    const ports = [{ port: 8000, pid: 400 }, { port: 5432, pid: 900 }];
    expect([...portsOwnedBy(ports, orphaned, new Set(), new Set([150]))]).toEqual(["8000"]);
    expect(portsOwnedBy(ports, orphaned, new Set(), new Set([151])).size).toBe(0);
    expect(portsOwnedBy(ports, [{ pid: 400, ppid: 1 }], new Set(), new Set([150])).size).toBe(0); // no group reported
  });

  it("keeps a group while a live process holds it, and drops one whose id a reused pid carries", () => {
    const procs = [{ pid: 400, ppid: 1, pgid: 150 }, { pid: 160, ppid: 1, pgid: 700 }, { pid: 170, ppid: 1, pgid: 170 }];
    expect([...liveGroups(new Set([150, 160, 170, 180]), procs)]).toEqual([150, 170]);
  });
});

describe("the OS tables are parsed into listeners and a parent map", () => {
  it("parses the Windows two-section script output", () => {
    const t = parseWinTable("L 2024 300\r\nL 7007 12\r\nP 300 200\r\nP 200 100\r\nnoise\r\n");
    expect(t.listeners).toEqual([{ port: 2024, pid: 300 }, { port: 7007, pid: 12 }]);
    expect(t.procs).toEqual([{ pid: 300, ppid: 200 }, { pid: 200, ppid: 100 }]);
  });

  it("parses lsof -F pn and ps -eo pid=,ppid=", () => {
    expect(parseLsof("p300\nn127.0.0.1:2024\nn[::1]:2024\np900\nn*:5432\n")).toEqual([
      { port: 2024, pid: 300 }, { port: 2024, pid: 300 }, { port: 5432, pid: 900 },
    ]);
    expect(parsePs("  300   200\n  200   100\n")).toEqual([{ pid: 300, ppid: 200 }, { pid: 200, ppid: 100 }]);
    expect(parsePs("  300   200   100\n")).toEqual([{ pid: 300, ppid: 200, pgid: 100 }]);
  });
});

describe("ownedLoopbackPorts — no live session, no query", () => {
  afterEach(() => unregisterOwnedProcess(424242));

  it("is empty when nothing is registered", () => {
    expect(ownedLoopbackPorts().size).toBe(0);
  });

  it("registering a pid that owns no listener yields nothing (and never throws)", () => {
    registerOwnedProcess(424242);
    expect(ownedLoopbackPorts().size).toBe(0);
  });
});

// 2026-11-30: with a dev server running from process_start, every tool call's
// security check read the owned ports synchronously, and on Windows that read
// is a ~2 s PowerShell query: the server froze 5-8 s at a time, ten times in
// eleven minutes. The pipeline now makes the answer current asynchronously first.
describe("ownedLoopbackPortsCurrent — the OS is read without holding the server's thread", () => {
  const OWNER = 515151;
  const table = { listeners: [{ port: 2024, pid: 600 }, { port: 5432, pid: 900 }], procs: [{ pid: 600, ppid: OWNER }, { pid: 900, ppid: 1 }] };
  let syncReads = 0;
  let asyncReads = 0;
  let release: (() => void) | null = null;
  const fake = (gated = false) => ({
    now: () => { syncReads++; return table; },
    later: () => {
      asyncReads++;
      return new Promise<typeof table>((done) => {
        if (gated) release = () => done(table);
        else setTimeout(() => done(table), 5);
      });
    },
  });
  afterEach(() => {
    unregisterOwnedProcess(OWNER);
    unregisterOwnedProcess(OWNER + 1);
    _setOwnedListenerQueriesForTest(undefined);
    syncReads = 0;
    asyncReads = 0;
    release = null;
  });

  it("reads asynchronously, and the synchronous answer is then that read's, with no query of its own", async () => {
    _setOwnedListenerQueriesForTest(fake());
    registerOwnedProcess(OWNER);
    await ownedLoopbackPortsCurrent();
    expect([...ownedLoopbackPorts()]).toEqual(["2024"]);
    expect(asyncReads).toBe(1);
    expect(syncReads).toBe(0);
  });

  it("lets the event loop turn while the OS answers, and callers in the meantime share the one read", async () => {
    _setOwnedListenerQueriesForTest(fake(true));
    registerOwnedProcess(OWNER);
    let ticked = false;
    setTimeout(() => { ticked = true; }, 0);
    const first = ownedLoopbackPortsCurrent();
    const second = ownedLoopbackPortsCurrent();
    await new Promise((r) => setTimeout(r, 10));
    expect(ticked).toBe(true);
    expect(asyncReads).toBe(1);
    release!();
    await Promise.all([first, second]);
    expect(ownedLoopbackPorts().has("2024")).toBe(true);
    expect(syncReads).toBe(0);
  });

  it("does not keep an answer read before the owned set changed", async () => {
    _setOwnedListenerQueriesForTest(fake(true));
    registerOwnedProcess(OWNER);
    const pending = ownedLoopbackPortsCurrent();
    await new Promise((r) => setTimeout(r, 0));
    registerOwnedProcess(OWNER + 1);
    release!();
    await pending;
    expect(ownedLoopbackPorts().size).toBe(0);
    expect(asyncReads).toBe(2);
    expect(syncReads).toBe(0);
  });

  it("reads nothing when no process is owned, or when the answer is fresh", async () => {
    _setOwnedListenerQueriesForTest(fake());
    await ownedLoopbackPortsCurrent();
    expect(asyncReads).toBe(0);
    registerOwnedProcess(OWNER);
    await ownedLoopbackPortsCurrent();
    await ownedLoopbackPortsCurrent();
    expect(asyncReads).toBe(1);
  });

  it("a failed read is no evidence: no port, and never a rejection", async () => {
    _setOwnedListenerQueriesForTest({ now: () => { syncReads++; return table; }, later: () => Promise.reject(new Error("powershell timed out")) });
    registerOwnedProcess(OWNER);
    await expect(ownedLoopbackPortsCurrent()).resolves.toBeUndefined();
    expect(ownedLoopbackPorts().size).toBe(0);
    expect(syncReads).toBe(0);
  });
});

// 2026-12-11: every MCP transport fetch evaluated egress synchronously, and
// while an app backend LAX started ran, that ran the PowerShell query on the
// server's thread once per 3 s: 5-28 s freezes, and every request an app
// backend got through the connector proxy timed out meanwhile.
describe("subscribeOwnedLoopbackPorts — another thread hears each answer this one reaches", () => {
  const OWNER = 535353;
  const table = { listeners: [{ port: 2024, pid: 600 }, { port: 5432, pid: 900 }], procs: [{ pid: 600, ppid: OWNER }, { pid: 900, ppid: 1 }] };
  const heard: string[][] = [];
  let stop = (): void => {};

  afterEach(() => {
    stop();
    heard.length = 0;
    unregisterOwnedProcess(OWNER);
    unregisterOwnedProcess(OWNER + 1);
    _setOwnedListenerQueriesForTest(undefined);
  });

  it("replays the standing answer, then tells each change once", async () => {
    _setOwnedListenerQueriesForTest({ now: () => table, later: async () => table });
    stop = subscribeOwnedLoopbackPorts((ports) => heard.push(ports));
    expect(heard).toEqual([[]]);
    registerOwnedProcess(OWNER);
    await ownedLoopbackPortsCurrent();
    expect(heard).toEqual([[], ["2024"]]);
    // The same answer read again is not news.
    await ownedLoopbackPortsCurrent();
    ownedLoopbackPorts();
    expect(heard).toEqual([[], ["2024"]]);
    const late: string[][] = [];
    const stopLate = subscribeOwnedLoopbackPorts((ports) => late.push(ports));
    stopLate();
    expect(late).toEqual([["2024"]]);
  });

  it("tells none the moment the owned set changes, until the next read lands", async () => {
    _setOwnedListenerQueriesForTest({ now: () => table, later: async () => table });
    registerOwnedProcess(OWNER);
    await ownedLoopbackPortsCurrent();
    stop = subscribeOwnedLoopbackPorts((ports) => heard.push(ports));
    // A second process starts: the answer is unknown until the table is read again.
    registerOwnedProcess(OWNER + 1);
    expect(heard).toEqual([["2024"], []]);
    await ownedLoopbackPortsCurrent();
    expect(heard).toEqual([["2024"], [], ["2024"]]);
    // The server's process is gone, and so is its port, with no read needed.
    unregisterOwnedProcess(OWNER);
    expect(heard.at(-1)).toEqual([]);
  });
});

describe("ownedLoopbackPorts — a synchronous caller never starts a process", () => {
  const OWNER = 525252;
  const table = { listeners: [{ port: 2024, pid: 600 }], procs: [{ pid: 600, ppid: OWNER }] };
  let syncReads = 0;
  let asyncReads = 0;
  const fake = (nowStartsNoProcess?: boolean) => ({
    now: () => { syncReads++; return table; },
    later: async () => { asyncReads++; return table; },
    ...(nowStartsNoProcess === undefined ? {} : { nowStartsNoProcess }),
  });
  afterEach(() => {
    vi.useRealTimers();
    unregisterOwnedProcess(OWNER);
    _setOwnedListenerQueriesForTest(undefined);
    syncReads = 0;
    asyncReads = 0;
  });

  it("with no answer yet: none, and the asynchronous read is started", async () => {
    _setOwnedListenerQueriesForTest(fake());
    registerOwnedProcess(OWNER);
    expect(ownedLoopbackPorts().size).toBe(0);
    expect(syncReads).toBe(0);
    expect(asyncReads).toBe(1);
    await ownedLoopbackPortsCurrent();
    expect(ownedLoopbackPorts().has("2024")).toBe(true);
    expect(syncReads).toBe(0);
  });

  it("serves a stale answer while the refresh it starts runs, and none once it is too old", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    let hang = false;
    _setOwnedListenerQueriesForTest({
      now: () => { syncReads++; return table; },
      later: () => { asyncReads++; return hang ? new Promise<typeof table>(() => {}) : Promise.resolve(table); },
    });
    registerOwnedProcess(OWNER);
    await ownedLoopbackPortsCurrent();
    hang = true; // the OS is slow to answer from here on
    vi.setSystemTime(Date.now() + 5_000);
    expect(ownedLoopbackPorts().has("2024")).toBe(true);
    expect(asyncReads).toBe(2);
    vi.setSystemTime(Date.now() + 20_000);
    expect(ownedLoopbackPorts().size).toBe(0);
    expect(asyncReads).toBe(2); // callers share the one refresh still running
    expect(syncReads).toBe(0);
  });

  it("reads in place where that starts no process (/proc)", () => {
    _setOwnedListenerQueriesForTest(fake(true));
    registerOwnedProcess(OWNER);
    expect(ownedLoopbackPorts().has("2024")).toBe(true);
    expect(syncReads).toBe(1);
    expect(asyncReads).toBe(0);
  });
});

// TB2 qemu-alpine-ssh, 2026-10-27: a python one-liner driving the console of
// the VM the agent had started (`qemu … -serial unix:/tmp/alpine-serial.sock`)
// was refused as raw network use.
describe("ownedUnixSockets — a socket is the agent's when a process it started listens on it", () => {
  const procs = [{ pid: 100, ppid: 1 }, { pid: 300, ppid: 100 }, { pid: 900, ppid: 1 }];
  const listeners = [{ path: "/tmp/vm.sock", pid: 300 }, { path: "/var/run/docker.sock", pid: 900 }, { path: "@abstract", pid: 300 }];

  it("includes a socket a descendant of the session listens on, never another process's", () => {
    expect([...socketsOwnedBy(listeners, procs, new Set([100]))]).toEqual(["/tmp/vm.sock"]);
    expect(socketsOwnedBy(listeners, procs, new Set([555])).size).toBe(0);
  });

  it("reads only LISTENING, file-backed sockets from /proc/net/unix", () => {
    const table = [
      "Num       RefCount Protocol Flags    Type St Inode Path",
      "0000000000000000: 00000002 00000000 00010000 0001 01 4101 /tmp/vm.sock",
      "0000000000000000: 00000003 00000000 00000000 0001 03 4102 /var/run/docker.sock",
      "0000000000000000: 00000002 00000000 00010000 0001 01 4103 @/tmp/.X11-unix/X0",
      "0000000000000000: 00000002 00000000 00000000 0002 01 4104",
      "0000000000000000: 00000002 00000000 00010000 0001 01 4105 /tmp/with space.sock",
    ].join("\n");
    expect([...parseProcNetUnix(table)]).toEqual([["4101", "/tmp/vm.sock"], ["4105", "/tmp/with space.sock"]]);
  });

  it("reads the parent pid and the process group after the command name, whatever it holds", () => {
    expect(parseProcStat("300 (qemu-system-x86) S 100 300 1 0")).toEqual({ ppid: 100, pgid: 300 });
    expect(parseProcStat("301 (a (b) c) S 42 150 1 0")).toEqual({ ppid: 42, pgid: 150 });
    expect(parseProcStat("bad")).toBeNull();
  });

  // TB2 install-windows-3.11, 2026-10-29: the container had no lsof, so the
  // agent's own QEMU port 5901 was nobody's. The listening sockets are in
  // /proc/net/tcp (st 0A), inode to port; tcp6 the same with longer addresses.
  it("reads only LISTENING TCP sockets from /proc/net/tcp and tcp6, inode to port", () => {
    const tcp = [
      "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
      "   0: 0100007F:170D 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 5101 1 0000000000000000 100 0 0 10 0",
      "   1: 00000000:0050 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 5102 1 0000000000000000 100 0 0 10 0",
      "   2: 0100007F:170D 0100007F:C3A2 01 00000000:00000000 00:00000000 00000000     0        0 5103 1 0000000000000000 20 4 30 10 -1",
    ].join("\n");
    const tcp6 = [
      "  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
      "   0: 00000000000000000000000000000000:1F90 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 5104 1 0000000000000000 100 0 0 10 0",
    ].join("\n");
    expect([...parseProcNetTcp(tcp)]).toEqual([["5101", 5901], ["5102", 80]]);
    expect([...parseProcNetTcp(tcp6)]).toEqual([["5104", 8080]]);
    expect(parseProcNetTcp("").size).toBe(0);
  });

  it.runIf(process.platform === "linux")("finds a TCP port this process listens on, as a holder and as the agent's once registered", async () => {
    const { createServer } = await import("node:net");
    const server = createServer();
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const port = (server.address() as { port: number }).port;
    try {
      expect(linuxListeningPids(port)).toEqual([process.pid]);
      expect(ownedLoopbackPorts().has(String(port))).toBe(false);
      registerOwnedProcess(process.pid);
      expect(ownedLoopbackPorts().has(String(port))).toBe(true);
    } finally {
      unregisterOwnedProcess(process.pid);
      server.close();
    }
  });

  it.runIf(process.platform === "linux")("finds a socket this process listens on once it is registered", async () => {
    const { createServer } = await import("node:net");
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "lax-owned-sock-"));
    const path = join(dir, "svc.sock");
    const server = createServer();
    await new Promise<void>((done) => server.listen(path, done));
    try {
      expect(ownedUnixSockets().has(path)).toBe(false);
      registerOwnedProcess(process.pid);
      expect(ownedUnixSockets().has(path)).toBe(true);
    } finally {
      unregisterOwnedProcess(process.pid);
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// 2026-09-25: `http_request {"url":"http://127.0.0.1:2024/ok"}` was refused 17
// times while the agent's own `langgraph dev` listened on 2024.
describe("the network policy admits a port a process_start session holds", () => {
  const none = new Set<string>();
  it("allows 127.0.0.1:2024 once 2024 is among the local service ports, and names the real path when it is not", () => {
    const owned = new Set(["2024"]);
    expect(evaluateWebFetch(none, false, "7007", "http://127.0.0.1:2024/ok", "permissive", owned).allowed).toBe(true);
    const denied = evaluateWebFetch(none, false, "7007", "http://127.0.0.1:2024/ok", "permissive", none);
    expect(denied.allowed).toBe(false);
    expect(denied.recovery).toMatch(/process_start/);
    expect(denied.recovery).not.toMatch(/add its port to/);
    // The port opens loopback only: the same port on another host is still private-range.
    expect(evaluateWebFetch(none, false, "7007", "http://192.168.1.20:2024/ok", "permissive", owned).allowed).toBe(false);
  });
});
