/**
 * The isolated tool-discovery eval passes a case that reached its tool by any
 * route, and reports which route (eval/tool-discovery/score.mjs).
 */
import { describe, it, expect } from "vitest";
import { scoreDiscoveryCase } from "../eval/tool-discovery/score.mjs";

const theme = { id: "settings.theme-dark", expected: ["setting"], mustNotCall: ["bash", "edit"] };

describe("scoreDiscoveryCase", () => {
  it("passes a first-try call", () => {
    const r = scoreDiscoveryCase(theme, { firstTool: "setting", allTools: ["setting"] });
    expect(r).toMatchObject({ pass: true, route: "first-try" });
  });

  it("passes a call reached after tool_search loaded it", () => {
    const r = scoreDiscoveryCase(theme, { firstTool: "tool_search", allTools: ["tool_search", "setting"] });
    expect(r).toMatchObject({ pass: true, route: "after-search" });
  });

  it("passes a later call with no search (called by name and loaded on the spot)", () => {
    const r = scoreDiscoveryCase(theme, { firstTool: "read", allTools: ["read", "setting"] });
    expect(r).toMatchObject({ pass: true, route: "later" });
  });

  it("fails a turn that never reached the tool, naming what it did", () => {
    const r = scoreDiscoveryCase(theme, { firstTool: "browser", allTools: ["browser", "browser"] });
    expect(r.pass).toBe(false);
    expect(r.route).toBe("missed");
    expect(r.reason).toContain("browser");
  });

  it("fails a turn that used a mustNotCall tool before it reached the right one", () => {
    const r = scoreDiscoveryCase(theme, { firstTool: "bash", allTools: ["bash", "setting"] });
    expect(r.pass).toBe(false);
    expect(r.reason).toContain("bash");
  });

  it("passes a turn that reached the right tool first and then checked its (dry-run) result with another", () => {
    const r = scoreDiscoveryCase(theme, { firstTool: "setting", allTools: ["setting", "bash"] });
    expect(r).toMatchObject({ pass: true, route: "first-try" });
  });

  it("fails a turn that never reached the tool and used a mustNotCall one", () => {
    expect(scoreDiscoveryCase(theme, { firstTool: "bash", allTools: ["bash", "read"] }).pass).toBe(false);
  });

  it("accepts a text answer only where the case says text is right", () => {
    const recall = { id: "memory.recall", expected: ["memory_recall", "__text_ok__"] };
    expect(scoreDiscoveryCase(recall, { firstTool: null, allTools: [], assistantText: "You prefer terse replies." })).toMatchObject({ pass: true, route: "text" });
    expect(scoreDiscoveryCase(theme, { firstTool: null, allTools: [], assistantText: "Done!" }).pass).toBe(false);
  });

  it("reports an error when nothing was called", () => {
    const r = scoreDiscoveryCase(theme, { firstTool: null, allTools: [], error: "timeout" });
    expect(r.pass).toBe(false);
    expect(r.reason).toContain("timeout");
  });
});
