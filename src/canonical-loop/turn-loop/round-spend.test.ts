// What a round's request was made of, from the turn input that was sent. The
// parts as a client gets them, from real turns: test/chat-context-status.test.ts.
import { afterEach, describe, expect, it, vi } from "vitest";
import { estimateTokens } from "../../context-manager/token-estimation.js";
import type { Op } from "../../ops/types.js";
import { measurePromptSection, type PromptSectionTelemetry } from "../../prompt-telemetry.js";
import type { ToolSchemaFormat } from "../../providers/shared/tool-shape.js";
import type { TurnInput } from "../adapter-contract.js";
import type { CanonicalMessage, ToolDescriptor } from "../contract-types.js";
import type { OpMessageRow } from "../types.js";
import { canonicalToTransport } from "../adapters/canonical-to-transport.js";
import { collapseAdjacentUserMessages } from "./build-input.js";
import { extractText } from "./content-extract.js";
import { roundSpend } from "./round-spend.js";
import { withSummaryBlock } from "./summary-row.js";

const RECALLED = "They planted a cherry tree. ".repeat(60);
const HEAD = measurePromptSection("core-identity", "static", "Help. ".repeat(100), "system_prompt");
const TAIL = measurePromptSection("relevant-memories", "dynamic", RECALLED, "memory");
const LOOK: ToolDescriptor = { name: "look", description: "look around", inputSchema: { type: "object", properties: {} } };

const op = (sections: PromptSectionTelemetry[] = [HEAD, TAIL], type = "chat_turn", toolSchemaFormat: ToolSchemaFormat = "openai-chat") =>
  ({ id: "op_1", type, contextPack: { promptTelemetry: { sections, toolSchemaFormat } } }) as unknown as Op;
const said = (messageId: string, role: CanonicalMessage["role"], content: unknown) => ({ messageId, role, content }) as CanonicalMessage;
const input = (messages: CanonicalMessage[], more: Partial<TurnInput> = {}) => ({ opId: "op_1", turnIdx: 0, messages, tools: [], ...more }) as TurnInput;
const recallRow = { messageId: "rc-op_1-0-2-abc", content: { text: `Recalled:\n${RECALLED}`, kind: "recall" } } as OpMessageRow;

afterEach(() => vi.unstubAllEnvs());

