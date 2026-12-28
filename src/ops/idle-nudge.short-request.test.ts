// After a finished job, only a message made up of nothing but known acks is small
// talk. A request starts work in any language, at any length, after an ack or not.
import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Op } from "./types.js";

vi.mock("./tools/shared.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./tools/shared.js")>();
  return {
    ...actual,
    async configureDelegatedRuntime(op: Op) {
      const { registerAdapterForOp } = await import("../canonical-loop/public/delegated-runtime.js");
      op.model = "short-request-model";
      registerAdapterForOp(op.id, () => ({
        name: "short-request",
        version: "1",
        async runTurn() {
          return {
            providerState: { adapterName: "short-request", adapterVersion: "1", providerPayload: null },
            terminalReason: "done" as const,
          };
        },
        async abort() {},
      }));
    },
  };
});

const { opSubmitAsyncTool } = await import("./tools/op-submit-async.js");
const { lastExchangeArgs } = await import("../tool-execution/resolve-tool.js");
const { isLastMessageCasual, recordSessionLastMessage } = await import("./idle-nudge.js");
const { pushPendingNotification } = await import("./pending-notifications.js");

const spawned: string[] = [];
afterEach(() => {
  for (const id of spawned.splice(0)) {
    const dir = join(homedir(), ".lax", "operations", id);
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
});

let chats = 0;
const newChat = (): string => `chat-short-request-${Date.now().toString(36)}-${chats++}`;

function isCasual(message: string): boolean {
  const sessionId = newChat();
  recordSessionLastMessage(sessionId, message);
  return isLastMessageCasual(sessionId);
}

/** What op_submit_async answers to `message`, one minute after another job
 *  finished in the chat and the agent said so without asking anything. */
async function submitAfterFinishedJob(message: string): Promise<string> {
  const sessionId = newChat();
  pushPendingNotification(sessionId, {
    opId: "op_finished", status: "completed", summary: "done", filesChanged: [],
    task: "collect the opening hours of nearby museums", completedAt: Date.now() - 60_000,
  });
  recordSessionLastMessage(sessionId, message);
  const result = await opSubmitAsyncTool.execute({
    task: "queue one internal Expo build",
    lane: "interactive",
    _sessionId: sessionId,
    ...lastExchangeArgs([{ role: "assistant", content: "The build finished." }, { role: "user", content: message }]),
  });
  const id = /op (op_[a-z0-9_]+) /.exec(result.content)?.[1];
  if (id) spawned.push(id);
  return result.content;
}

const SHORT_REQUESTS = [
  ["Russian", "сделай мобильную версию"],
  ["Chinese", "做移动版"],
  ["Spanish", "haz la versión móvil"],
  ["English without a common work verb", "mobile version too"],
];

const ACK_THEN_REQUEST = [
  ["English", "ok, now build the report"],
  ["English, a question", "thanks! can you also check the logs"],
  ["Russian", "great, сделай отчёт"],
  ["Chinese", "ok，做移动版"],
  ["Japanese", "thanks！次はログを確認して"],
  ["Arabic", "ok، أنشئ التقرير"],
  ["Spanish, on a new line", "yes\nhaz la versión móvil"],
  ["a listed word opening a longer one", "no-op the flaky test"],
  ["a number", "ok 7"],
  ["a number joined on", "ok1"],
  ["a choice by keycap", "yes 2\uFE0F\u20E3"],
];

const ACKS = [
  "yes", "no", "ok", "okay", "sure", "thanks", "thx", "ty", "hi", "hello", "hey", "yo", "sup",
  "cool", "nice", "great", "thanks!", "got it", "kk", "k", "alright",
];

describe("a short request after a finished job", () => {
  it.each(SHORT_REQUESTS)("%s: is not small talk", (_language, message) => {
    expect(message.length).toBeLessThanOrEqual(30);
    expect(isCasual(message)).toBe(false);
  });

  it.each(SHORT_REQUESTS)("%s: starts the work", async (_language, message) => {
    const content = await submitAfterFinishedJob(message);
    expect(content).not.toMatch(/^BLOCKED/);
    expect(content).toMatch(/submitted|queued/);
  });
});

describe("a request after an ack", () => {
  it.each(ACK_THEN_REQUEST)("%s: starts the work", async (_language, message) => {
    expect(isCasual(message)).toBe(false);
    expect(await submitAfterFinishedJob(message)).toMatch(/submitted|queued/);
  });
});

describe("a message of nothing but known acks after a finished job", () => {
  it.each(ACKS)("%s: is small talk, in any case, with punctuation, emoji or another ack", (ack) => {
    for (const message of [ack, ack.toUpperCase(), `  ${ack}  `, `${ack}!!`, `${ack}…`, `${ack} 👍🏽`, `${ack} ❤️`, `${ack}, thanks.`, `${ack}。`]) {
      expect(isCasual(message), message).toBe(true);
    }
  });

  it.each(["ok thanks", "got it, thanks! 👍🏽", "👍 thanks", "\"ok\"", "...ok", "got\u00A0it", "ok #\uFE0F\u20E3"])("%s: starts no work", async (message) => {
    expect(await submitAfterFinishedJob(message)).toMatch(/^BLOCKED — your last user message was a short\/casual reply/);
  });
});

it("an empty or missing message is not small talk", () => {
  expect(isLastMessageCasual(newChat())).toBe(false);
  expect(isCasual("")).toBe(false);
});

it.each([
  ["acks, then a letter", "ok ".repeat(33_333) + "x"],
  ["acks alone", "ok ".repeat(33_333)],
  ["punctuation, then a letter", "!".repeat(100_000) + "x"],
  ["an ack, punctuation, then a letter", "ok" + "!".repeat(100_000) + "x"],
  ["an ack, spaces, then a letter", "ok" + " ".repeat(100_000) + "x"],
  ["one unbroken run of an ack's letter", "k".repeat(100_000)],
  ["invisible characters, then a letter", "ok" + "\u200B".repeat(100_000) + "x"],
  ["half of a two-word ack, over and over", "got ".repeat(25_000)],
  ["digits, each with an invisible character", "1\uFE0F".repeat(50_000)],
])("a 100,000-character message is read at once: %s", (name, message) => {
  // The quickest of five, so a pause of the machine's is not counted.
  let quickest = Infinity;
  for (let run = 0; run < 5; run++) {
    const started = performance.now();
    expect(isCasual(message)).toBe(name === "acks alone");
    quickest = Math.min(quickest, performance.now() - started);
  }
  expect(quickest).toBeLessThan(100);
});

/** Numbers in [0, n), the same on every run. */
function seeded(seed: number): (n: number) => number {
  return (n) => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    return Math.floor((seed / 2 ** 32) * n);
  };
}

