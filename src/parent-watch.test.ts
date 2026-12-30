import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readDesktopExit } from "./desktop-contract/desktop-exit.js";
import { isPidAlive } from "./desktop-contract/pid-probe.js";
import { readMemory, watchParent } from "./parent-watch.js";

const windows = process.platform === "win32";
let dir: string;
let proc: ChildProcess;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "lax-parent-watch-"));
  // Exits with the code it is sent; otherwise stays until it is killed.
  proc = spawn(process.execPath, ["-e", "process.stdout.write('up');process.stdin.once('data',(d)=>process.exit(Number(d)))"], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
  await once(proc.stdout!, "data");
});
afterEach(() => {
  proc.kill("SIGKILL");
  rmSync(dir, { recursive: true, force: true });
});

/** Watch the process, end it, and return what was recorded. */
async function recorded(end: (pid: number) => void) {
  const watch = watchParent(proc.pid!);
  const exited = once(proc, "exit");
  end(proc.pid!);
  await exited;
  // The heartbeat must still see it as gone while the watch holds its handle.
  expect(isPidAlive(proc.pid!)).toBe(false);
  watch.recordExit(dir);
  return readDesktopExit(proc.pid!, dir)!;
}

describe.runIf(windows)("the exit code of a process that died", () => {
  it("is the one taskkill /F gives", async () => {
    expect((await recorded((pid) => execFileSync("taskkill", ["/F", "/PID", String(pid)], { stdio: "ignore", windowsHide: true }))).exitCode).toBe(1);
  });

  it("is the one PowerShell's Stop-Process gives", async () => {
    const stop = (pid: number) => execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `Stop-Process -Id ${pid} -Force`], { stdio: "ignore", windowsHide: true });
    expect((await recorded(stop)).exitCode).toBe(0xffffffff);
  });

  it("is a crash's own code, unsigned", async () => {
    expect((await recorded(() => proc.stdin!.write(String(0xc0000005 | 0)))).exitCode).toBe(0xc0000005);
  });

  it("is not claimed while the process is alive", () => {
    watchParent(proc.pid!).recordExit(dir);
    expect(readDesktopExit(proc.pid!, dir)?.exitCode).toBeNull();
  });
});

describe("what is recorded", () => {
  it("is about that process only, with the readings leading up to its end", async () => {
    const watch = watchParent(proc.pid!);
    for (let i = 0; i < 40; i++) watch.sample();
    watch.recordExit(dir);
    const exit = readDesktopExit(proc.pid!, dir)!;
    expect(exit.memory).toHaveLength(24);
    expect(readDesktopExit(proc.pid! + 1, dir)).toBeNull();
  });

  it("never throws, whatever cannot be written or watched", () => {
    expect(watchParent(proc.pid!).recordExit(join(dir, "missing"))).toContain("could not be recorded");
    expect(() => watchParent(0x7fff_fffc).recordExit(dir)).not.toThrow();
  });
});

describe("readMemory", () => {
  it("reads free RAM everywhere, and the commit limit on Windows", () => {
    const m = readMemory();
    expect(m.freeRam).toBeGreaterThan(0);
    if (!windows) { expect(m.freeCommit).toBeNull(); return; }
    expect(m.commitLimit!).toBeGreaterThan(m.freeRam);
    expect(m.freeCommit!).toBeLessThanOrEqual(m.commitLimit!);
  });
});
