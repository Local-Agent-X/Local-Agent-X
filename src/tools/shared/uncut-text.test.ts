// What an agent writes for the user or another agent is delivered whole, or the
// call is refused and names the limit. Never cut with a success result.
import { afterAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolDefinition } from "../../types.js";

const dir = mkdtempSync(join(tmpdir(), "lax-uncut-text-"));
vi.mock("../../lax-data-dir.js", async (original) => ({ ...(await original<object>()), getLaxDir: () => dir }));
vi.mock("../card-picture.js", () => ({ findCardPicture: vi.fn(async () => null) }));

const { ACTION_MAX_CHARS, ASK_MAX_CHARS, wrapUpTool } = await import("../wrap-up.js");
const { sessionStartTool, SESSION_BRIEF_MAX, SESSION_TITLE_MAX } = await import("../session-start-tool.js");
const { showCardTool } = await import("../show-card.js");
const { taskTools } = await import("../task-tools.js");
const { workNoteTool } = await import("../../agency/work-note-tool.js");
const { NOTE_TEXT_MAX } = await import("../../agency/handover-notes.js");
const { overLimitRefusal } = await import("./uncut-text.js");

const updatePlan = taskTools.find((t) => t.name === "update_plan")!;
const x = (n: number) => "x".repeat(n);

afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

describe("wrap_up's question", () => {
  // Scan Progress, 2026-12-26: shown up to "Closing them all kee", above a "Yes, close them" button.
  it("is shown whole past the 120 characters it used to be cut at", async () => {
    const ask = "For failed scans already in the log with no member, I can't tell deleted people from new customers. " +
      "Closing them all keeps the log clean but also hides real new customers. Close them?";
    const actions = ["Yes, close every one of them now", "Show me the list first"];
    const r = await wrapUpTool.execute({ recap: "Done.", ask, actions, _sessionId: "uncut-ask" });
    expect(r.isError).toBeFalsy();
    expect(r.metadata?.wrapUp).toEqual({ recap: "Done.", ask, actions });
  });

  it("sends back a third button instead of dropping it", async () => {
    const r = await wrapUpTool.execute({ recap: "Done.", ask: "Which?", actions: ["A", "B", "C"], _sessionId: "uncut-ask" });
    expect(r.isError).toBe(true);
    expect(r.metadata).toBeUndefined();
    expect(r.content).toContain("3 buttons");
  });
});

describe("text over a tool's limit is refused by name, with nothing delivered", () => {
  const cases: Array<[string, ToolDefinition, Record<string, unknown>, string]> = [
    ["wrap_up ask", wrapUpTool, { recap: "Done.", ask: x(ASK_MAX_CHARS + 1) }, "`ask`"],
    ["wrap_up button", wrapUpTool, { recap: "Done.", ask: "Go?", actions: ["Yes", x(ACTION_MAX_CHARS + 1)] }, "`actions[1]`"],
    ["session_start title", sessionStartTool, { title: x(SESSION_TITLE_MAX + 1), brief: "b" }, "`title`"],
    ["session_start brief", sessionStartTool, { title: "t", brief: x(SESSION_BRIEF_MAX + 1) }, "`brief`"],
    ["session_start folder", sessionStartTool, { title: "t", brief: "b", folder: x(65) }, "`folder`"],
    ["show_card title", showCardTool, { title: x(201) }, "`title`"],
    ["show_card fact", showCardTool, { title: "t", facts: [{ label: "Price", value: x(81) }] }, "`facts[0].value`"],
    ["update_plan step", updatePlan, { items: [{ content: "ok" }, { content: x(201) }] }, "`items[1].content`"],
    ["work_note text", workNoteTool, { text: x(NOTE_TEXT_MAX + 1) }, "`text`"],
  ];
  it.each(cases)("%s", async (_name, tool, args, named) => {
    const r = await tool.execute({ ...args, _sessionId: "uncut-limits" });
    expect(r.isError).toBe(true);
    expect(r.metadata).toBeUndefined();
    expect(r.content).toContain(named);
  });
});

describe("overLimitRefusal", () => {
  it("names every argument over its limit, and none that fits", () => {
    expect(overLimitRefusal([{ name: "a", value: ` ${x(5)} `, max: 5 }, { name: "b", value: undefined, max: 5 }])).toBeNull();
    const refusal = overLimitRefusal([{ name: "a", value: x(6), max: 5 }, { name: "b", value: "ok", max: 5 }, { name: "c", value: x(9), max: 8 }]);
    expect(refusal).toContain("`a` is 6 characters and the limit is 5");
    expect(refusal).toContain("`c` is 9 characters and the limit is 8");
    expect(refusal).not.toContain("`b`");
  });
});
