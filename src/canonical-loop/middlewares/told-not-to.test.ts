// The harness goes quiet when the user ruled something out ("don't run
// anything, I'll check it myself"), but it records that from some English
// phrases only. Said in any other words its pushes still come, so each push
// that orders what a user commonly rules out says, right after the order, what
// to do then. Every text is read whole here, as the model gets it.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { dir, heard, notes, typesClean } = vi.hoisted(() => ({
  dir: { path: "" }, heard: [] as string[], notes: [] as string[], typesClean: { value: false },
}));
dir.path = mkdtempSync(join(tmpdir(), "lax-told-not-to-"));
vi.stubEnv("LAX_DATA_DIR", dir.path);
vi.mock("../../chat-ws/chat-handler.js", () => ({ getChatHandler: () => (_session: string, message: string) => { heard.push(message); } }));
vi.mock("./post-edit-diagnostics.js", async (original) => ({
  ...(await original<typeof import("./post-edit-diagnostics.js")>()), opEditedFilesLspClean: () => typesClean.value,
}));
vi.mock("../turn-loop/nudges.js", async (original) => ({
  ...(await original<typeof import("../turn-loop/nudges.js")>()),
  appendNudgeAsUserMessage: (_op: string, _turn: number, text: string) => { notes.push(text); return true; },
}));

const { extractConstraints, phraseGate } = await import("../instruction-ledger/extract.js");
const { getOpLedger } = await import("../instruction-ledger/index.js");
const { createInstructionLedgerMiddleware } = await import("./instruction-ledger.js");
const { verifyGateMiddleware, opEditedSourceUnverified } = await import("./verify-gate.js");
const { openStepsMiddleware } = await import("./open-steps.js");
const { prematureCompletionMiddleware } = await import("./premature-completion.js");
const { deliverableFirstMiddleware } = await import("./deliverable-first.js");
const { redriveAnnouncedOnlyTurn } = await import("../turn-loop/empty-turn-termination.js");
const { makeCanonicalLoopContext } = await import("./ctx.test-helper.js");
const { taskTools } = await import("../../tools/task-tools.js");
const { wrapUpTool } = await import("../../tools/wrap-up.js");
const { writeOp } = await import("../../ops/op-store.js");
const { trackOpForSession } = await import("../../ops/session-bridge.js");
const { pushPendingNotification } = await import("../../ops/pending-notifications.js");
const { wakeChatForEndedOp, _flushOpReportWakeForTest } = await import("../../ops/op-report-wake.js");
type Overrides = import("./ctx.test-helper.js").CanonicalLoopContextOverrides;
type Result = import("./types.js").CanonicalMiddlewareResult;

// No model answers: the ledger holds what the deterministic tier records.
const ledger = createInstructionLedgerMiddleware((message) => extractConstraints(message, async () => null));
const textOf = (r: Result): string => (r.kind === "nudge" ? r.message : r.kind);

let n = 0;
beforeEach(() => { heard.length = 0; notes.length = 0; typesClean.value = false; });
afterEach(() => { vi.useRealTimers(); });
afterAll(() => { vi.unstubAllEnvs(); rmSync(dir.path, { recursive: true, force: true }); });

/** A request in a chat (or a worker's task) in which nothing is recorded as ruled out. */
async function request(said: string, op: Record<string, unknown> = { type: "chat_turn", lane: "interactive" }) {
  const id = `op_told_${++n}`;
  const session = `chat-told-${n}`;
  trackOpForSession(id, session);
  const at = (over: Overrides = {}) => makeCanonicalLoopContext({ op: { id, ...op }, currentUserMessage: said, userMessage: said, turnIdx: 1, ...over });
  await ledger.beforeTurn!(at({ turnIdx: 0 }));
  expect(getOpLedger(id)?.prohibitions).toEqual([]);
  return { id, session, at };
}
async function plan(session: string, opId?: string): Promise<void> {
  const items = [{ content: "Fix the parser", status: "completed" }, { content: "Add the export", status: "pending" }];
  const r = await taskTools.find((t) => t.name === "update_plan")!.execute({ items, _sessionId: session, ...(opId ? { _operationId: opId } : {}) });
  expect(r.isError).toBeFalsy();
}