describe("what a round was spent on", () => {
  it("counts the row behind the message as its sections, not as the message again", () => {
    const sent = collapseAdjacentUserMessages([said("u1", "user", { text: "How is the garden?" }), said(recallRow.messageId, "user", recallRow.content)]);
    expect(sent).toHaveLength(1);
    const { parts } = roundSpend(op(), input(sent), [recallRow])!;
    // The row's frame is memory with it.
    expect(parts.memory).toBe(estimateTokens((recallRow.content as { text: string }).text));
    expect(parts.system_prompt).toBe(HEAD.estimatedTokens);
    expect(parts.messages).toBeLessThan(20);
    expect(parts.messages).toBeGreaterThan(0);
  });

  it("does not count that row's sections once it was summarized away, nor lose them where the prompt is one text", () => {
    const sent = [said("u9", "user", { text: "And now?" })];
    expect(roundSpend(op(), input(sent), [recallRow])!.parts.memory).toBeUndefined();
    // A local model that takes no row of its own: they are in the system text.
    expect(roundSpend(op(), input(sent), [])!.parts.memory).toBe(TAIL.estimatedTokens);
  });

  it("counts what was recalled for an earlier message as memory while it is in view, and sends no more for saying so", () => {
    const pair = (i: number) => [
      said(`u${i}`, "user", { text: `question ${i}` }), said(`r${i}`, "user", { text: `Recalled ${i}:\n${RECALLED}`, kind: "recall" }), said(`a${i}`, "assistant", { text: "It is green." }),
    ];
    const one = estimateTokens(`Recalled 1:\n${RECALLED}`);
    const view = collapseAdjacentUserMessages([...pair(1), ...pair(2), ...pair(3)]);
    expect(roundSpend(op([HEAD]), input(view), [])!.parts.memory).toBe(3 * one);
    // The first is in the summary now, and the row the summary is folded into held the second.
    const shortened = withSummaryBlock(view.slice(2), { text: "They spoke of trees.", range: null });
    const { parts, messages } = roundSpend(op([HEAD]), input(shortened), [])!;
    expect(parts.memory).toBe(2 * one);
    expect(parts.messages).toBeLessThan(50);
    expect(messages.user?.count).toBe(2);
    const unmarked = shortened.map((m) => ({ ...m, content: { text: extractText(m.content) } }));
    expect(canonicalToTransport(shortened, undefined)).toEqual(canonicalToTransport(unmarked, undefined));
  });

  it("counts a summary of the older messages as that, folded into a message or a row of its own", () => {
    const block = { text: "What was said before. ".repeat(40), range: null };
    for (const recent of [said("u2", "user", { text: "And now?" }), said("a2", "assistant", { text: "It is green." })]) {
      const { parts, messages } = roundSpend(op([HEAD]), input(withSummaryBlock([recent], block)), [])!;
      expect(parts.summary).toBe(estimateTokens(block.text));
      expect(parts.messages).toBeLessThan(20);
      expect(messages.user?.count).toBe(recent.role === "user" ? 1 : 0);
    }
  });

  it("counts the tools this round was sent, one loaded a step ago with them, a server's apart", () => {
    const before = roundSpend(op(), input([]), [])!.parts;
    expect([before.tools, before.connected_tools]).toEqual([undefined, undefined]);
    const first = roundSpend(op(), input([], { tools: [LOOK] }), [])!.parts;
    const loaded = roundSpend(op(), input([], { tools: [LOOK, { ...LOOK, name: "draw" }, { ...LOOK, name: "mcp_garden_water" }] }), [])!.parts;
    expect(loaded.tools).toBeGreaterThan(first.tools!);
    expect(loaded.connected_tools).toBeGreaterThan(0);
  });

  it("counts pictures, a correction given while it ran, and a harness note as no message of the owner's", () => {
    const text = roundSpend(op([]), input([said("u1", "user", { text: "this" })]), [])!;
    const picture = roundSpend(op([]), input([said("u1", "user", { text: "this", images: [{ name: "a.png", url: "data:image/png;base64,AAAA" }] })]), [])!;
    expect(picture.parts.messages! - text.parts.messages!).toBeGreaterThan(1_000);
    const redirected = roundSpend(op([]), input([said("u1", "user", { text: "this" })], { pendingRedirect: { text: "water the roses ".repeat(20) } as never }), [])!;
    expect(redirected.parts.messages! - text.parts.messages!).toBeGreaterThan(80);
    expect(roundSpend(op([]), input([said("n1", "user", { text: "Go on.", kind: "nudge" })]), [])!.messages.user).toMatchObject({ count: 0 });
  });

  it("counts the turn's own cut-off reply, sent back to be continued, as a reply", () => {
    const sent = input([said("u1", "user", { text: "this" })]);
    const request = { systemPrompt: "", messages: [], tools: [], carriedReplyTokens: 700 };
    const [plain, continued] = [undefined, request].map((r) => roundSpend(op([]), sent, [], r)!);
    expect(continued.parts.messages! - plain.parts.messages!).toBe(700);
    expect(continued.messages.replies).toEqual({ tokens: 700, count: 0 });
  });

  it("is not known for a worker, an op with no telemetry, or tools the app does not send itself", () => {
    expect(roundSpend(op([HEAD], "agent_spawn"), input([]), [])).toBeNull();
    expect(roundSpend({ id: "op_1", type: "chat_turn" } as Op, input([]), [])).toBeNull();
    vi.stubEnv("LAX_ANTHROPIC_CLI_TRANSPORT", "1");
    expect(roundSpend(op([HEAD], "chat_turn", "anthropic-dynamic"), input([], { tools: [{ ...LOOK }] }), [])).toBeNull();
  });
});
