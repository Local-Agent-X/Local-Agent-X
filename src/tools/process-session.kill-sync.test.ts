// killSessionSync is for a caller about to bind the dead session's port again:
// the whole tree (a shell and the server under it) is gone, and the port free,
// by the time it returns. Real processes: the claim is about the OS.
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { describe, expect, it } from "vitest";
import { endAllSessionsNow, killSessionSync, SESSIONS, type ProcessSession } from "./process-session.js";
import { pidsOnPort } from "./port-holders.js";

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
  const port = (probe.address() as { port: number }).port;
  await new Promise<void>((r) => probe.close(() => r()));
  return port;
}

async function waitFor(check: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (check()) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return check();
}

describe("killSessionSync", () => {
  it("leaves nothing listening on the session's port when it returns", async () => {
    const port = await freePort();
    const listen = `require('node:http').createServer((q, s) => s.end('ok')).listen(${port}, '127.0.0.1')`;
    // Through a shell, as a dev-server command runs: the listener is the
    // shell's child, not the pid the session holds.
    const child = spawn(`node -e "${listen}"`, { shell: true, stdio: "ignore", detached: process.platform !== "win32", windowsHide: true });
    try {
      expect(await waitFor(() => (pidsOnPort(port) ?? []).length > 0, 15_000)).toBe(true);
      const session = { sessionId: "px-test", startedAt: Date.now(), exitedAt: null, pid: child.pid ?? null, child } as unknown as ProcessSession;
      killSessionSync(session);
      expect(pidsOnPort(port)).toEqual([]);
    } finally {
      child.kill("SIGKILL");
    }
  }, 30_000);
});

// A build worker's dev server, started just before LAX restarted, kept port
// 5173 and the next chunk's judge was refused (Shop Helper, 2026-11-29). What
// LAX's exit runs ends every session still running.
describe("endAllSessionsNow", () => {
  it("ends every running session and frees its port", async () => {
    const port = await freePort();
    const listen = `require('node:http').createServer((q, s) => s.end('ok')).listen(${port}, '127.0.0.1')`;
    const child = spawn(`node -e "${listen}"`, { shell: true, stdio: "ignore", detached: process.platform !== "win32", windowsHide: true });
    const session = { sessionId: "px-exit-test", startedAt: Date.now(), exitedAt: null, pid: child.pid ?? null, child } as unknown as ProcessSession;
    SESSIONS.set(session.sessionId, session);
    try {
      expect(await waitFor(() => (pidsOnPort(port) ?? []).length > 0, 15_000)).toBe(true);
      endAllSessionsNow();
      expect(pidsOnPort(port)).toEqual([]);
    } finally {
      SESSIONS.delete(session.sessionId);
      child.kill("SIGKILL");
    }
  }, 30_000);
});