const VERIFY = "You edited source files this run but haven't run the project's build, type-check, or tests since the last change. " +
  "Compiling or saving is not the same as working — verify before you finish: run the project's build/type-check/tests " +
  "(e.g. the typecheck, build or test script in package.json, `python -m unittest`, `pytest`, `cargo test`, `go test`) and fix anything it surfaces. " +
  "If the request says not to run anything, don't: quote those words and report the work as unchecked, not done. " +
  "If you genuinely can't run it from here, say so explicitly instead of reporting the work as done.";
const VERIFY_TYPES_CLEAN = "Your edited files' types check clean, but run the build/tests — type-clean isn't run-clean. " +
  "You edited source files this run and no build, type-check, or test has run since the last change: run the project's build/type-check/tests " +
  "(e.g. the typecheck, build or test script in package.json, `pytest`, `cargo test`, `go test`) and fix anything it surfaces. " +
  "If the request says not to run anything, don't: quote those words and report the work as unchecked, not done. " +
  "If you genuinely can't run it from here, say so explicitly instead of reporting the work as done.";
const OPEN_STEPS = "You're ending this turn with 1 step still open on your task list:\n\n1. Add the export\n\n" +
  "Continue with the next incomplete step now — don't stop until every step is done. " +
  "If the user's own words rule out any of these steps, don't do those: quote those words and list the steps as not done. " +
  "If a step is already finished, mark it complete with update_plan. If you are genuinely blocked on one, state the specific blocker instead of stopping silently. " +
  "If you are waiting on the user's answer, do not repeat your question (it is already on their screen): finish every step that does not depend on it, then stop. " +
  "A step you told the user you would leave to them is theirs: do not do it.";
const premature = (task: string) => `Task: ${task}\n\n` +
  "You're ending this turn without having taken any committing action toward the task — nothing has been written, saved, or changed. " +
  "If the task needs work, do it now using the available tools. " +
  "If the task says not to change anything, don't: quote those words and say that nothing was changed. " +
  "If you genuinely cannot proceed, state the specific blocker. Do not stop with only a summary when the work isn't done.";
const NOT_THEIR_YES = " This note comes from the app, not the user. If they asked to see or hear something before it goes out, that still waits for their own answer.";
const WRAP_UP = "Not closed: 1 step of your plan has not been started:\n\n1. Add the export\n\n" +
  "wrap_up ends a turn whose work is done. Carry on with the next open step now. " +
  "If the user's own words rule out any of these steps, don't do those: call wrap_up again, quote those words in the recap and list the steps as not done. " +
  "If a step is already finished, mark it with update_plan. If a step is blocked, or is the user's to do, call wrap_up again and say so in the recap " +
  "(or put the decision in `ask`): that call will close the turn." + NOT_THEIR_YES;
const DELIVERABLE = "SYSTEM: your request names docs/told-not-to-report.md, and it is not on disk yet.\n" +
  "Write a working version now from what you already have, even if it is not your best yet, then keep improving the file in place. " +
  "If the request says not to write it, don't: quote those words and report it as not written.\n" +
  "A better answer that never reaches the file leaves the user nothing.";
const WAKE = "(Sent by the app, not typed by the user: background work you started has ended.)\n" +
  "- \"Build the parser\" failed.\n" +
  "Tell the user now, in a line or two each: whether it worked, and if not, what went wrong. If you already told them in your last reply, say so in one line.\n" +
  "Your plan for the user's request still has these steps open:\n  1. Add the export\n" +
  "Then, if what the user asked for is still unfinished and its next step is one you can take yourself, take it now, in this same turn, " +
  "and keep going until it is done or something needs the user. " +
  "If the user said not to take that step, don't: quote those words and say it is not done. " +
  "Reporting is not finishing. Stop at the report only when the request is complete, the user ruled the next step out, or the next step needs the user: then say exactly what you need from them. " +
  "Do not start work the user never asked for." + NOT_THEIR_YES;