it("listed words stay small talk with any spacing, punctuation, emoji or invisible character around them, until a word is added", () => {
  const between = [
    " ", "  ", "\n", "\t", "\u00A0", "\u3000", "\u2028", // spacing
    ".", ",", "!", "?", "-", "_", "(", ")", "\"", "'", "\u2019", "…", "。", "，", "،", "*", "#", // punctuation
    "+", "=", "~", "^", "$", "™", // symbols
    "👍", "👍🏽", "❤\uFE0F", "☺\uFE0E", "👩\u200D💻", "ℹ\uFE0F", "🇫🇷", "🏴\u{E0067}\u{E0062}\u{E007F}", // emoji
    "#\uFE0F\u20E3", "*\u20E3", // keycaps without a digit
    "\u200B", "\u200E", "\u2060", "\u00AD", "\uFE0E", "\uFEFF", "\u034F", // invisible
  ];
  const content = ["1", "7", "1\uFE0F\u20E3", "7\u20E3", "x", "é", "做", "أ", "сделай", "build"];
  const below = seeded(909955);
  const mix = (least: number) =>
    Array.from({ length: least + below(4) }, () => between[below(between.length)]).join("");
  for (let i = 0; i < 20_000; i++) {
    const words = Array.from({ length: 1 + below(4) }, () => ACKS[below(ACKS.length)].replace(" ", () => mix(1)));
    const message = mix(0) + words.map((w) => (below(2) ? w : w.toUpperCase())).join(mix(1)) + mix(0);
    if (!isCasual(message)) expect.fail(JSON.stringify(message) + " is not small talk");
    const added = content[below(content.length)];
    for (const more of [`${message} ${added}`, `${added} ${message}`]) {
      if (isCasual(more)) expect.fail(JSON.stringify(more) + " is small talk");
    }
  }
});

it("a message with no word in it is not on the list", () => {
  for (const message of ["👍", "...", "\u200B", "#\uFE0F\u20E3"]) expect(isCasual(message), message).toBe(false);
});

/** The test as it stood when a short message without a listed verb counted as
 *  small talk too, frozen. */
function casualWithLengthRule(message: string): boolean {
  const ack = /^(yes|no|ok|okay|sure|thanks|thx|ty|hi|hello|hey|yo|sup|cool|nice|great|thanks!|got it|kk|k|alright)\b/i;
  const work = /\b(do|make|build|create|add|fix|update|change|write|implement|refactor|generate|run|deploy|set\s?up|remove|delete|port|convert|redo|rework|continue|finish|ship|design|wire|integrate|migrate|rename|split|extend|hook\s?up|render)\b/i;
  if (!message) return false;
  const trimmed = message.trim();
  return ack.test(trimmed) || (trimmed.length <= 30 && !work.test(trimmed));
}

it("nothing that was allowed to start work before is small talk now, leading punctuation and emoji aside", () => {
  const pieces = [
    ...ACKS, "do", "make", "fix", "set up", "mobile", "version", "too", "now", "a", "é", "ö",
    "сделай", "версию", "做", "移动版", "好的", "はい", "نعم", "móvil", "haz", "այո",
    " ", " ", " ", " ", "\n", "\t", ".", "!", "?", "'", "-", "_", "。", "👍", "7",
  ];
  const below = seeded(541694);
  const sessionId = newChat();
  const seen = { casual: 0, freed: 0, allowed: 0 };
  for (let i = 0; i < 20_000; i++) {
    const message = Array.from({ length: 1 + below(12) }, () => pieces[below(pieces.length)]).join("");
    recordSessionLastMessage(sessionId, message);
    const before = casualWithLengthRule(message.replace(/^[^\p{L}\p{M}\p{N}]+/u, ""));
    const now = isLastMessageCasual(sessionId);
    if (now && !before) expect.fail(JSON.stringify(message) + " became small talk");
    seen[now ? "casual" : before ? "freed" : "allowed"]++;
  }
  expect(seen.casual).toBeGreaterThan(1000);
  expect(seen.freed).toBeGreaterThan(1000);
  expect(seen.allowed).toBeGreaterThan(1000);
});
