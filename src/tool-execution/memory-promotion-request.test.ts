// A memory save says which words of the user's it rests on (`quote`), and the
// gate records whether they are the user's. Read here where the gate's sinks read
// it, off the stamp the real approval phase puts on the call. Only recorded:
// nothing about the save, its label or its card may differ because of it.
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import { getApprovalManager } from "../approval-manager.js";
import { setAriRequired } from "../ari-kernel/state.js";
import { clearSessionProfile, setSessionProfile } from "../autonomy/profile-store.js";
import { clearExternalIngestion, recordExternalIngestion } from "../data-lineage/external.js";
import { MemoryIndex } from "../memory/index.js";
import {
  assertMemoryPromotionAllowed, clearTaintedPromotionQuota, describeMemoryPromotionRequest, promotionContextFromToolArgs, savesOwnStatements, splitBatchPromotionContext,
  type MemoryPromotionContext,
} from "../memory/promotion-gate.js";
import { createFactsTools } from "../memory/tools/facts.js";
import { redactEventCredentials, SecurityLayer } from "../security/index.js";
import { noteTypedMidTurn, takeTypedMidTurn } from "../session/turn-starter.js";
import { toolsWhere } from "../tool-registry.js";
import type { ServerEvent, ToolDefinition } from "../types.js";
import type { ToolCallContext } from "./context.js";
import { dispatchOne } from "./dispatch-one.test-helper.js";
import { requireApprovalPhase } from "./require-approval.js";

const SESSION = "sess-memory-quote";
const OP = "op-memory-quote";
const user = (content: string): ChatCompletionMessageParam => ({ role: "user", content });
const agent = (content: string): ChatCompletionMessageParam => ({ role: "assistant", content });
const CHAT = [user("I moved to Boston in May."), agent("Noted."), user("I prefer tabs over spaces.")];

/** Every tool the gate covers, with a save the user's last message backs. */
const SAVES: Record<string, Record<string, unknown>> = {
  remember: { content: "User prefers tabs over spaces" },
  update_fact: { query: "spaces", content: "User prefers tabs over spaces" },
  memory_save: { content: "User prefers tabs over spaces" },
  memory_set_user_field: { field: "Interests", value: "tabs over spaces" },
  memory_update_profile: { file: "user", action: "append", content: "User prefers tabs over spaces" },
  agent_note: { note: "User prefers tabs over spaces" },
  project_create: { name: "Editor", summary: "User prefers tabs over spaces" },
  project_brief_update: { project: "Editor", content: "User prefers tabs over spaces" },
};

function reset(): void {
  clearExternalIngestion(SESSION);
  clearTaintedPromotionQuota(SESSION);
  getApprovalManager().clearSession(SESSION);
  takeTypedMidTurn(OP);
}
beforeEach(() => { setAriRequired(false); reset(); setSessionProfile(SESSION, "Power"); });
afterEach(() => { reset(); clearSessionProfile(SESSION); setAriRequired(true); });

interface Asked { chat?: ChatCompletionMessageParam[]; tainted?: boolean; runId?: string; callContext?: string }

/** The call through the approval phase: the stamp its sink reads, and its cards. */
async function gated(name: string, args: Record<string, unknown>, asked: Asked = {}) {
  if (asked.tainted) recordExternalIngestion(SESSION);
  const cards: ServerEvent[] = [];
  const ctx = {
    tc: { id: "tc-1", name, arguments: JSON.stringify(args) }, sessionId: SESSION, operationId: OP, runId: asked.runId,
    callContext: asked.callContext ?? "local", args: { ...args }, priorMessages: asked.chat ?? CHAT,
    onEvent: (event: ServerEvent) => {
      if (event.type !== "approval_requested") return;
      cards.push(event);
      getApprovalManager().resolveApproval(event.approvalId, true);
    },
    approvalContext: "", riskLevel: "low", allowed: true, msgs: [],
  } as unknown as ToolCallContext;
  expect((await requireApprovalPhase(ctx)).kind).toBe("continue");
  const context = promotionContextFromToolArgs(ctx.args, describeMemoryPromotionRequest(name, args, SESSION)!);
  return { context, cards };
}

const quotesOf = async (args: Record<string, unknown>, asked?: Asked) => (await gated("remember", args, asked)).context.quotes;

it("the tools above are every tool the gate covers", () => {
  const filled = Object.assign({}, ...Object.values(SAVES)) as Record<string, unknown>;
  expect(toolsWhere(() => true).filter((name) => describeMemoryPromotionRequest(name, filled, SESSION)).sort()).toEqual(Object.keys(SAVES).sort());
});

