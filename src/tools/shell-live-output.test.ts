// A running command's card shows its output so far, many lines of it: the
// progress event carried only the last line, cut at 200 characters, so the
// card's live view was one line that kept replacing itself (2026-12-11).
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bashTool } from "./shell-tool.js";
import type { ServerEvent } from "../types/server-events.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

describe("bash progress", () => {
  it("carries the output so far, every line, beside the last line", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "lax-live-output-"));
    dirs.push(cwd);
    const events: ServerEvent[] = [];
    await bashTool.execute({
      command: `node -e "for (let i = 1; i <= 5; i++) console.log('line ' + i); setTimeout(() => console.log('end'), 700)"`,
      timeout: 30_000, _cwd: cwd, _toolCallId: "tc-live", _onEvent: (e: ServerEvent) => events.push(e),
    });
    const progress = events.filter((e): e is Extract<ServerEvent, { type: "tool_progress" }> => e.type === "tool_progress");
    expect(progress.length).toBeGreaterThan(0);
    const withAll = progress.find((p) => (p.output ?? "").includes("line 1") && (p.output ?? "").includes("line 5"));
    expect(withAll, JSON.stringify(progress)).toBeDefined();
    expect(withAll!.toolCallId).toBe("tc-live");
  });
});
