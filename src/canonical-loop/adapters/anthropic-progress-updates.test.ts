/**
 * Claude's progress updates: the note a newer model writes to the user between
 * tool calls, which the API returns as a thinking block (anthropic-client/
 * thinking-display.ts). The adapter treats it as what it is, words for the
 * user: shown in the chat, kept as the row's text, read by every guard that
 * reads the reply. The thinking block that carries it goes back to the model,
 * so the same words are not also sent back as text beside it.
 *
 * 2026-12-21 (op_chat_turn_1c349ce226f94bda): a Fable 5.2 chat wrote 74 steps
 * of these and the user saw 11 steps with text; keep-user-posted told the
 * model 17 times that the user had not heard from it.
 */
import { describe, expect, it } from "vitest";
import { AnthropicAdapter, type AnthropicTransport, type AnthropicTransportRequest } from "./anthropic.js";
import type { AdapterReport, TurnInput } from "../adapter-contract.js";
import type { CanonicalMessage } from "../contract-types.js";
import { extractText } from "../turn-loop/content-extract.js";

const MODEL = "claude-fable-5-2";
const NOTE = "Port 5173 is held by another project's server, so I am moving this one to 5317.";
const reasoning = { type: "thinking", thinking: "", signature: "SIG-R" };
const noteBlock = { type: "thinking", thinking: NOTE, signature: "SIG-N" };
const user: CanonicalMessage = { messageId: "u1", role: "user", content: { text: "build it" } };
const toolRow: CanonicalMessage = { messageId: "t1", role: "tool_result", content: { toolCallId: "tu_1", result: "ok" } };

type Ev = Record<string, unknown>;
const call: Ev = { type: "tool_call", id: "tu_1", name: "process_start", arguments: "{}" };
const done = (blocks: unknown[]): Ev => ({ type: "done", stopReason: "tool_use", thinkingBlocks: blocks });

function transport(script: Array<(req: AnthropicTransportRequest) => Ev[]>, seen: AnthropicTransportRequest[]): AnthropicTransport {
  return { async *stream(req) { seen.push(req); for (const e of script[Math.min(seen.length - 1, script.length - 1)](req)) yield e as never; } };
}

async function turn(adapter: AnthropicAdapter, messages: CanonicalMessage[]) {
  const reports: AdapterReport[] = [];
  await adapter.runTurn({ opId: "op", turnIdx: 0, messages, tools: [] } as unknown as TurnInput, (r) => reports.push(r));
  const fin = reports.find((r) => r.kind === "message_finalized");
  const shown = reports.flatMap((r) => (r.kind === "stream_chunk" ? [(r.body as { delta: string }).delta] : [])).join("");
  return { reports, shown, row: fin?.kind === "message_finalized" ? fin.message : undefined };
}

describe("a turn whose reply is read aloud", () => {
  it("tells the transport so, which then leaves the notes with the reasoning", async () => {
    const seen: AnthropicTransportRequest[] = [];
    const reasoned: Ev[] = [{ type: "thinking", delta: NOTE }, { type: "text", delta: "Done." }, { type: "done", stopReason: "end_turn", thinkingBlocks: [noteBlock] }];
    const { shown, reports } = await turn(new AnthropicAdapter({ model: MODEL, spokenReply: true, transport: transport([() => reasoned], seen) }), [user]);
    expect(seen[0].spokenReply).toBe(true);
    // What voice speaks is the stream's text: the note is not in it.
    expect(shown).toBe("Done.");
    expect(reports.filter((r) => r.kind === "reasoning_chunk")).toEqual([{ kind: "reasoning_chunk", delta: NOTE }]);
  });

  it("a typed turn does not ask for that", async () => {
    const seen: AnthropicTransportRequest[] = [];
    await turn(new AnthropicAdapter({ model: MODEL, transport: transport([() => [{ type: "text", delta: "Hi." }, { type: "done", stopReason: "end_turn" }]], seen) }), [user]);
    expect(seen[0].spokenReply).toBeUndefined();
  });
});

