// A PowerShell cmdlet's backslash path is placed where PowerShell opens it, on
// every system. Node's path rules split on a backslash on Windows alone, so off
// Windows `Remove-Item ..\..\x` was placed inside the folder it climbs out of.
// One case per rule that places a command's word; the credential-file reads
// have theirs in data-lineage/command-reads.test.ts and the holdout seal its
// own in holdout-seal.test.ts.
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { cmdletPath } from "./shell-lex.js";
import { positionsWithCwd, shellDeletes, shellDeleteTargets } from "./shell-delete-targets.js";
import { evaluateShellPaths } from "./shell-path-guard.js";

const BASE = realpathSync(mkdtempSync(join(tmpdir(), "lax-cmdlet-path-")));
const WORKSPACE = join(BASE, "home", "workspace");
mkdirSync(join(WORKSPACE, "sub"), { recursive: true });
afterAll(() => rmSync(BASE, { recursive: true, force: true }));
afterEach(() => { vi.unstubAllGlobals(); });

const on = (platform: string) => vi.stubGlobal("process", Object.create(process, { platform: { value: platform } }));

describe("cmdletPath", () => {
  // PowerShell reads `C:` as a drive on every system, and there is none off
  // Windows: the path names a place on a Windows machine and is reported as
  // written, which the delete card and the startup-folder rule both read.
  it("leaves a path that starts at a drive or a share as written", () => {
    for (const platform of ["linux", "darwin", "win32"]) {
      on(platform);
      expect(cmdletPath("remove-item", "C:\\Users\\me\\notes.md"), platform).toBe("C:\\Users\\me\\notes.md");
      expect(cmdletPath("get-content", "\\\\host\\share\\a.txt"), platform).toBe("\\\\host\\share\\a.txt");
      expect(shellDeleteTargets("Remove-Item C:\\Users\\me\\notes.md"), platform).toEqual(["C:\\Users\\me\\notes.md"]);
      expect(shellDeletes("Remove-Item -Recurse C:\\x")[0].targets, platform).toEqual(["C:\\x"]);
    }
  });

  it("respells a cmdlet's word off Windows, by verb or by alias", () => {
    for (const platform of ["linux", "darwin"]) {
      on(platform);
      for (const bin of ["get-content", "gc", "select-string", "sls", "remove-item", "ri", "set-location", "sl", "copy-item", "set-content", "out-file", "import-csv"]) {
        expect(cmdletPath(bin, "..\\..\\x\\.env"), `${bin} on ${platform}`).toBe("../../x/.env");
      }
    }
  });

  it("leaves a word bash hands a program, and every word on Windows", () => {
    on("linux");
    for (const bin of ["cat", "rm", "cd", "grep", "apt-get", "ssh-keygen", "docker-compose", "git-lfs", "pwsh"]) {
      expect(cmdletPath(bin, "sub\\.env"), bin).toBe("sub\\.env");
    }
    on("win32");
    expect(cmdletPath("get-content", "sub\\.env")).toBe("sub\\.env");
  });
});

describe("each rule that places a cmdlet's word", () => {
  it("a delete's targets", () => {
    for (const command of ["Remove-Item ..\\..\\x -Recurse", "ri ..\\..\\x", `pwsh -c "Remove-Item -Path ..\\..\\x"`]) {
      const [del] = shellDeletes(command, WORKSPACE);
      expect(del.targets.map((t) => resolve(del.cwd ?? "", t)), command).toEqual([resolve(WORKSPACE, "..", "..", "x")]);
    }
    on("linux");
    expect(shellDeletes("Remove-Item ..\\..\\x", WORKSPACE)[0].targets).toEqual(["../../x"]);
    // bash drops the backslashes before rm sees the word: no folder is climbed.
    expect(shellDeletes("rm ..\\..\\x", WORKSPACE)[0].targets).toEqual(["..\\..\\x"]);
  });

  it("the folder a Set-Location enters", () => {
    for (const command of ["Set-Location .\\sub && ls", "sl .\\sub && ls", "Push-Location ..\\workspace\\sub && ls"]) {
      expect(positionsWithCwd(command, WORKSPACE).at(-1)?.cwd, command).toBe(join(WORKSPACE, "sub"));
    }
  });

  it("the path guard's tokens", () => {
    const ctx = { workspace: WORKSPACE, fileAccessMode: "workspace" as const, allowedPathCheck: () => false };
    for (const command of ["Get-Content ..\\..\\outside.txt", "Get-Content sub\\..\\..\\..\\outside.txt", `pwsh -c "Get-Content ..\\..\\outside.txt"`]) {
      const decision = evaluateShellPaths(command, ctx);
      expect(decision.allowed, command).toBe(false);
      expect(decision.reason, command).toContain("outside");
    }
    expect(evaluateShellPaths("Get-Content sub\\notes.txt", ctx).allowed).toBe(true);
  });
});
