/** Each step after the start stands alone: chats are held for the restart sweep
 *  to end, so one that failed before it left them held for good. */
import { afterEach, expect, it, vi } from "vitest";

const ran = vi.hoisted(() => [] as string[]);
vi.mock("../routes/chat/run-chat-turn/orphaned-turn.js", () => ({
  watchOrphanedChatTurns: () => {},
  holdInterruptedChats: () => { ran.push("hold"); throw new Error("no hold"); },
  saveUnansweredTurns: async () => { throw new Error("no save"); },
}));
vi.mock("../tools/build-app-runtime.js", () => ({ restorePersistedAppBuildRuntimes: () => { throw new Error("no restore"); } }));
vi.mock("../canonical-loop/public/interrupted-messages.js", () => ({ noteTurnsFromBefore: () => { ran.push("note"); } }));
vi.mock("../canonical-loop/public/learned-protocols.js", () => ({ reconcileCanonicalLearnedOutcomes: () => { ran.push("last"); return { committed: [] }; } }));
vi.mock("../canonical-loop/index.js", async (original) => ({
  ...await original<typeof import("../canonical-loop/index.js")>(),
  sweepStaleCanonicalOpsCooperatively: async () => { ran.push("sweep"); return []; },
  startRecoveryJanitor: () => {},
}));

import { resetCanonicalRuntime } from "../canonical-loop/index.js";
import { bootstrapCanonicalLoop } from "./canonical-loop-bootstrap.js";

afterEach(() => resetCanonicalRuntime());

it("notes the turns from before at once, and sweeps though the steps before it threw", async () => {
  bootstrapCanonicalLoop(undefined, () => ({}) as never);
  expect(ran).toEqual(["note"]);
  await vi.waitFor(() => expect(ran).toEqual(["note", "hold", "sweep", "last"]));
});