describe("a progress update is words for the user", () => {
  const step: Ev[] = [{ type: "thinking", delta: "" }, { type: "progress_update", delta: NOTE }, call, done([reasoning, noteBlock])];

  it("is shown in the chat as the reply's text, not as reasoning", async () => {
    const { reports, shown } = await turn(new AnthropicAdapter({ model: MODEL, transport: transport([() => step], []) }), [user]);
    expect(shown).toBe(NOTE);
    expect(reports.some((r) => r.kind === "reasoning_chunk")).toBe(false);
  });

  it("is the row's text, which is what the loop's guards read as the model's words", async () => {
    const { row } = await turn(new AnthropicAdapter({ model: MODEL, transport: transport([() => step], []) }), [user]);
    expect(extractText(row!.content)).toBe(NOTE);
    expect(row!.content).toMatchObject({ text: NOTE, textWithoutUpdates: "", reasoningPayload: { provider: "anthropic", model: MODEL, data: [reasoning, noteBlock] } });
  });

  it("reasoning that returns no text is reported as the model at work", async () => {
    const { reports } = await turn(new AnthropicAdapter({ model: MODEL, transport: transport([() => step], []) }), [user]);
    expect(reports[0]).toEqual({ kind: "heartbeat" });
  });

  it("is set off from the text and the updates around it, and the text blocks are kept as they came", async () => {
    const mixed: Ev[] = [
      { type: "text", delta: "Starting " }, { type: "text", delta: "the server." },
      { type: "progress_update", delta: NOTE }, call,
      { type: "progress_update", delta: "It is up. Opening the page." },
      { type: "text", delta: "One moment." },
      done([noteBlock]),
    ];
    const { shown, row } = await turn(new AnthropicAdapter({ model: MODEL, transport: transport([() => mixed], []) }), [user]);
    const said = `Starting the server.\n\n${NOTE}\n\nIt is up. Opening the page.\n\nOne moment.`;
    expect(shown).toBe(said);
    expect(row!.content).toMatchObject({ text: said, textWithoutUpdates: "Starting the server.One moment." });
  });

  it("a step with no update keeps no second copy of its text", async () => {
    const plain: Ev[] = [{ type: "text", delta: "Starting the server." }, call, done([reasoning])];
    const { row } = await turn(new AnthropicAdapter({ model: MODEL, transport: transport([() => plain], []) }), [user]);
    expect(row!.content).toMatchObject({ text: "Starting the server." });
    expect("textWithoutUpdates" in (row!.content as object)).toBe(false);
  });
});

describe("what goes back to the model", () => {
  const step: Ev[] = [{ type: "text", delta: "Starting the server." }, { type: "progress_update", delta: NOTE }, call, done([reasoning, noteBlock])];
  const end: Ev[] = [{ type: "text", delta: "done" }, { type: "done", stopReason: "end_turn" }];
  const assistantOf = (req: AnthropicTransportRequest) => req.messages.find((m) => m.role === "assistant")!;

  it("on the next step of the loop: the thinking blocks, and only the text the model wrote as text", async () => {
    const seen: AnthropicTransportRequest[] = [];
    const a = new AnthropicAdapter({ model: MODEL, transport: transport([() => step, () => end], seen) });
    const { row } = await turn(a, [user]);
    await turn(a, [user, row!, toolRow]);
    expect(assistantOf(seen[1])).toMatchObject({ content: "Starting the server.", reasoningPayload: [reasoning, noteBlock] });
  });

  it("without the blocks (a later request, another model): the update as text, so the model still has what it told the user", async () => {
    const seen: AnthropicTransportRequest[] = [];
    const a = new AnthropicAdapter({ model: MODEL, transport: transport([() => step, () => end], seen) });
    const { row } = await turn(a, [user]);
    const next: CanonicalMessage = { messageId: "u2", role: "user", content: { text: "and now?" } };
    await turn(a, [user, row!, toolRow, next]);
    const sent = assistantOf(seen[1]);
    expect(sent.content).toBe(`Starting the server.\n\n${NOTE}`);
    expect(sent.reasoningPayload).toBeUndefined();
  });

  it("when the API refuses the blocks, the step is sent again with the update as text", async () => {
    const seen: AnthropicTransportRequest[] = [];
    const refuse: Ev[] = [{ type: "error", code: "transport_error", message: "Anthropic 400: messages.1.content.0: Invalid `signature` in `thinking` block" }, { type: "done" }];
    const a = new AnthropicAdapter({ model: MODEL, transport: transport([() => step, (req) => (req.messages.some((m) => m.reasoningPayload) ? refuse : end)], seen) });
    const { row } = await turn(a, [user]);
    await turn(a, [user, row!, toolRow]);
    expect(seen).toHaveLength(3);
    expect(assistantOf(seen[2]).content).toBe(`Starting the server.\n\n${NOTE}`);
  });
});
