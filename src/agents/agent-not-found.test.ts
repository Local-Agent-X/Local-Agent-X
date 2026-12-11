// An unknown role used to fail with "Check AgentCatalog.list()", a name the
// model cannot call, so it had to list the catalog and try again (and the
// system prompt told it to list first, every time). The error now names the
// roles that exist.
import { describe, it, expect, vi } from "vitest";

let roster: Array<{ role: string }> = [];
vi.mock("./catalog.js", () => ({
  AgentCatalog: { getInstance: () => ({ get: () => undefined, list: () => roster }) },
}));

import { AgentNotFoundError, invokeAgent } from "./invoke.js";

describe("spawning a role that does not exist", () => {
  it("names each role that does, once", () => {
    roster = [{ role: "researcher" }, { role: "worker" }, { role: "researcher" }];
    expect(() => invokeAgent("reseacher", "look into x")).toThrow(
      'No agent definition found for "reseacher". Roles you can spawn: researcher, worker.',
    );
  });

  it("says the catalog is empty instead of listing nothing", () => {
    roster = [];
    expect(() => invokeAgent("researcher", "x")).toThrow(/catalog is empty\. Add an agent with agent_create/);
  });

  it("is still an AgentNotFoundError, which agent_spawn returns as its error", () => {
    roster = [{ role: "worker" }];
    try { invokeAgent("ghost", "x"); } catch (e) { expect(e).toBeInstanceOf(AgentNotFoundError); return; }
    throw new Error("did not throw");
  });
});
