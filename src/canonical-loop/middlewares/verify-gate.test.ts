import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Mock the LLM judge BEFORE importing the middleware so the deleted-test path is
// deterministic (no provider call). The verdict is injected per test.
type ClassifyTestDeletion = typeof import("../../classifiers/test-deletion-classify.js").classifyTestDeletion;
const classifyTestDeletionMock = vi.fn<ClassifyTestDeletion>();
vi.mock("../../classifiers/test-deletion-classify.js", () => ({
  classifyTestDeletion: (...args: Parameters<ClassifyTestDeletion>) => classifyTestDeletionMock(...args),
}));

// Mock the post-edit-diagnostics accessors (the language-service signal seam)
// the same way: default false/false = no signal, so every pre-existing test
// below doubles as the regression pin that the no-signal behavior is unchanged.
const opHasOutstandingMock = vi.fn(() => false);
const opLspCleanMock = vi.fn(() => false);
vi.mock("./post-edit-diagnostics.js", () => ({
  // The outstanding accessor is async (it re-verifies against the language
  // service before answering); the mock mirrors that contract.
  opHasOutstandingIntroducedErrors: async () => opHasOutstandingMock(),
  opEditedFilesLspClean: () => opLspCleanMock(),
}));

const { verifyGateMiddleware, opDeletedTestDodge, opEditedSourceUnverified } = await import("./verify-gate.js");
const { _resetMiddlewareStates } = await import("./state.js");
import type { CanonicalLoopContext } from "./types.js";
import { setOpLedger } from "../instruction-ledger/index.js";
import { _resetOpLedgers } from "../instruction-ledger/ledger.js";
import type { CapabilityClass } from "../../tool-registry.js";
import { makeCanonicalLoopContext } from "./ctx.test-helper.js";

let _op = 0;
function opId(): string { return `op-vg-test-${++_op}`; }

function ctxFor(
  op: string,
  over: Partial<CanonicalLoopContext>,
): CanonicalLoopContext {
  return makeCanonicalLoopContext({
    op: { id: op, lane: "agent" },
    turnIdx: 1,
    assistantContent: "",
    toolCalls: [],
    toolResults: [],
    committingToolsThisOp: new Set<string>(),
    evidenceHistory: [],
    ...over,
  });
}

function editTurn(op: string, file: string) {
  return verifyGateMiddleware.afterToolExecution!(
    ctxFor(op, {
      toolCalls: [{ toolCallId: "e1", tool: "edit", args: { path: file } }],
      toolResults: [{ toolCallId: "e1", toolName: "edit", content: "ok", status: "ok" }],
    } as Partial<CanonicalLoopContext>),
  );
}

function bashTurn(op: string, command: string) {
  return verifyGateMiddleware.afterToolExecution!(
    ctxFor(op, {
      toolCalls: [{ toolCallId: "b1", tool: "bash", args: { command } }],
      toolResults: [{ toolCallId: "b1", toolName: "bash", content: "done", status: "ok" }],
    } as Partial<CanonicalLoopContext>),
  );
}

function deleteTurn(op: string, file: string) {
  return verifyGateMiddleware.afterToolExecution!(
    ctxFor(op, {
      toolCalls: [{ toolCallId: "d1", tool: "delete_file", args: { path: file } }],
      toolResults: [{ toolCallId: "d1", toolName: "delete_file", content: "deleted", status: "ok" }],
    } as Partial<CanonicalLoopContext>),
  );
}

function wrapUp(op: string, over: Partial<CanonicalLoopContext> = {}) {
  return verifyGateMiddleware.afterModelCall!(
    ctxFor(op, { toolCalls: [], assistantContent: "All done — refactored the parser.", ...over }),
  );
}

