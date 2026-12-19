/**
 * A file a fetching tool saved as it came is a download, not the agent's
 * writing: the figures check skips it until the agent edits it
 * (data-lineage/task-artifacts.ts listWrittenTaskArtifacts). A 900-row lottery
 * CSV saved with http_request's save_to was checked 166 times, 2026-12-15.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearTaskArtifacts, listTaskArtifacts, listWrittenTaskArtifacts, propagateTaskArtifacts } from "../data-lineage/task-artifacts.js";
import { isExternalIngestingTool } from "../data-lineage/external.js";
import type { ToolResult } from "../types.js";
import { CREATE_CLASS } from "./create-target-path.js";
import { enrollCreatedFiles, statCreateTargets } from "./created-files.js";

const SESSION = "sess-artifact-origin";
const PARENT = "sess-artifact-origin-parent";
const ok = { content: "", status: "ok" } as unknown as ToolResult;
let root: string;

beforeEach(() => { root = mkdtempSync(join(tmpdir(), "lax-artifact-origin-")); });
afterEach(() => {
  clearTaskArtifacts(SESSION);
  clearTaskArtifacts(PARENT);
  rmSync(root, { recursive: true, force: true });
});

/** One tool call as the dispatcher runs it: stat before, run, enroll after. */
function call(tool: string, args: Record<string, unknown>, run: () => void): void {
  const pending = statCreateTargets(tool, { ...args, _sessionId: SESSION }, SESSION);
  run();
  enrollCreatedFiles(SESSION, pending, ok);
}

describe("where an artifact's contents came from", () => {
  it("a download is the agent's artifact but not its writing, until the agent edits it", () => {
    const csv = join(root, "scratchoff.csv");
    call("http_request", { url: "https://example.com/scratchoff.csv", save_to: csv }, () => writeFileSync(csv, "game,prize\n2124,142200\n"));
    expect(listTaskArtifacts(SESSION).some((p) => p.endsWith("scratchoff.csv"))).toBe(true);
    expect(listWrittenTaskArtifacts(SESSION)).toEqual([]);

    call("edit", { path: csv, old_string: "142200", new_string: "142300" }, () => writeFileSync(csv, "game,prize\n2124,142300\n"));
    expect(listWrittenTaskArtifacts(SESSION).some((p) => p.endsWith("scratchoff.csv"))).toBe(true);
  });

  it("a file the agent writes is its writing", () => {
    const report = join(root, "report.md");
    call("write", { path: report, content: "Prize total: 142,200" }, () => writeFileSync(report, "Prize total: 142,200"));
    expect(listWrittenTaskArtifacts(SESSION).some((p) => p.endsWith("report.md"))).toBe(true);
  });

  it("a download stays one when a sub-agent's files pass to its parent", () => {
    const csv = join(root, "data.csv");
    call("http_request", { url: "https://example.com/data.csv", save_to: csv }, () => writeFileSync(csv, "a,1\n"));
    propagateTaskArtifacts(SESSION, PARENT);
    expect(listTaskArtifacts(PARENT)).toHaveLength(1);
    expect(listWrittenTaskArtifacts(PARENT)).toEqual([]);
  });

  it("the create tools that save fetched bytes are the ones whose policy row says their result is off-box content", () => {
    expect([...CREATE_CLASS].filter(isExternalIngestingTool).sort()).toEqual(["extract_site_assets", "http_request"]);
  });
});
