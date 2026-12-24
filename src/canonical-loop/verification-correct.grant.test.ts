/**
 * What a correction op may write: the folder of the deliverable it was started
 * to correct, for that op alone. The security layer is the real one, which is
 * why this is not in verification-correct.test.ts (that file replaces the
 * security module for all its cases); only the runtime it is handed to records
 * instead of running.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Op } from "../ops/types.js";
import type { SecurityLayer } from "../security/index.js";

const previousDataDir = process.env.LAX_DATA_DIR;
const dataDir = mkdtempSync(join(tmpdir(), "lax-correct-grant-data-"));
process.env.LAX_DATA_DIR = dataDir;
// The user's own setting, read by the product: files outside the workspace are closed.
writeFileSync(join(dataDir, "security.json"), JSON.stringify({ fileAccessMode: "workspace" }));

const outside = mkdtempSync(join(tmpdir(), "lax-correct-grant-files-"));
const reportFolder = join(outside, "report");
const deliverable = join(reportFolder, "sheet.md");

const h = vi.hoisted(() => ({
  target: undefined as undefined | { deliverables: string[]; parentOp: Op },
  configured: [] as Array<{ op: Op; sessionId: string; security: SecurityLayer }>,
}));
vi.mock("./verification-submit.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./verification-submit.js")>()),
  verificationTargetOf: () => h.target,
}));
vi.mock("./worker-op-runtime.js", () => ({
  configureWorkerOpRuntime: vi.fn(async (op: Op, sessionId: string, options: { security: SecurityLayer }) => {
    h.configured.push({ op, sessionId, security: options.security });
  }),
  armWorkerOpDeadline: vi.fn(),
}));
vi.mock("./index.js", () => ({ canonicalLoopEntry: vi.fn() }));
vi.mock("../ops/session-bridge.js", () => ({ trackOpForSession: vi.fn() }));
vi.mock("../ops/tools/delegated-toolset.js", () => ({ delegatedToolsetForOp: () => [] }));

const { attemptDeliverableCorrection } = await import("./verification-correct.js");

const OUTSIDE_WORKSPACE = "outside workspace directory";

afterAll(() => {
  if (previousDataDir === undefined) delete process.env.LAX_DATA_DIR;
  else process.env.LAX_DATA_DIR = previousDataDir;
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

beforeEach(() => {
  h.configured.length = 0;
  mkdirSync(reportFolder, { recursive: true });
  writeFileSync(deliverable, "Infineon share: 41%\n");
  h.target = { deliverables: [deliverable], parentOp: { id: "op_parent_1", type: "freeform", task: "build the GaN market sheet" } as Op };
});

/** Submit a correction the product's way; what its runtime was configured with. */
async function submittedCorrection() {
  const submitted = await attemptDeliverableCorrection({
    verificationOpId: "op_verify_1", sessionId: "sess", verdictText: "VERDICT: DISCREPANCIES", mismatched: 1, checked: 1,
  });
  expect(submitted).toBe(true);
  expect(h.configured).toHaveLength(1);
  return h.configured[0];
}

function fileCall(security: SecurityLayer, toolName: "read" | "write" | "edit", path: string, sessionId: string) {
  return security.evaluate({ toolName, args: { path }, sessionId, callContext: "delegated" });
}

describe("the files a correction op may change, with file access in workspace mode", () => {
  it("may read, edit and write the deliverable outside the workspace, and files beside it", async () => {
    const { security, sessionId } = await submittedCorrection();
    expect(security.fileAccessMode).toBe("workspace");
    for (const toolName of ["read", "edit", "write"] as const) {
      expect(fileCall(security, toolName, deliverable, sessionId), toolName).toMatchObject({ allowed: true });
    }
    expect(fileCall(security, "write", join(reportFolder, "notes.md"), sessionId)).toMatchObject({ allowed: true });
  });

  it.each([
    ["the folder above", join(outside, "notes.md")],
    ["another folder whose name starts the same", join(outside, "report-old", "sheet.md")],
  ])("may not write in %s", async (_where, path) => {
    const { security, sessionId } = await submittedCorrection();
    const decision = fileCall(security, "write", path, sessionId);
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toContain(OUTSIDE_WORKSPACE);
  });

  it("gives the deliverable's folder to no other session, the chat that owns it included", async () => {
    const { op, security } = await submittedCorrection();
    for (const other of ["op_correct_other", op.sessionId!]) {
      const decision = fileCall(security, "write", deliverable, other);
      expect(decision.allowed, other).toBe(false);
      expect(decision.reason).toContain(OUTSIDE_WORKSPACE);
    }
  });
});
