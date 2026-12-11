// A lookup that finds nothing (ls of a missing path, grep with no match) is the
// lookup's answer, not a failed command (2026-12-10: a download the agent
// polled with `ls` showed the owner a run of red "failed bash" cards).
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { foundNothingLookup } from "./shell-found-nothing.js";

describe("foundNothingLookup", () => {
  it.each([
    ["cd /c/x && du -sh a b 2>/dev/null; ls models/vae/*.safetensors 2>/dev/null", 2, "", "ls"],
    ["grep foo notes.txt", 1, "", "grep"],
    ["cat log | grep -c error", 1, "", "grep"],
    ["timeout 5 grep a b", 1, "", "grep"],
    ["[ -f a.txt ]", 1, "", "["],
    ["ls x", 2, "ls: cannot access 'x': No such file or directory", "ls"],
  ])("%s exiting %i found nothing", (command, code, stderr, verb) => {
    expect(foundNothingLookup(command, code, stderr)).toBe(verb);
  });

  it.each([
    ["a build that failed", "npm run build", 1, ""],
    ["grep's own error code", "grep a b", 2, ""],
    ["a lookup run because the step before failed", "make || ls out", 2, ""],
    ["a lookup in the background", "ls x &", 2, ""],
    ["an error other than not-there", "ls x", 2, "ls: cannot open directory 'x': Permission denied"],
    ["an exit that may come from an earlier step under pipefail", "set -o pipefail; cat x | grep y", 1, ""],
  ])("%s stays a failure", (_why, command, code, stderr) => {
    expect(foundNothingLookup(command, code, stderr)).toBeNull();
  });
});

describe("through the real bash tool", () => {
  let prevSandbox: string | undefined;
  const dir = mkdtempSync(join(tmpdir(), "lax-found-nothing-"));
  beforeAll(() => { prevSandbox = process.env.LAX_SANDBOX; process.env.LAX_SANDBOX = "host"; writeFileSync(join(dir, "notes.txt"), "hello\n"); });
  afterAll(() => {
    if (prevSandbox === undefined) delete process.env.LAX_SANDBOX;
    else process.env.LAX_SANDBOX = prevSandbox;
    rmSync(dir, { recursive: true, force: true });
  });

  it("ls of a file not there yet is done, with the exit code kept", async () => {
    const { bashTool } = await import("./shell-tool.js");
    const r = await bashTool.execute({ command: "ls not-there-yet.safetensors 2>/dev/null", _cwd: dir });
    expect(r.isError).toBeFalsy();
    expect(r.metadata).toMatchObject({ exit_code: 2, found_nothing: true });
    expect(r.content).toContain("found nothing");
  });

  it("a command that really fails is still a failure", async () => {
    const { bashTool } = await import("./shell-tool.js");
    const r = await bashTool.execute({ command: "sh -c 'exit 3'", _cwd: dir });
    expect(r.isError).toBe(true);
    expect(r.metadata?.found_nothing).toBeUndefined();
  });
});