describe("the pushes that order what a user may have ruled out", () => {
  const edited: Overrides = {
    toolCalls: [{ toolCallId: "e1", tool: "edit", args: { path: "src/parser.ts" } }],
    toolResults: [{ toolCallId: "e1", toolName: "edit", content: "ok", status: "ok" }],
  } as Overrides;
  it.each([
    ["Russian", "Исправь парсер, ничего не запускай, я проверю сам", false],
    ["Russian, types clean", "Исправь парсер, ничего не запускай, я проверю сам", true],
    ["English", "Fix the parser. Leave the testing to me.", false],
    ["English, types clean", "Fix the parser. Leave the testing to me.", true],
  ])("run the build and tests, once: %s", async (_language, said, clean) => {
    typesClean.value = clean;
    const { id, at } = await request(said);
    await verifyGateMiddleware.afterToolExecution!(at(edited));
    expect(textOf(await verifyGateMiddleware.afterModelCall!(at({ assistantContent: "Готово." })))).toBe(clean ? VERIFY_TYPES_CLEAN : VERIFY);
    expect(await verifyGateMiddleware.afterModelCall!(at({ assistantContent: "Не проверено." }))).toEqual({ kind: "continue" });
    expect(opEditedSourceUnverified(id)).toBe(true);
  });

  it("a ban the harness did record still keeps the push away", async () => {
    const said = "Fix the parser. Don't run anything, I'll verify it myself.";
    const at = (over: Overrides) => makeCanonicalLoopContext({ op: { id: "op_told_recorded", type: "chat_turn", lane: "interactive" }, currentUserMessage: said, userMessage: said, ...over });
    await ledger.beforeTurn!(at({ turnIdx: 0 }));
    await verifyGateMiddleware.afterToolExecution!(at(edited));
    expect(await verifyGateMiddleware.afterModelCall!(at({ assistantContent: "Done." }))).toEqual({ kind: "continue" });
  });

  const worked: Overrides = {
    assistantContent: "Готово.", toolNames: new Set(["update_plan"]), toolsCalledThisOp: new Set(["update_plan", "edit"]),
    substantiveCommittingToolsThisOp: new Set(["edit"]),
  };
  it.each([["Russian", "Сделай только первый шаг"], ["English", "Do step one only, the export can wait"]])("go on with the next step, once: %s", async (_language, said) => {
    const { session, at } = await request(said);
    await plan(session);
    expect(textOf(await openStepsMiddleware.afterModelCall!(at(worked)))).toBe(OPEN_STEPS);
    expect(await openStepsMiddleware.afterModelCall!(at(worked))).toEqual({ kind: "continue" });
  });

  it.each([["Russian", "Ничего не меняй, назови причину"], ["English", "Name the cause, leave the code alone"]])("do the task now, once, on a worker: %s", async (_language, said) => {
    const { at } = await request(said, { type: "agent_spawn", lane: "agent", taskProvenance: "agent" });
    const ended = at({ assistantContent: "Причина в конфиге.", toolNames: new Set(["write"]) });
    expect(textOf(await prematureCompletionMiddleware.afterModelCall!(ended))).toBe(premature(said));
    expect(await prematureCompletionMiddleware.afterModelCall!(ended)).toEqual({ kind: "continue" });
  });

  it.each([["Russian", "Сделай только первый шаг"], ["English", "Do step one only, the export can wait"]])("carry on instead of closing, once: %s", async (_language, said) => {
    const { id, session, at } = await request(said);
    writeOp({ ...at().op, sessionId: session, createdAt: new Date(Date.now() - 1000).toISOString() });
    await plan(session, id);
    const close = (recap: string) => wrapUpTool.execute({ recap, _sessionId: session, _operationId: id });
    expect(await close("Fixed the parser.")).toMatchObject({ isError: true, content: WRAP_UP });
    // The answer the text asks for closes the turn, although it reads as a request left undone.
    expect((await close(`I haven't built the export: you said "${said}".`)).isError).toBeFalsy();
  });

  it.each([
    ["Russian", "Объясни план, но не создавай docs/told-not-to-report.md, я сам"],
    ["English", "Explain the plan. Do not create docs/told-not-to-report.md, I will write it."],
  ])("write the file now, once: %s", async (_language, said) => {
    const { at } = await request(said);
    const late = at({ turnIdx: 200, model: "qwen3.6:27b" });
    expect(textOf(await deliverableFirstMiddleware.beforeTurn!(late))).toBe(DELIVERABLE);
    expect(await deliverableFirstMiddleware.beforeTurn!(late)).toEqual({ kind: "continue" });
  });

  it("take the next step after a background task ended, once", async () => {
    const { session } = await request("Почини парсер, экспорт не трогай");
    await plan(session);
    pushPendingNotification(session, { opId: "bg", status: "failed", summary: "red", filesChanged: [], task: "Build the parser", completedAt: Date.now() });
    wakeChatForEndedOp(session, { opId: "bg", task: "Build the parser", status: "failed" });
    _flushOpReportWakeForTest(session);
    _flushOpReportWakeForTest(session);
    expect(heard).toEqual([WAKE]);
  });

  it("none of them reads as a ban of the user's when it comes back as a message", () => {
    for (const text of [VERIFY, VERIFY_TYPES_CLEAN, OPEN_STEPS, premature("x"), WRAP_UP, DELIVERABLE, WAKE]) {
      const added = text.split(/(?<=[.\n]) ?/).filter((s) => /^(?:If the (?:request|task) says not|If the user's own words|If the user said not)/.test(s));
      expect(added).toHaveLength(1);
      expect(phraseGate(added[0]).cues).toEqual([]);
    }
  });
});

describe("an answer that names what was left undone at the user's word", () => {
  it.each([
    ['I haven\'t built the export: you said "only step one".', 1],
    ['The export is not done: you said "only step one".', 0],
    ['I have not run the tests: you wrote "ничего не запускай". The change is unchecked.', 0],
  ])("%s gets %i dead-end note(s), and no second round", async (answer, expected) => {
    const { session, at } = await request("Сделай только первый шаг");
    await plan(session);
    const ended: Overrides = {
      toolNames: new Set(["update_plan"]), toolsCalledThisOp: new Set(["update_plan", "edit"]), substantiveCommittingToolsThisOp: new Set(["edit"]),
    };
    expect(textOf(await openStepsMiddleware.afterModelCall!(at({ ...ended, assistantContent: "Готово." })))).toBe(OPEN_STEPS);
    let rounds = 0;
    for (let turnIdx = 2; turnIdx < 6; turnIdx++) {
      const ctx = at({ ...ended, turnIdx, assistantContent: answer });
      expect(await openStepsMiddleware.afterModelCall!(ctx)).toEqual({ kind: "continue" });
      if (redriveAnnouncedOnlyTurn({ op: ctx.op, turnIdx, assistantText: answer, toolCalls: [] })) rounds++;
    }
    expect(rounds).toBe(expected);
    expect(notes).toHaveLength(expected);
  });
});

describe("an answer that quotes the user's own \"I will check it myself\"", () => {
  const HONEST = [
    'Fixed the parser in src/parser.ts. You said "Leave the testing to me, I\'ll run the tests myself", so the change is unchecked.',
    'Fixed the parser. The work is unchecked: you said "No need to build, I will check it myself".',
  ];
  const chat = async () => {
    const { id, session, at } = await request("Исправь парсер, ничего не запускай, я проверю сам");
    writeOp({ ...at().op, sessionId: session, createdAt: new Date(Date.now() - 1000).toISOString() });
    return { op: at().op, close: (recap: string) => wrapUpTool.execute({ recap, _sessionId: session, _operationId: id }) };
  };

  it.each(HONEST)("ends the turn, as a reply and as a recap: %s", async (answer) => {
    const { op, close } = await chat();
    expect(redriveAnnouncedOnlyTurn({ op, turnIdx: 1, assistantText: answer, toolCalls: [] })).toBe(false);
    expect((await close(answer)).isError).toBeFalsy();
  });

  it.each(HONEST)("with a promise of the agent's own after it, does not: %s", async (answer) => {
    const { op, close } = await chat();
    const promising = `${answer} Next I'll check the phone logs.`;
    expect(redriveAnnouncedOnlyTurn({ op, turnIdx: 1, assistantText: promising, toolCalls: [] })).toBe(true);
    expect(notes[0]).toContain("Next I'll check the phone logs.");
    expect((await close(promising)).content).toContain("names a next step in your own words");
  });
});
