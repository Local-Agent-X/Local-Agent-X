// The checks around a turn's calls look at the files the calls change, before the
// calls are judged and after they were refused: never at one on another computer.
import { statSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { countPipeOpens, type PipeCounter } from "../../tool-execution/pipe-counter.test-helper.js";
import { orphanedModulesMiddleware } from "./orphaned-modules.js";
import { postEditDiagnosticsMiddleware } from "./post-edit-diagnostics.js";
import type { CanonicalLoopContext } from "./types.js";
import { opEditedSourcePaths, verifyGateMiddleware } from "./verify-gate.js";

describe.runIf(process.platform === "win32")("a changed file on another computer", () => {
  // The name ends like source code, so the checks that read an edited file look at it too.
  const NAME = `lax-far-checks-${process.pid}.ts`, FAR = `//localhost/pipe/${NAME}`;
  let pipe: PipeCounter;
  beforeAll(async () => { pipe = await countPipeOpens(NAME); });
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
});
