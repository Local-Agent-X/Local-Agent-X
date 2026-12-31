// A mid-turn message the page wrote around: the drain keeps which pieces the
// owner typed, and the gates still find its row, so it never stands in for the
// message that opened the turn.
import { afterEach, expect, it, vi } from "vitest";
import type { OpMessageRow } from "../types.js";

const rows: OpMessageRow[] = [];
vi.mock("../store.js", () => ({ appendOpMessage: (row: OpMessageRow) => { rows.push(row); }, readOpMessages: () => rows, readOpTurns: () => [] }));
vi.mock("../event-emitter.js", () => ({ emit: () => {} }));
vi.mock("../../ops/session-bridge.js", async (importOriginal) => ({ ...await importOriginal<typeof import("../../ops/session-bridge.js")>(), getSessionForOp: () => "sess-parts" }));

import { drainInjectsIntoTurn } from "./inject-drain.js";
import { MID_TURN_TEXT_PREFIX } from "../public/message-ids.js";
import { pushInject } from "../../agent-loop/inject-queue.js";
import { answeredOwnerMessage, newestOwnerMessage, noteOwnerMessage, ownerMessageAt, takeTypedMidTurn } from "../../session/turn-starter.js";
import { ownerTyped, ownerTypedPieces } from "../../tool-execution/unnamed-delete-gate.js";
import type { Op } from "../../ops/types.js";

const op = { id: "op-parts", type: "chat_turn" } as Op;
const LIST = "Attached files:\n- plan.txt (3 bytes)";
afterEach(() => { rows.length = 0; takeTypedMidTurn(op.id); });

it.each<[string, string, string[] | undefined, string[]]>([
  ["the typed piece only", `${LIST}\n\nmake it blue`, ["make it blue"], ["make it blue"]],
  ["each piece by itself", `make it\n${LIST}\nblue`, ["make it", "blue"], ["make it", "blue"]],
  ["none", LIST, [], []],
  ["all of it when nothing is said of pieces", `${LIST}\n\nmake it blue`, undefined, [`${LIST}\n\nmake it blue`]],
])("counts as typed %s", (_name, message, typedParts, typed) => {
  pushInject("sess-parts", message, "inj-1", undefined, undefined, true, undefined, typedParts);
  drainInjectsIntoTurn(op, 1);
  expect((rows[0].content as { text: string }).text).toBe(`${MID_TURN_TEXT_PREFIX}${message}`);

  const ctx = { priorMessages: [{ role: "user" as const, content: "opener" }, { role: "user" as const, content: message }], callContext: "local", sessionId: "sess-parts", operationId: op.id };
  expect(ownerTypedPieces(ctx, "turn")).toEqual(typed);
  expect(ownerTypedPieces(ctx, "chat")).toEqual(["opener", ...typed]);
  expect(ownerTyped(ctx)).toBe(["opener", ...typed].join("\n"));
  expect(takeTypedMidTurn(op.id)).toEqual(typed);
});

it("a message keeps its place among the owner's from when it arrived, not from when it is read", () => {
  pushInject("sess-parts", "back to tea", "inj-2", undefined, undefined, true, undefined, undefined, undefined, noteOwnerMessage());
  const arrived = Date.now();
  while (Date.now() <= arrived); // It is read a moment later.
  noteOwnerMessage(); // Meanwhile, in another chat.
  drainInjectsIntoTurn(op, 1);
  expect(answeredOwnerMessage("sess-parts", op.id)).toBe(newestOwnerMessage() - 1);
  expect(ownerMessageAt(answeredOwnerMessage("sess-parts", op.id))).toBeLessThanOrEqual(arrived);
});
