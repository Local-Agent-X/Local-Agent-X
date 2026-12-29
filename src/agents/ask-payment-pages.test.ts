// A page where one agent began to pay is one for the agent it asked, and for
// whoever its answer goes to: by a personal agent's question and a sub-agent's end.
import { beforeEach, expect, it, vi } from "vitest";

const passed = vi.hoisted(() => vi.fn());
vi.mock("../browser/payment-memory.js", async (original) => ({ ...(await original() as object), passOnPaymentSites: passed }));

import { pushCompletionToParent } from "../agency/handler-completion.js";
import { carryAnswerLineage, carryRequestLineage } from "./personal-ask-lineage.js";

beforeEach(() => passed.mockClear());

it("goes with a question and comes back with the answer", () => {
  carryRequestLineage("asker", "run");
  expect(passed.mock.calls).toEqual([["asker", "run"]]);
  carryAnswerLineage("run", "asker");
  expect(passed.mock.calls[1]).toEqual(["run", "asker"]);
});

it("comes back from a sub-agent that has ended", () => {
  pushCompletionToParent({ id: "a1", name: "a", parentSessionId: "parent-pay", runSessionId: "child-pay" } as never, "succeeded", "done");
  expect(passed.mock.calls).toEqual([["child-pay", "parent-pay"]]);
});
