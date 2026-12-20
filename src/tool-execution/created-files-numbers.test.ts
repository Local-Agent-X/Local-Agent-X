/**
 * What a shell command computed is recorded for the figures check: its output
 * and the files it overwrites by name (`python simulation.py > results.txt`,
 * how a field agent's experiment write-ups get their numbers, 2026-12-19).
 * What a command only prints or fetches is somebody else's and is not.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _resetCommandNumbersForTests, commandPrinted } from "../data-lineage/command-numbers.js";
import type { ToolResult } from "../types.js";
import { enrollCreatedFiles, statCreateTargets } from "./created-files.js";

const SESSION = "sess-command-numbers";
let root: string;

beforeEach(() => { root = mkdtempSync(join(tmpdir(), "lax-command-numbers-")); _resetCommandNumbersForTests(); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** One shell call as the dispatcher runs it: stat before, run, enroll after. */
function shell(command: string, output: string, run: () => void = () => {}): void {
  const pending = statCreateTargets("bash", { command, _cwd: root, _sessionId: SESSION }, SESSION);
  run();
  enrollCreatedFiles(SESSION, pending, { content: output, status: "ok" } as unknown as ToolResult);
}

describe("the numbers a command computed", () => {
  it("records a program's output and the file it overwrote, on a re-run too", () => {
    const results = join(root, "results.txt");
    shell("python simulation.py > results.txt", "", () => writeFileSync(results, "decoded by_-1s -1.070701 0.239939\n"));
    expect(commandPrinted(SESSION, "1.070701")).toBe(true);

    shell("python simulation.py > results.txt", "", () => writeFileSync(results, "fixed 2.718281\n"));
    expect(commandPrinted(SESSION, "2.718281")).toBe(true);

    shell("python check.py", "photons 15644\n");
    expect(commandPrinted(SESSION, "15,644")).toBe(true);
  });

  it("follows a cd into the experiment's folder, as the run wrote it", () => {
    mkdirSync(join(root, "experiments", "010"), { recursive: true });
    mkdirSync(join(root, "agent"));
    const command = "cd ../experiments/010 && ~/venv/Scripts/python.exe simulation.py > results.txt";
    const pending = statCreateTargets("bash", { command, _cwd: join(root, "agent"), _sessionId: SESSION }, SESSION);
    writeFileSync(join(root, "experiments", "010", "results.txt"), "GEO gain us/day 46.5501\n");
    enrollCreatedFiles(SESSION, pending, { content: "", status: "ok" } as unknown as ToolResult);
    expect(commandPrinted(SESSION, "46.55")).toBe(true);
  });

  it("records nothing from a command that only prints or fetches", () => {
    writeFileSync(join(root, "page.html"), "<p>GDP grew 3.217%</p>");
    shell("cat page.html", "<p>GDP grew 3.217%</p>");
    shell("curl -s https://example.com/stats > stats.txt", "", () => writeFileSync(join(root, "stats.txt"), "rate 4.512"));
    expect(commandPrinted(SESSION, "3.217%")).toBe(false);
    expect(commandPrinted(SESSION, "4.512")).toBe(false);
  });

  it("records nothing from a command that failed", () => {
    const pending = statCreateTargets("bash", { command: "python sim.py", _cwd: root, _sessionId: SESSION }, SESSION);
    enrollCreatedFiles(SESSION, pending, { content: "error at 7.12345", status: "error", isError: true } as unknown as ToolResult);
    expect(commandPrinted(SESSION, "7.12345")).toBe(false);
  });
});
