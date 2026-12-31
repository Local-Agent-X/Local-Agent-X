// The checks around a turn's calls look at the files the calls change, before the
// calls are judged and after they were refused: never at one on another computer.
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { countPipeOpens, type PipeCounter } from "../../tool-execution/pipe-counter.test-helper.js";
import { cagedGit } from "../turn-loop/diff-evidence.js";
import { workRootGitLine } from "../turn-loop/work-root-git.js";
import { orphanedModulesMiddleware } from "./orphaned-modules.js";
import { postEditDiagnosticsMiddleware } from "./post-edit-diagnostics.js";
import type { CanonicalLoopContext } from "./types.js";
import { opEditedSourcePaths, verifyGateMiddleware } from "./verify-gate.js";

describe.runIf(process.platform === "win32")("a changed file on another computer", () => {
  // The name ends like source code, so the checks that read an edited file look at it too.
  const NAME = `lax-far-checks-${process.pid}.ts`, FAR = `//localhost/pipe/${NAME}`;
  const GIT_FOLDER = `lax-far-checks-git-${process.pid}`;
  let pipe: PipeCounter;
  beforeAll(async () => { pipe = await countPipeOpens(NAME, GIT_FOLDER); });
  afterAll(() => pipe.stop());

  it("is not looked at, before the calls run or after they were refused", async () => {
    expect(await pipe.opensDuring(() => { try { statSync(FAR); } catch { /* the pipe hangs up */ } })).toBeGreaterThan(0);
    const op = { id: `op-far-${process.pid}`, sessionId: "far-checks" };
    const toolCalls = ["write", "edit", "delete_file"].map((tool, i) => ({ toolCallId: `t${i}`, tool, args: { path: FAR } }));
    const toolResults = toolCalls.map(({ toolCallId }) => ({ toolCallId, content: "refused", status: "blocked" }));
    const ctx = { op, toolCalls, toolResults, currentUserMessage: "" } as unknown as CanonicalLoopContext;
    expect(await pipe.opensDuring(async () => {
      for (const one of [orphanedModulesMiddleware, postEditDiagnosticsMiddleware]) await one.afterModelCall!(ctx);
      for (const one of [verifyGateMiddleware, postEditDiagnosticsMiddleware]) await one.afterToolExecution!(ctx);
    })).toBe(0);
    expect(opEditedSourcePaths(op.id)).toEqual([]);
  });

  it("is not reached by the git behind the status line and the audits' diffs", async () => {
    const root = mkdtempSync(join(tmpdir(), "lax-far-status-"));
    try {
      mkdirSync(join(root, "repo"));
      writeFileSync(join(root, "repo/.git"), `gitdir: //localhost/pipe/${GIT_FOLDER}\n`);
      expect(await pipe.opensDuring(async () => {
        expect(await workRootGitLine(join(root, "repo"))).toBeNull();
        expect(await cagedGit(["diff", "HEAD"], join(root, "repo"), 10_000)).toBeNull();
      })).toBe(0);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