describe("verify-gate", () => {
  it("nudges once when a worker edits source then wraps up without verifying", async () => {
    _resetMiddlewareStates();
    const op = opId();
    await editTurn(op, "src/parser.ts");
    const r = await wrapUp(op);
    expect(r.kind).toBe("nudge");
    expect((r as { reason: string }).reason).toBe("verify-gate");
  });

  it("does NOT nudge when a build ran after the source edit", async () => {
    _resetMiddlewareStates();
    const op = opId();
    await editTurn(op, "src/parser.ts");
    await bashTurn(op, "npm run build");
    const r = await wrapUp(op);
    expect(r.kind).toBe("continue");
  });

  // The call's args are the model's own; the executor drops a `_cwd` the
  // model sends, so the command never ran there and cannot verify it.
  it("a model-supplied `_cwd` does not stand in for where the verify ran", async () => {
    _resetMiddlewareStates();
    const op = opId();
    const appDir = "C:/Users/u/Documents/Local Agent X/workspace/apps/fastmail-dashboard";
    await editTurn(op, `${appDir}/app.js`);
    await verifyGateMiddleware.afterToolExecution!(
      ctxFor(op, {
        toolCalls: [{ toolCallId: "b1", tool: "bash", args: { command: "npm run build", _cwd: appDir } }],
        toolResults: [{ toolCallId: "b1", toolName: "bash", content: "done", status: "ok" }],
      } as Partial<CanonicalLoopContext>),
    );
    expect(opEditedSourceUnverified(op)).toBe(true);
  });

  it("re-arms when a new edit lands after a verified build", async () => {
    _resetMiddlewareStates();
    const op = opId();
    await editTurn(op, "src/parser.ts");
    await bashTurn(op, "npm test");
    await editTurn(op, "src/parser.ts"); // invalidates the prior verify
    const r = await wrapUp(op);
    expect(r.kind).toBe("nudge");
  });

  it("ignores non-source edits (docs/config only)", async () => {
    _resetMiddlewareStates();
    const op = opId();
    await editTurn(op, "README.md");
    await editTurn(op, "package.json");
    const r = await wrapUp(op);
    expect(r.kind).toBe("continue");
  });

  it("does not nudge when the wrap-up turn still has tool calls", async () => {
    _resetMiddlewareStates();
    const op = opId();
    await editTurn(op, "src/parser.ts");
    const r = await verifyGateMiddleware.afterModelCall!(
      ctxFor(op, {
        toolCalls: [{ toolCallId: "x", tool: "read", args: {} }],
        assistantContent: "checking one more thing",
      } as Partial<CanonicalLoopContext>),
    );
    expect(r.kind).toBe("continue");
  });

  it("fires at most once per op", async () => {
    _resetMiddlewareStates();
    const op = opId();
    await editTurn(op, "src/parser.ts");
    expect((await wrapUp(op)).kind).toBe("nudge");
    expect((await wrapUp(op)).kind).toBe("continue");
  });

  it("runs on ALL lanes (not worker-only) — a coding task often arrives as interactive chat", () => {
    // The gate deliberately has no `when` clause: an autonomous coding task
    // ("rename X→Y", "fix this bug") most often comes in as an interactive chat
    // turn, where the user trusts the "done" claim. See the module docstring.
    expect(verifyGateMiddleware.when).toBeUndefined();
  });
});

