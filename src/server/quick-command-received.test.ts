// A one-word command of drive mode is a key press, not a turn: nothing of it is
// saved, and its message sent again under the same id presses no key again.
import { expect, it, vi } from "vitest";

const pressed = vi.hoisted(() => [] as string[]);
vi.mock("../drive-mode/quick-commands.js", () => ({ liveQuickCommandDeps: () => ({}), runQuickCommand: async (_: string, text: string) => { pressed.push(text); return true; } }));
vi.mock("../phone-push/index.js", async (original) => ({ ...await original<typeof import("../phone-push/index.js")>(), startPhonePush: () => {} }));
vi.mock("../calendar/connectors/store.js", async (original) => ({ ...await original<typeof import("../calendar/connectors/store.js")>(), startCalendarConnectors: () => {} }));
vi.mock("../memory/inbox-recall.js", async (original) => ({ ...await original<typeof import("../memory/inbox-recall.js")>(), startInboxRecall: () => {} }));

import type { ChatHandler } from "../chat-ws/chat-handler.js";
import { isInHand, receiveMessage } from "../chat-ws/received-messages.js";
import { wireWsChat } from "./lifecycle.js";

it("a quick command is in hand no longer once it ran, and is known when sent again", async () => {
  let handler!: ChatHandler;
  const told = vi.fn();
  wireWsChat({ chatWs: { onChat: (h: ChatHandler) => { handler = h; }, emit: told } as never, buildCtx: () => ({}) as never });
  expect(receiveMessage("drive-1", { clientMessageId: "m-1" })).toBe(true);
  await handler("drive-1", "down", [], { clientMessageId: "m-1", typed: true });
  expect(pressed).toEqual(["down"]);
  expect(told.mock.calls).toEqual([["drive-1", { type: "inject_consumed", injectId: "m-1" }]]);
  expect(isInHand("drive-1", ["m-1"])).toBe(false);
  expect(receiveMessage("drive-1", { clientMessageId: "m-1" })).toBe(false);
});
