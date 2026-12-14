import { describe, it, expect } from "vitest";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import { sortClaimedRefusals } from "./claimed-refusals.js";

/** One bash call and its result, as a run's transcript holds them. */
function bashCall(id: string, command: string, result: string, blocked = false): ChatCompletionMessageParam[] {
  return [
    { role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name: "bash", arguments: JSON.stringify({ command }) } }] },
    { role: "tool", tool_call_id: id, content: result, ...(blocked ? { _block: { reason: "refused" } } : {}) } as ChatCompletionMessageParam,
  ];
}

const kotlin = { check: "npm run check:kotlin", reason: "blocked by Application Control" };

describe("a refusal the worker reports, checked against its run", () => {
  it("is shown by a call that ran the command and was refused by the harness", () => {
    const run = bashCall("c1", "npm run check:kotlin", "[blocked] the shell policy refused it", true);
    expect(sortClaimedRefusals([kotlin], run)).toEqual({ shown: [kotlin], unshown: [] });
  });

  it("is shown by a call whose output carries this machine's refusal", () => {
    const run = bashCall("c1", "npm  run check:kotlin", "Error: tree-sitter-kotlin.node: An Application Control policy has blocked this file.");
    expect(sortClaimedRefusals([kotlin], run).shown).toEqual([kotlin]);
  });

  it("is not shown by a call of the command that simply failed, or by no call of it", () => {
    const failed = bashCall("c1", "npm run check:kotlin", "error: expected ';' at line 4\nexit code 1");
    expect(sortClaimedRefusals([kotlin], failed)).toEqual({ shown: [], unshown: [kotlin] });
    const other = bashCall("c2", "npm run lint", "[blocked]", true);
    expect(sortClaimedRefusals([kotlin], other).unshown).toEqual([kotlin]);
    expect(sortClaimedRefusals([kotlin], []).unshown).toEqual([kotlin]);
  });
});
