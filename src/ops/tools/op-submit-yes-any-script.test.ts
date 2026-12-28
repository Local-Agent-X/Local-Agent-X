// A short yes to the agent's own question starts the work, whichever script the
// question was asked in; a listed ack to anything else stays small talk, and a
// reply that is not on the list never is.
import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Op } from "../types.js";

vi.mock("./shared.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./shared.js")>();
  return {
    ...actual,
    async configureDelegatedRuntime(op: Op) {
      const { registerAdapterForOp } = await import("../../canonical-loop/public/delegated-runtime.js");
      op.model = "yes-any-script-model";
      registerAdapterForOp(op.id, () => ({
        name: "yes-any-script",
        version: "1",
        async runTurn() {
          return {
            providerState: { adapterName: "yes-any-script", adapterVersion: "1", providerPayload: null },
            terminalReason: "done" as const,
          };
        },
        async abort() {},
      }));
    },
  };
});

const { opSubmitAsyncTool, answersAQuestion } = await import("./op-submit-async.js");
const { lastExchangeArgs } = await import("../../tool-execution/resolve-tool.js");
const { recordSessionLastMessage } = await import("../idle-nudge.js");
const { pushPendingNotification } = await import("../pending-notifications.js");

const spawned: string[] = [];
afterEach(() => {
  for (const id of spawned.splice(0)) {
    const dir = join(homedir(), ".lax", "operations", id);
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
});

/** The question test as it stood when only the ASCII mark counted, frozen. */
function asciiOnlyAnswersAQuestion(asked: string): boolean {
  return /\?\s*(?:["'”*_)\]]*\s*)?$/.test(asked.trim().slice(-400)) || /\?\s*\n/.test(asked.trim().slice(-400));
}

/** The Armenian mark (U+055E) sits inside the asking word, not at the end. */
const ARMENIAN_QUESTION = "Սկսե\u055Eմ հիմա\u0589";

let chats = 0;
/** What op_submit_async answers when the user's `reply` follows the agent's
 *  `agentSaid`, one minute after another job finished in the chat. */
async function submitAfter(agentSaid: string, reply: string): Promise<string> {
  const sessionId = `chat-yes-script-${Date.now().toString(36)}-${chats++}`;
  pushPendingNotification(sessionId, {
    opId: "op_finished", status: "completed", summary: "done", filesChanged: [],
    task: "collect the opening hours of nearby museums", completedAt: Date.now() - 60_000,
  });
  recordSessionLastMessage(sessionId, reply);
  const result = await opSubmitAsyncTool.execute({
    task: "queue one internal Expo build",
    lane: "interactive",
    _sessionId: sessionId,
    ...lastExchangeArgs([{ role: "assistant", content: agentSaid }, { role: "user", content: reply }]),
  });
  const id = /op (op_[a-z0-9_]+) /.exec(result.content)?.[1];
  if (id) spawned.push(id);
  return result.content;
}

describe("a short reply after a finished job", () => {
  it.each([
    ["Chinese", "诊断版本已经编译完成。要我现在开始构建吗？", "好的"],
    ["Japanese", "診断は完了しました。ビルドを開始しますか？", "はい"],
    ["Arabic", "اكتمل التشخيص. هل أبدأ البناء الآن؟", "نعم"],
    ["English", "The diagnostic compiled. Shall I start the build?", "Yes"],
    ["Chinese, with a listed ack", "诊断版本已经编译完成。要我现在开始构建吗？", "ok"],
    ["Japanese, with a listed ack", "診断は完了しました。ビルドを開始しますか？", "ok"],
    ["Arabic, with a listed ack", "اكتمل التشخيص. هل أبدأ البناء الآن؟", "ok"],
  ])("starts the work when it answers a question asked in %s", async (_language, asked, yes) => {
    const content = await submitAfter(asked, yes);
    expect(content).not.toMatch(/^BLOCKED/);
    expect(content).toMatch(/submitted|queued/);
  });

  it.each([
    ["an English statement", "The build finished and is installed on your phone.", "ok thanks"],
    ["a statement with a plain semicolon", "The build finished; it is on your phone.", "ok"],
    ["a statement ending in a plain semicolon", "The build finished;", "ok"],
  ])("is still small talk after %s", async (_what, said, reply) => {
    expect(await submitAfter(said, reply)).toMatch(/^BLOCKED — your last user message was a short\/casual reply/);
  });

  it.each([
    ["a Chinese statement", "构建已经完成，并已安装到你的手机上。", "好的"],
    ["an Armenian sentence with its mark inside a word", ARMENIAN_QUESTION, "այո"],
  ])("is not small talk after %s when the reply is not on the list", async (_what, said, reply) => {
    expect(await submitAfter(said, reply)).toMatch(/submitted|queued/);
  });
});

describe("where a question mark counts", () => {
  // Escaped: U+037E and ";" look the same.
  const MARKS = [["fullwidth", "\uFF1F"], ["Arabic", "\u061F"], ["Greek", "\u037E"], ["Ethiopic", "\u1367"], ["ASCII", "?"]];

  it.each(MARKS)("%s: ending the message or a line of it, not in the middle of a sentence", (_name, mark) => {
    expect(answersAQuestion(`X${mark}`)).toBe(true);
    expect(answersAQuestion(`**X${mark}** `)).toBe(true);
    expect(answersAQuestion(`X${mark}\n\n(Y.)`)).toBe(true);
    expect(answersAQuestion(`X${mark} Y.`)).toBe(false);
  });

  it("Armenian: a sentence carrying its mark is read as it was with the ASCII mark alone", () => {
    for (const said of [ARMENIAN_QUESTION, "Սկսե\u055Eմ", "Սկսե\u055E", ARMENIAN_QUESTION + "\n\n(Y.)", ARMENIAN_QUESTION + " Ավարտված է\u0589", "Սկսե\u055Eմ?"]) {
      expect(answersAQuestion(said), said).toBe(asciiOnlyAnswersAQuestion(said));
    }
  });

  it("a plain semicolon is not a question mark, after Greek words either", () => {
    expect(answersAQuestion("Done;")).toBe(false);
    expect(answersAQuestion("Να ξεκινήσω;")).toBe(false);
  });

  it("text holding none of the added marks is read exactly as before", () => {
    const pieces = ["?", "?", " ", "\n", "\t", "\"", "'", "”", "*", "_", ")", "]", "」", "\u055E", "\u0589", "。", ".", ";", "x", "吗"];
    let seed = 601146;
    const below = (n: number) => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      return Math.floor((seed / 2 ** 32) * n);
    };
    const answers = { yes: 0, no: 0 };
    for (let i = 0; i < 20_000; i++) {
      // Every 50th is longer than the 400-character tail that is read.
      const length = i % 50 === 0 ? 390 + below(30) : below(9);
      const said = Array.from({ length }, () => pieces[below(pieces.length)]).join("");
      const before = asciiOnlyAnswersAQuestion(said);
      if (answersAQuestion(said) !== before) expect.fail(JSON.stringify(said) + " was read as " + before);
      answers[before ? "yes" : "no"]++;
    }
    expect(answers.yes).toBeGreaterThan(1000);
    expect(answers.no).toBeGreaterThan(1000);
  });

  it.each(MARKS)("%s: a tail built to make the test backtrack is still read at once", (_name, mark) => {
    const end = ".x";
    const room = 400 - end.length;
    const tails = [
      mark.repeat(room / 2) + " ".repeat(room / 2) + end,
      mark + " ".repeat(room - 1) + end,
      (mark + " ").repeat(room / 2) + end,
      (mark + "   ").repeat(100).slice(0, room) + end,
    ];
    for (const tail of tails) {
      expect(tail).toHaveLength(400);
      // The quickest of five, so a pause of the machine's is not counted.
      let quickest = Infinity;
      for (let run = 0; run < 5; run++) {
        const started = performance.now();
        expect(answersAQuestion(tail)).toBe(false);
        quickest = Math.min(quickest, performance.now() - started);
      }
      expect(quickest).toBeLessThan(50);
    }
  });
});
