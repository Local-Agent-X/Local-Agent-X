// The findings a digest shows come from the summary in view, read each time.
import { beforeEach, describe, expect, it } from "vitest";
import type { Op } from "../../ops/types.js";
import type { CanonicalMessage } from "../contract-types.js";
import { clearSummaryCache, noteOpeningSummary, pinSummary } from "./compact-summary-cache.js";
import { buildSituationalAwareness } from "./situational-awareness.js";

const op = { id: "op_findings_in_view", type: "chat_turn", task: "x", lane: "interactive" } as unknown as Op;
const rows = [1, 2, 3].map((i): CanonicalMessage => ({ messageId: `m${i}`, role: "user", content: { text: `m${i}` } }));
const pin = (summary: string) => pinSummary(op.id, rows, 2, summary, { text: summary, range: null });
const digest = async () => (await buildSituationalAwareness(op, 8)) ?? "";

beforeEach(() => clearSummaryCache());

describe("the digest's findings", () => {
  it("come from the summary the chat opened on, until the op has its own", async () => {
    expect(await digest()).not.toContain("Established earlier");
    noteOpeningSummary(op.id, "\n\n[Earlier in this conversation]\nFINDINGS:\n- the parser is fine: parser.test passes");
    expect(await digest()).toContain("- the parser is fine: parser.test passes");

    pin("FINDINGS:\n- the parser fails on CRLF: crlf.test, replaces \"the parser is fine\"");
    expect(await digest()).toContain("the parser fails on CRLF");
    expect(await digest()).not.toContain("parser.test passes");
  });

  it("change with the summary: nothing of the last one is kept", async () => {
    pin("FINDINGS:\n- first");
    expect(await digest()).toContain("- first");
    pin("FINDINGS:\n- second");
    const now = await digest();
    expect(now).toContain("- second");
    expect(now).not.toContain("- first");
  });

  it("a summary that lists none hides none the older one has", async () => {
    noteOpeningSummary(op.id, "FINDINGS:\n- still true");
    pin("CURRENT_TASK_STATE: editing");
    expect(await digest()).toContain("- still true");
  });
});
