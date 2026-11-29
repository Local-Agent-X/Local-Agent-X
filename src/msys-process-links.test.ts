// Git Bash starts a script as a new Windows process and lets the old one
// exit, so the Windows table loses the parent of everything a script started.
// A build worker was refused its own dev server four times, and stopping the
// session left the server running (Shop Helper, 2026-11-28). The pure half is
// pinned on every platform; the real half runs where there is a Git Bash.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { KEEP_SHELL, linkedDescendants, msysParentLinks, parseMsysPs, useMsysShell } from "./msys-process-links.js";
import { killProcessGroupSync } from "./process-tree-kill.js";
import { ownedLoopbackPorts, registerOwnedProcess, unregisterOwnedProcess, withParentLinks } from "./tools/owned-listeners.js";
import { resolveWindowsShell } from "./tools/shell-env.js";

// `ps -e` from a run of `bash -c "npm run srv<KEEP_SHELL>"`: the shell the
// server started (313211, Windows pid 9768), npm under it, and an unrelated
// shell that Windows started.
const PS = [
  "      PID    PPID    PGID     WINPID   TTY         UID    STIME COMMAND",
  "   313211       1  313211       9768  ?         197609 21:19:26 /usr/bin/bash",
  "   313219  313211  313211      39556  ?         197609 21:19:26 /c/Program Files/nodejs/node",
  "   313240  313219  313211      40112  ?         197609 21:19:27 /usr/bin/sh",
  "    62505       1   62505      51848  ?         197609   Nov 21 /usr/bin/bash",
  "",
].join("\n");

describe("parseMsysPs", () => {
  it("gives each process its parent as Windows pids, and none to a process Git Bash did not start", () => {
    expect([...parseMsysPs(PS)]).toEqual([[39556, 9768], [40112, 39556]]);
  });

  it("reads nothing from output that is not the table", () => {
    expect(parseMsysPs("ps: not found\n").size).toBe(0);
  });
});

describe("linkedDescendants", () => {
  const links = parseMsysPs(PS);

  it("finds everything under a root, through more than one link", () => {
    expect(linkedDescendants(9768, links).sort()).toEqual([39556, 40112]);
    expect(linkedDescendants(39556, links)).toEqual([40112]);
  });

  it("finds nothing under a process with no children, or one not in the table", () => {
    expect(linkedDescendants(40112, links)).toEqual([]);
    expect(linkedDescendants(51848, links)).toEqual([]);
  });

  it("ends on a loop", () => {
    expect(linkedDescendants(7, new Map([[1, 2], [2, 1]]))).toEqual([]);
  });
});

describe("withParentLinks", () => {
  it("gives a linked process the parent Git Bash kept, and leaves the rest as Windows recorded them", () => {
    // 39556's recorded parent (70000) has exited: the gap.
    const procs = [{ pid: 9768, ppid: 500 }, { pid: 39556, ppid: 70000 }, { pid: 41000, ppid: 39556 }];
    expect(withParentLinks(procs, parseMsysPs(PS))).toEqual([{ pid: 9768, ppid: 500 }, { pid: 39556, ppid: 9768 }, { pid: 41000, ppid: 39556 }]);
  });
});

const shell = process.platform === "win32" ? resolveWindowsShell() : null;

describe.skipIf(shell?.kind !== "bash")("a server started through a Git Bash script (real processes)", () => {
  let child: ChildProcess | null = null;
  let dir = "";
  afterEach(() => {
    if (child?.pid) { killProcessGroupSync(child.pid, child); unregisterOwnedProcess(child.pid); }
    child = null;
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  const freePort = (): Promise<number> => new Promise((done) => {
    const probe = createServer();
    probe.listen(0, "127.0.0.1", () => { const { port } = probe.address() as { port: number }; probe.close(() => done(port)); });
  });
  const until = async (ok: () => boolean, ms: number): Promise<boolean> => {
    for (const end = Date.now() + ms; Date.now() < end;) {
      if (ok()) return true;
      await new Promise((r) => setTimeout(r, 400));
    }
    return ok();
  };

  it("is the agent's own port while it runs, and is stopped with its session", async () => {
    dir = mkdtempSync(join(tmpdir(), "lax-msys-links-"));
    const port = await freePort();
    writeFileSync(join(dir, "server.mjs"), `import http from "node:http";\nhttp.createServer((q, r) => r.end("ok")).listen(${port}, "127.0.0.1");\n`);
    // A script, the way `npm` is one: the shell that runs it is replaced.
    writeFileSync(join(dir, "run.sh"), `#!/bin/sh\n"${process.execPath.replace(/\\/g, "/")}" server.mjs\n`);
    useMsysShell(shell!.path);
    child = spawn(shell!.path, ["-c", `sh ./run.sh${KEEP_SHELL}`], { cwd: dir, windowsHide: true, stdio: "ignore" });
    registerOwnedProcess(child.pid);

    expect(await until(() => ownedLoopbackPorts().has(String(port)), 30_000)).toBe(true);
    expect(msysParentLinks().size).toBeGreaterThan(0);

    killProcessGroupSync(child.pid!, child);
    const bound = (): Promise<boolean> => new Promise((done) => {
      const probe = createServer();
      probe.once("error", () => done(true));
      probe.listen(port, "127.0.0.1", () => probe.close(() => done(false)));
    });
    let held = true;
    for (const end = Date.now() + 15_000; held && Date.now() < end;) {
      held = await bound();
      if (held) await new Promise((r) => setTimeout(r, 400));
    }
    expect(held).toBe(false);
  }, 60_000);
});
