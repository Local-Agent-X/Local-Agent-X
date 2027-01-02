// What the routes broadcast when an AI is connected is the frame the phone re-reads its list on.
import { expect, it, vi } from "vitest";
import { isAiConnectionsChangedFrame } from "../../../broker-transport/vendor/index.js";
import { aiConnectionsChanged } from "./sign-in-flows.js";

it("the phone reads its list again on what the desktop sends", () => {
  const broadcastAll = vi.fn();
  aiConnectionsChanged({ broadcastAll });
  expect(isAiConnectionsChangedFrame(broadcastAll.mock.calls[0]?.[0])).toBe(true);
});