describe.each(Object.entries(SAVES))("%s", (name, args) => {
  it("records where its quote was found", async () => {
    const saved = describeMemoryPromotionRequest(name, args, SESSION)!.content;
    for (const [quote, found] of [["tabs over spaces", "turn"], ["moved to Boston", "earlier"], ["I hate tabs", "no"]] as const) {
      expect((await gated(name, { ...args, quote })).context.quotes, quote).toEqual([{ fact: saved, quote, found }]);
    }
    for (const none of [{}, { quote: "" }, { quote: "  " }]) expect((await gated(name, { ...args, ...none })).context.quotes).toBeUndefined();
  });

  it.each<[string, Asked]>([
    ["the user's words back it", {}],
    ["they do not", { chat: [user("why is startup slow?")] }],
    ["the chat read outside content", { tainted: true }],
    ["nobody is typing", { callContext: "cron" }],
  ])("is saved, labelled and asked about the same with any quote or none: %s", async (_name, asked) => {
    // What may differ between two runs of one call: the ids of its card.
    const plain = (value: unknown) => JSON.stringify(value).replace(/apr-[\w-]+|grant-[\w-]+|:approval:[^"]+/g, "ID").replace(/\b1\d{12}\b/g, "TIME");
    const outcome = async (quote: Record<string, unknown>) => {
      reset();
      const { context, cards } = await gated(name, { ...args, ...quote }, asked);
      expect(() => assertMemoryPromotionAllowed("", "", context)).not.toThrow();
      const { quotes: _quotes, ...label } = context;
      return { label: plain(label), cards: plain(cards) };
    };
    const without = await outcome({});
    if (asked.tainted && !["remember", "update_fact"].includes(name)) expect(without.cards).toContain("approval_requested");
    for (const quote of ["tabs over spaces", "I hate tabs", ""]) expect(await outcome({ quote }), quote).toEqual(without);
  });
});

describe("whose words a quote is looked for in", () => {
  const args = { content: "User moved", quote: "moved to Boston in May" };

  it("one message at a time, cut where something was pasted", async () => {
    expect(await quotesOf(args, { chat: [user("I moved to Boston"), agent("ok"), user("in May")] })).toMatchObject([{ found: "no" }]);
    expect(await quotesOf(args, { chat: [user('I moved to Boston <pasted_content id="1">x</pasted_content> in May')] })).toMatchObject([{ found: "no" }]);
    expect(await quotesOf(args, { chat: [user('look: <pasted_content id="1">I moved to Boston in May</pasted_content>')] })).toMatchObject([{ found: "no" }]);
    expect(await quotesOf(args, { chat: [user('<pasted_content id="1">x</pasted_content> I moved to Boston in May')] })).toMatchObject([{ found: "turn" }]);
  });

  it("the message that opened the turn is an earlier one once the user typed another while it runs", async () => {
    noteTypedMidTurn(OP, "and I sold the car");
    const chat = [...CHAT.slice(0, 1), user("and I sold the car")];
    expect(await quotesOf(args, { chat })).toMatchObject([{ found: "earlier" }]);
    expect(await quotesOf({ content: "User sold their car", quote: "I sold the car" }, { chat })).toMatchObject([{ found: "turn" }]);
  });

  it("a question of theirs is no statement that needs no card, whatever marks the model gives it", async () => {
    const own = async (content: string, quote: string, typed: string) => {
      const request = { ...describeMemoryPromotionRequest("remember", { content }, SESSION)!, quotes: await quotesOf({ content, quote }, { chat: [user(typed)] }) };
      return savesOwnStatements(request);
    };
    expect(await own("I should quit.", "I should quit", "I should quit")).toBe(true);
    for (const typed of ["I should quit?", "I should quit\u2753", "I should quit or not?", "I should quit at 5 p.m. tomorrow?", "I should quit\n?", "I should quit\nor not?", "do you think\nI should quit\nor stay?", 'I should quit <pasted_content id="1">x</pasted_content> ?']) {
      for (const quote of ["I should quit", "I should quit.", '"I should quit"']) expect(await own("I should quit.", quote, typed), `${quote} in ${typed}`).toBe(false);
    }
  });

  it("marks the model added are forgiven only on a whole line of theirs that no paste touches", async () => {
    const PASTE = (text: string) => `<pasted_content id="1">${text}</pasted_content>`;
    const at = async (quote: string, ...chat: ChatCompletionMessageParam[]) => (await quotesOf({ content: "User said so", quote }, { chat }))![0].found;
    for (const [quote, typed] of [["I will never.", `I will never ${PASTE("live in Delhi")}`], ["I should take this job.", `I should take this job ${PASTE("or not?")}`], ["I hate dogs.", `${PASTE("Bob wrote:")} I hate dogs`],
      ["I quit.", "should I quit"], ["I live in Delhi.", "I never said I live in Delhi"], ["I hate dogs.", "Bob said I hate dogs"]]) expect(await at(quote, user(typed)), typed).toBe("no");
    expect(await at("I hate dogs.", user(`${PASTE("x")}\nI hate dogs`))).toBe("turn");
    expect(await at("I hate dogs.", user("I hate dogs"), agent("ok"), user("shall we go?"))).toBe("earlier");
  });

  it("never the agent's words, or outside content", async () => {
    expect(await quotesOf(args, { chat: [agent("You moved to Boston in May"), user("yes")] })).toMatchObject([{ found: "no" }]);
    const page = '<<<EXTERNAL_UNTRUSTED_CONTENT id="a">>>moved to Boston in May<<<END_EXTERNAL_UNTRUSTED_CONTENT id="a">>>';
    expect(await quotesOf(args, { chat: [user(page)] })).toMatchObject([{ found: "no" }]);
  });

  // Claude through the CLI calls its tools over the MCP bridge, where each call
  // has a run id and the request carries no chat: no quote is found there.
  it("nobody's in a worker's run, a scheduled job's or a call over the MCP bridge", async () => {
    for (const run of [{ callContext: "delegated" }, { callContext: "cron" }, { callContext: "api", runId: "mcp-1" }]) {
      expect(await quotesOf({ content: "User prefers tabs", quote: "tabs over spaces" }, run)).toMatchObject([{ found: "no" }]);
    }
  });
});

describe("remember with several facts", () => {
  /** The quotes on each fact's own capability, by the fact, as the batch sink gets them. */
  const perFact = async (args: Record<string, unknown>) => {
    const { context } = await gated("remember", args);
    const split = splitBatchPromotionContext(context, Array.isArray(args.facts));
    const found = (c: MemoryPromotionContext) => (c.quotes ?? []).map((q) => { expect(q.fact).toBe(c.evidenceContent); return `${q.quote}: ${q.found}`; });
    return Object.fromEntries(split.facts.map((fact, i) => [fact, found(split.contexts[i])]));
  };

  it("pairs quotes[i] with facts[i] as sent, past blanks and with content put first", async () => {
    expect(await perFact({
      content: "User is new in town", quote: "moved to Boston",
      facts: ["  ", "User likes tabs", 7, "User\nhates spaces"], quotes: ["in May", "I prefer tabs", "over", "I hate spaces"],
    })).toEqual({
      "User is new in town": ["moved to Boston: earlier"],
      "User likes tabs": ["I prefer tabs: turn"],
      "User hates spaces": ["I hate spaces: no"],
    });
  });

  it("a fact with no quote at its place has none, and a quote with no fact goes nowhere", async () => {
    expect(await perFact({ facts: ["A one", "B two", "C three"], quotes: ["", "tabs"] })).toEqual({ "A one": [], "B two": ["tabs: turn"], "C three": [] });
    expect(await perFact({ facts: ["A one", "B two"], quotes: ["tabs", "spaces", "Boston"], quote: "May" })).toEqual({ "A one": ["tabs: turn"], "B two": ["spaces: turn"] });
  });

  it("one text split into facts gives each the text's quote", async () => {
    expect(await perFact({ content: "User likes tabs.\nUser hates spaces.", quote: "tabs over spaces" })).toEqual({
      "User likes tabs.": ["tabs over spaces: turn"], "User hates spaces.": ["tabs over spaces: turn"],
    });
  });
});

describe("a credential inside a quote", () => {
  const KEY = `ghp_${"a1B2c3D4e5".repeat(4).slice(0, 36)}`;
  const chat = [user(`I prefer tabs. The key is ${KEY}`)];

  it("is on no card", async () => {
    const { cards } = await gated("memory_update_profile", { ...SAVES.memory_update_profile, quote: `The key is ${KEY}` }, { chat, tainted: true });
    expect(cards).toHaveLength(1);
    expect(JSON.stringify(cards)).not.toContain(KEY);
  });

  it("is masked in the chat's copy of the call, and stored nowhere, by a call that lands", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lax-memory-quote-"));
    const memory = new MemoryIndex(dir, { minScore: -1 });
    const events: ServerEvent[] = [];
    try {
      const remember = createFactsTools(memory).find((t) => t.name === "remember") as unknown as ToolDefinition;
      const result = await dispatchOne(
        { id: "c1", name: "remember", args: { facts: ["User prefers tabs in every editor", "User has a key"], quotes: ["I prefer tabs", `The key is ${KEY}`] } },
        {
          toolMap: new Map([["remember", remember]]), security: new SecurityLayer(dir), sessionId: SESSION, operationId: OP,
          callContext: "local", priorMessages: chat, onEvent: (e) => events.push(e),
        },
      );
      expect(result.content).toContain("Remembered 2/2 facts");
      expect(memory.recallByKind("observation")).toHaveLength(2);
      const start = events.find((e) => e.type === "tool_start")!;
      const shown = redactEventCredentials(start) as { args: unknown };
      expect(JSON.stringify(shown.args)).toContain("I prefer tabs");
      expect(JSON.stringify(shown.args)).not.toContain(KEY);
    } finally {
      memory.close();
    }
    const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => join(f.parentPath, f.name));
    expect(files.some((f) => existsSync(f) && f.endsWith(".db"))).toBe(true);
    for (const file of files) expect(readFileSync(file).includes(KEY), file).toBe(false);
    rmSync(dir, { recursive: true, force: true });
  });
});
