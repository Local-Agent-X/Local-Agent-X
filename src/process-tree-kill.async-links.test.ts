// killProcessGroup is the kill a session stop uses on the server's thread. On
// Windows it reads Git Bash's parent links (MSYS `ps -e`) first, and read
// synchronously that took seconds on a loaded machine, freezing every request
// while it ran. The links must be read asynchronously, and the tree still die.
import { describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";

const links = vi.hoisted(() => ({ sync: 0, async: 0 }));
vi.mock("./msys-process-links.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./msys-process-links.js")>()),
  msysParentLinks: () => { links.sync++; return new Map(); },
  msysParentLinksAsync: async () => { links.async++; return new Map(); },
}));

import { killProcessGroup } from "./process-tree-kill.js";

const isRunning = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

describe("killProcessGroup on Windows", () => {
  it.skipIf(process.platform !== "win32")("reads the Git Bash links without blocking, and still ends the tree", async () => {
    const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { windowsHide: true, stdio: "ignore" });
    child.unref();
    const pid = child.pid!;
    try {
      killProcessGroup(pid);
      expect(links.sync).toBe(0);
      const deadline = Date.now() + 10_000;
      while (isRunning(pid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
      expect(isRunning(pid)).toBe(false);
      expect(links.async).toBe(1);
      expect(links.sync).toBe(0);
    } finally {
      try { process.kill(pid); } catch { /* already gone */ }
    }
  });
});
