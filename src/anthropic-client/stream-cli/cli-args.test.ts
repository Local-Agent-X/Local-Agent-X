import { describe, it, expect } from "vitest";
import { buildCliArgs } from "./cli-args.js";

function disallowedOf(args: string[]): string[] {
  const i = args.indexOf("--disallowed-tools");
  return i >= 0 ? args[i + 1].split(",") : [];
}

describe("buildCliArgs — native search gating", () => {
  it("a turn that searches on Claude's search: allows native WebSearch and forces it by disallowing the MCP search tool", () => {
    const disallowed = disallowedOf(buildCliArgs({ model: "m", textOnlyMode: false, providerSearch: true }));
    expect(disallowed).not.toContain("WebSearch");
    expect(disallowed).toContain("mcp__lax__web_search");
    // Fetch stays on LAX's gated path: native WebFetch blocked, MCP fetch left alone.
    expect(disallowed).toContain("WebFetch");
    expect(disallowed).not.toContain("mcp__lax__web_fetch");
  });

  it("a turn that may not (strict web access, or no search offered): native search off, LAX's MCP search left on", () => {
    const disallowed = disallowedOf(buildCliArgs({ model: "m", textOnlyMode: false, providerSearch: false }));
    expect(disallowed).toContain("WebSearch");
    expect(disallowed).not.toContain("mcp__lax__web_search");
  });

  it("text/plan mode: native set stays fully off, no MCP search override", () => {
    const disallowed = disallowedOf(buildCliArgs({ model: "m", textOnlyMode: true, providerSearch: true }));
    expect(disallowed).toContain("WebSearch");
    expect(disallowed).not.toContain("mcp__lax__web_search");
  });
});
