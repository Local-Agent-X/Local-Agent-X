// A message the gate's English lists cannot read is not taken for a question:
// the call it asked for runs, and the first result that could have changed
// something carries a note. Through the one real entry (executeToolCalls).
// "Можешь отправить письмо?" had the work it asked for refused.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SecurityLayer } from "../security/index.js";
import { setSessionWorkRoot, clearSessionWorkRoot } from "../workspace/paths.js";
import { dispatchOne } from "./dispatch-one.test-helper.js";
import { startAriKernel, stopAriKernel } from "../ari-kernel/lifecycle.js";
import { readTool, writeTool } from "../tools/read-write-tools.js";
import { writeOp } from "../ops/op-store.js";
import type { Op } from "../ops/types.js";
import { createContext } from "./context.js";
import { resolvePhase } from "./resolve-tool.js";
import { questionTurnGate, UNREAD_QUESTION_NOTE } from "./question-turn-gate.js";

const SESSION = "chat-question-turn-unread-test";
let dir: string;
let project: string;
let security: SecurityLayer;
const prevDir = process.env.LAX_DATA_DIR;
const prevKey = process.env.LAX_AUDIT_KEY;
beforeAll(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "lax-question-turn-unread-")));
  project = join(dir, "site");
  mkdirSync(project, { recursive: true });
  process.env.LAX_DATA_DIR = join(dir, "data");
  process.env.LAX_AUDIT_KEY = "test-question-turn-unread-key-0123456789";
  await startAriKernel(join(dir, "ari-audit.db"), "workspace-assistant", true);
  security = new SecurityLayer(join(dir, "workspace"), "common");
  security.addAllowedPath(project, SESSION);
  setSessionWorkRoot(SESSION, project);
});
afterAll(() => {
  stopAriKernel();
  clearSessionWorkRoot(SESSION);
  if (prevDir === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prevDir;
  if (prevKey === undefined) delete process.env.LAX_AUDIT_KEY; else process.env.LAX_AUDIT_KEY = prevKey;
  rmSync(dir, { recursive: true, force: true });
});

let seq = 0;
function turn(task: string, extra: Partial<Op> = {}): string {
  const id = `op_chat_turn_unread_${++seq}`;
  writeOp({ id, type: "chat_turn", lane: "interactive", status: "running", task, ...extra } as unknown as Op);
  return id;
}

const toolMap = new Map([["write", writeTool], ["read", readTool]]);
const run = (operationId: string, name: "write" | "read", args: Record<string, unknown>) => dispatchOne(
  { id: `call-${++seq}`, name, args },
  { toolMap, security, sessionId: SESSION, operationId, callContext: "delegated" },
);
async function write(operationId: string) {
  const path = join(project, `page-${++seq}.md`);
  const result = await run(operationId, "write", { path, content: "hello\n" });
  return { result, written: existsSync(path) };
}

describe("a request the English lists cannot read, ending in a question mark", () => {
  it.each([
    ["Russian", "Можешь отправить письмо?"],
    ["Russian, naming a file", "Можешь отправить hello.py?"],
    ["Spanish", "¿Puedes enviar el correo a Ana?"],
    ["Spanish, after a sentence", "No me gusta el título. ¿Puedes cambiarlo??"],
    ["Chinese", "你能把这封邮件发给安娜吗?"],
    ["Arabic", "هل يمكنك إرسال البريد إلى آنا?"],
    ["Hindi", "क्या आप यह ईमेल अन्ना को भेज सकते हैं?"],
  ])("runs, and the result carries the note: %s", async (_language, task) => {
    const { result, written } = await write(turn(task));
    expect(written).toBe(true);
    expect(result.status ?? "ok").toBe("ok");
    expect(result.content).toContain(UNREAD_QUESTION_NOTE);
  });

  it("says it once a turn, and again on the next turn", async () => {
    const op = turn("Можешь отправить письмо?");
    expect((await write(op)).result.content).toContain(UNREAD_QUESTION_NOTE);
    const second = await write(op);
    expect(second.written).toBe(true);
    expect(second.result.content).not.toContain(UNREAD_QUESTION_NOTE);
    expect((await write(turn("Можешь отправить письмо?"))).result.content).toContain(UNREAD_QUESTION_NOTE);
  });

  it("says it once when two calls are under way together", () => {
    const operationId = turn("Можешь отправить письмо?");
    const start = () => {
      const ctx = createContext({ tc: { id: `call-${++seq}`, name: "write", arguments: "{}" }, toolMap, security, sessionId: SESSION, operationId, callContext: "delegated" });
      expect(questionTurnGate(ctx).kind).toBe("continue");
      return ctx.coordinationNote;
    };
    expect([start(), start()]).toEqual([UNREAD_QUESTION_NOTE, undefined]);
  });

  it("leaves a read alone, and the note still comes with the first change", async () => {
    const op = turn("Почему сборка упала?");
    const path = join(project, "notes.md");
    writeFileSync(path, "the notes\n");
    const read = await run(op, "read", { path });
    expect(read.content).toContain("the notes");
    expect(read.content).not.toContain(UNREAD_QUESTION_NOTE);
    expect((await write(op)).result.content).toContain(UNREAD_QUESTION_NOTE);
  });

  it("is not noted when the app or an agent wrote the task", async () => {
    for (const taskProvenance of ["harness", "agent"] as const) {
      const { result, written } = await write(turn("Можешь отправить письмо?", { taskProvenance } as Partial<Op>));
      expect(written).toBe(true);
      expect(result.content).not.toContain(UNREAD_QUESTION_NOTE);
    }
  });
});

describe("an English question is still refused", () => {
  it.each([
    "so theres an eval running right now in the background?",
    "is Анна's order late?",
    "whats 东京 weather?",
    "hasnt Анна replied?",
    "latency 5 μs normal?",
    "Who's Анна?",
    "Анна follow-up?",
    "r u Анна?",
    "Привет\nMeaning?",
    "Eta?",
  ])("%s", async (task) => {
    const { result, written } = await write(turn(task));
    expect(written).toBe(false);
    expect(result.status).toBe("blocked");
    expect(result.content).toContain("The user asked a question");
  });
});

describe("an English order after a foreign first word runs, as it did, with no note", () => {
  it.each(["Анна, fix the build?", "ок, restart the server?", "да, delete the old branch?"])("%s", async (task) => {
    const { result, written } = await write(turn(task));
    expect(written).toBe(true);
    expect(result.content).not.toContain(UNREAD_QUESTION_NOTE);
  });
});

it("a result replayed in a later turn does not carry the earlier turn's note", async () => {
  const call = { name: "bash", arguments: JSON.stringify({ command: "npm test" }) };
  const replay = async (content: string) => {
    const ctx = createContext({
      tc: { id: "again", ...call }, toolMap: new Map(), security, sessionId: SESSION,
      operationId: turn("run the tests"), callContext: "delegated",
      priorMessages: [
        { role: "assistant", content: null, tool_calls: [{ id: "first", type: "function", function: call }] },
        { role: "tool", tool_call_id: "first", content },
      ],
    });
    expect((await resolvePhase(ctx)).kind).toBe("halt");
    return String(ctx.msgs[0].content);
  };
  expect(await replay(`[ok, exit_code=0]\n${UNREAD_QUESTION_NOTE}\n12 passed`)).toMatch(/\n\n\[ok, exit_code=0\]\n12 passed$/);
  expect(await replay(`[ok, exit_code=0]\n${UNREAD_QUESTION_NOTE}`)).toMatch(/\n\n\[ok, exit_code=0\]$/);
  expect(await replay(UNREAD_QUESTION_NOTE)).not.toContain(UNREAD_QUESTION_NOTE);
});
