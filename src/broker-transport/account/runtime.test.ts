// The app's own account manager: a phone disconnected for good ends the broker presence.
import { expect, it, vi } from "vitest";

const built = vi.hoisted(() => ({ deps: null as { onUnpaired?: () => void } | null }));
vi.mock("./account-manager.js", () => ({ AgentxosAccountManager: class { constructor(deps: object) { built.deps = deps; } } }));

import { getAccountManager, stopBrokerPresence } from "./runtime.js";

it("no phone any more stops the presence", () => {
  getAccountManager();
  expect(built.deps?.onUnpaired).toBe(stopBrokerPresence);
});