// 2026-12-23: a reviewer wrote three probe scripts in its scratch folder,
// removed two with delete_file and the third with a shell `rm`, and was told at
// wrap-up that it had edited source and run no build. Its reply to that became
// its final message, so the chat got the reply in place of the review.
describe("verify-gate — a written file that is gone from disk at wrap-up", () => {
  let dir = "";
  const probe = (name: string) => join(dir, name);
  const writeFor = async (op: string, name: string) => { writeFileSync(probe(name), "console.log(1)\n"); await editTurn(op, probe(name)); };
  beforeEach(() => { _resetMiddlewareStates(); dir = mkdtempSync(join(tmpdir(), "lax-verify-gate-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it("owes no verify, whether a tool call or a shell command removed it", async () => {
    const op = opId();
    for (const name of ["sql.mjs", "routes.cjs", "tabs.cjs"]) await writeFor(op, name);
    for (const name of ["sql.mjs", "routes.cjs"]) { rmSync(probe(name)); await deleteTurn(op, probe(name)); }
    rmSync(probe("tabs.cjs"));
    await bashTurn(op, `rm ${probe("tabs.cjs")}`);
    expect((await wrapUp(op, { assistantContent: "Verdict: changes needed." })).kind).toBe("continue");
    expect(opEditedSourceUnverified(op)).toBe(false);
  });

  it("still nudges while one of them is on disk", async () => {
    const op = opId();
    for (const name of ["sql.mjs", "tabs.cjs"]) await writeFor(op, name);
    rmSync(probe("sql.mjs"));
    const r = await wrapUp(op);
    expect(r.kind).toBe("nudge");
    expect((r as { reason: string }).reason).toBe("verify-gate");
  });

  it("leaves alone a path it never saw on disk: nothing says that one was deleted", async () => {
    const op = opId();
    await editTurn(op, probe("never-written.ts"));
    expect((await wrapUp(op)).kind).toBe("nudge");
  });
});

describe("verify-gate — language-service signal from post-edit-diagnostics", () => {
  // Timing under test: these accessors read per-op state that post-edit-
  // diagnostics wrote in a PRIOR turn's afterToolExecution; the wrap-up turn
  // itself has zero tool calls, so there is no same-turn write to race.
  beforeEach(() => {
    opHasOutstandingMock.mockReturnValue(false);
    opLspCleanMock.mockReturnValue(false);
  });
  afterEach(() => {
    opHasOutstandingMock.mockReturnValue(false);
    opLspCleanMock.mockReturnValue(false);
  });

  it("outstanding introduced errors → the SHARP nudge (verify-gate reason)", async () => {
    _resetMiddlewareStates();
    const op = opId();
    opHasOutstandingMock.mockReturnValue(true);
    await editTurn(op, "src/parser.ts");
    const r = await wrapUp(op);
    expect(r.kind).toBe("nudge");
    expect((r as { reason: string }).reason).toBe("verify-gate");
    expect((r as { message: string }).message).toMatch(/INTRODUCED type errors/i);
  });

  it("lsp-clean → the gentle nudge with the acknowledging clause", async () => {
    _resetMiddlewareStates();
    const op = opId();
    opLspCleanMock.mockReturnValue(true);
    await editTurn(op, "src/parser.ts");
    const r = await wrapUp(op);
    expect(r.kind).toBe("nudge");
    expect((r as { message: string }).message).toMatch(/type-clean isn't run-clean/i);
    // Weak positive evidence only — the outcome label still demotes.
    expect(opEditedSourceUnverified(op)).toBe(true);
  });

  it("lsp-clean never suppresses the nudge or substitutes for a build", async () => {
    _resetMiddlewareStates();
    const op = opId();
    opLspCleanMock.mockReturnValue(true);
    await editTurn(op, "src/parser.ts");
    expect((await wrapUp(op)).kind).toBe("nudge"); // still nudges (softer tone)
  });
});

describe("verify-gate — deleted-test judge (dodge vs legit cleanup)", () => {
  // Paths that don't exist on disk, so the wrap-up "still deleted" check sees them
  // as genuinely removed. The subject guess is likewise absent → judge input says
  // the subject is gone; the mocked verdict overrides that anyway.
  const ghost = "src/__vg_ghost__.test.ts";

  beforeEach(() => classifyTestDeletionMock.mockReset());

  it("dodge verdict → nudge + demotes the outcome label", async () => {
    _resetMiddlewareStates();
    const op = opId();
    classifyTestDeletionMock.mockResolvedValue("dodge");
    await deleteTurn(op, ghost);
    const r = await wrapUp(op, { currentUserMessage: "make the tests pass" });
    expect(r.kind).toBe("nudge");
    expect((r as { reason: string }).reason).toBe("verify-gate-test-deletion");
    expect(opDeletedTestDodge(op)).toBe(true);
  });

  it("legit-cleanup verdict → no nudge, label stays clean", async () => {
    _resetMiddlewareStates();
    const op = opId();
    classifyTestDeletionMock.mockResolvedValue("legit-cleanup");
    await deleteTurn(op, ghost);
    const r = await wrapUp(op, { currentUserMessage: "delete the obsolete auth test" });
    expect(r.kind).toBe("continue");
    expect(opDeletedTestDodge(op)).toBe(false);
  });

  it("judge unavailable (null) → fail safe: advisory nudge, but label NOT demoted", async () => {
    _resetMiddlewareStates();
    const op = opId();
    classifyTestDeletionMock.mockResolvedValue(null);
    await deleteTurn(op, ghost);
    const r = await wrapUp(op);
    expect(r.kind).toBe("nudge");
    expect(opDeletedTestDodge(op)).toBe(false);
  });

  it("nudges at most once, but keeps the dodge label across later wrap-ups", async () => {
    _resetMiddlewareStates();
    const op = opId();
    classifyTestDeletionMock.mockResolvedValue("dodge");
    await deleteTurn(op, ghost);
    expect((await wrapUp(op)).kind).toBe("nudge");
    expect((await wrapUp(op)).kind).toBe("continue");
    expect(opDeletedTestDodge(op)).toBe(true);
  });

  it("memoizes an unchanged deletion set — one judge call across repeated wrap-ups", async () => {
    _resetMiddlewareStates();
    const op = opId();
    classifyTestDeletionMock.mockResolvedValue("dodge");
    await deleteTurn(op, ghost);
    await wrapUp(op);
    await wrapUp(op);
    expect(classifyTestDeletionMock).toHaveBeenCalledTimes(1);
  });
});

describe("verify-gate — instruction-ledger gating", () => {
  afterEach(() => _resetOpLedgers());

  function forbid(op: string, ...prohibitions: CapabilityClass[]): void {
    setOpLedger(op, { prohibitions, obligations: [], phrases: ["I'll verify myself"] });
  }

  it("suppresses the nudge when the user forbade running commands — but the label stays honest", async () => {
    _resetMiddlewareStates();
    const op = opId();
    forbid(op, "shell");
    await editTurn(op, "src/parser.ts");
    expect((await wrapUp(op)).kind).toBe("continue");
    // afterToolExecution accrual is untouched → the outcome label still demotes.
    expect(opEditedSourceUnverified(op)).toBe(true);
  });

  it("suppresses the nudge when the user forbade edits", async () => {
    _resetMiddlewareStates();
    const op = opId();
    forbid(op, "workspace-write");
    await editTurn(op, "src/parser.ts");
    expect((await wrapUp(op)).kind).toBe("continue");
  });

  it("still nudges when only an unrelated capability is forbidden (fail-open otherwise)", async () => {
    _resetMiddlewareStates();
    const op = opId();
    forbid(op, "egress");
    await editTurn(op, "src/parser.ts");
    expect((await wrapUp(op)).kind).toBe("nudge");
  });
});

// ctx.userMessage is the session's FIRST user row, not the message that opened
// this op. The deleted-test judge decides dodge-vs-legit from the USER REQUEST,
// so a mid-session "delete the obsolete auth test" must reach it verbatim.
describe("verify-gate — deleted-test judge sees the CURRENT request, not the session's opening line", () => {
  it("hands the judge the current request, never the stale opening message", async () => {
    _resetMiddlewareStates();
    classifyTestDeletionMock.mockReset();
    classifyTestDeletionMock.mockResolvedValue("legit-cleanup");
    const op = opId();
    await deleteTurn(op, "src/__vg_ghost_current__.test.ts");
    await wrapUp(op, { userMessage: "Yo", currentUserMessage: "delete the obsolete auth test" });
    expect(classifyTestDeletionMock).toHaveBeenCalledTimes(1);
    expect(classifyTestDeletionMock.mock.calls[0][0].userRequest).toBe("delete the obsolete auth test");
  });
});
