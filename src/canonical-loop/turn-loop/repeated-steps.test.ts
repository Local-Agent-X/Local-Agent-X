import { describe, expect, it } from "vitest";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import { MISSING_TOOL_OUTPUT } from "../../codex-message-convert.js";
import { REPEATED_CALL_NOTE } from "../../tool-execution/repeated-call-note.js";
import { historySeedRows } from "../chat-runner/seed-messages.js";
import { opMessageRowToChatParam } from "../chat-runner/message-convert.js";
import type { CanonicalMessage } from "../contract-types.js";
import type { OpMessageRow } from "../types.js";
import { conversationRows } from "./build-input.js";
import { withoutRepeatedSteps } from "./repeated-steps.js";

const CLAIM = "The stat overlay is the smoking gun: 2,610 particles alive, 0 sprites drawn.";
let n = 0;
interface Said { text?: string; call?: string; result?: unknown; repeats?: number }

/** One step's rows: the reply, and its call's result when there is one. */
function step({ text = CLAIM, call, result, repeats }: Said): CanonicalMessage[] {
  const id = `c${n++}`;
  const base = { turnIdx: n };
  return [
    { ...base, messageId: `a-${id}`, role: "assistant", content: { text, ...(call ? { toolCalls: [{ id, name: "bash", arguments: call }] } : {}), ...(repeats ? { repeats } : {}) } },
    ...(call ? [{ ...base, messageId: `t-${id}`, role: "tool_result", content: { toolCallId: id, result } } as CanonicalMessage] : []),
  ];
}
const user = (text: string, kind?: string): CanonicalMessage => ({ messageId: `u${n++}`, turnIdx: n, role: "user", content: { text, ...(kind ? { kind } : {}) } });
const said = (view: CanonicalMessage[]) => view.filter((m) => m.role === "assistant").map((m) => (m.content as { text: string }).text);
const calls = (view: CanonicalMessage[]) => view.flatMap((m) => ((m.content as { toolCalls?: { arguments: string }[] }).toolCalls ?? []).map((c) => c.arguments));

describe("a loop's copies leave the model's view", () => {
  /** The rows of the chat this was built for (qwen4, 2026-12-31). */
  const stuck = () => [
    user("continue"),
    ...step({ call: "dump", result: "[ok, duration_ms=140]\nkeys" }),
    ...step({ call: "dump", result: `${REPEATED_CALL_NOTE}[ok, duration_ms=140]\nkeys`, repeats: 1 }),
    ...step({ call: "compare", result: "[ok, duration_ms=125]\ncutout differs", repeats: 2 }),
    user("You've produced essentially the same response", "nudge"),
    ...step({ call: "compare", result: "[ok, duration_ms=90]\ncutout differs", repeats: 3 }),
    ...step({ text: "", call: "edit", result: "[error] no match" }),
    ...step({ call: "compare", result: MISSING_TOOL_OUTPUT, repeats: 4 }),
  ];

  it("keeps the reply once, and every call that brought back something new", () => {
    const view = withoutRepeatedSteps(stuck());
    expect(said(view)).toEqual([CLAIM, "", ""]);
    expect(calls(view)).toEqual(["dump", "compare", "edit"]);
    expect(view.filter((m) => m.role === "tool_result")).toHaveLength(3);
  });

  it("leaves a single repeat alone: that is not a loop", () => {
    const rows = [...step({ call: "dump", result: "x" }), ...step({ call: "dump", result: "x", repeats: 1 })];
    expect(withoutRepeatedSteps(rows)).toBe(rows);
  });

  it("each row added leaves what was already shown as it was", () => {
    const rows = stuck();
    let before: CanonicalMessage[] = [];
    let rewrites = 0;
    for (let end = 1; end <= rows.length; end++) {
      if (rows[end]?.role === "tool_result") continue; // a request never goes out between a call and its result
      const view = withoutRepeatedSteps(rows.slice(0, end));
      if (JSON.stringify(view.slice(0, before.length)) !== JSON.stringify(before)) rewrites++;
      before = view;
    }
    expect(rewrites).toBe(1); // when the third copy made it a loop
  });

  it("a call whose result changed is not a repeat", () => {
    const rows = [1, 2, 3].flatMap((v, i) => step({ call: "status", result: `[ok]\n${v} of 9 done`, repeats: i }));
    expect(calls(withoutRepeatedSteps(rows))).toEqual(["status", "status", "status"]);
  });

  it("a picture is never the same result, though its text is", () => {
    const shot = (b64: string) => ({ text: "screenshot taken", images: [{ mime: "image/png", b64 }] });
    const rows = ["one", "two", "three"].flatMap((b, i) => step({ call: "shot", result: shot(b), repeats: i }));
    expect(calls(withoutRepeatedSteps(rows))).toHaveLength(3);
  });

  it("two replies taking turns: each stays once", () => {
    const rows = [
      ...step({ text: "A", call: "a", result: "ra" }), ...step({ text: "B", call: "b", result: "rb" }),
      ...step({ text: "A", call: "a", result: "ra", repeats: 1 }), ...step({ text: "B", call: "b", result: "rb", repeats: 2 }),
    ];
    expect(said(withoutRepeatedSteps(rows))).toEqual(["A", "B"]);
  });

  it("every call kept has its result, and every result its call", () => {
    const view = withoutRepeatedSteps(stuck());
    const made = view.flatMap((m) => ((m.content as { toolCalls?: { id: string }[] }).toolCalls ?? []).map((c) => c.id));
    expect(view.filter((m) => m.role === "tool_result").map((m) => (m.content as { toolCallId: string }).toolCallId)).toEqual(made);
  });

  it("Continue starts from the collapsed view: the saved chat keeps every copy and the next message does not", () => {
    const saved = stuck()
      .map((m, seqInTurn) => opMessageRowToChatParam({ ...m, opId: "op", seqInTurn, createdAt: "" } as OpMessageRow))
      .filter((m): m is ChatCompletionMessageParam => m !== null);
    expect(saved.filter((m) => m.role === "assistant" && m.content === CLAIM)).toHaveLength(5);
    const reloaded = JSON.parse(JSON.stringify(saved)) as ChatCompletionMessageParam[];
    expect(said(conversationRows(historySeedRows("next", reloaded)))).toEqual([CLAIM, "", ""]);
  });
});
