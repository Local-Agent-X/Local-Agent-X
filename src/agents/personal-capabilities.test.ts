// What a personal agent can be given (personal-capabilities.ts), and what a
// model's suggestion for a new one may contain (personal-capability-suggest.ts).
import { describe, expect, it } from "vitest";
import { toolsTagged } from "../tool-registry.js";
import {
  CAPABILITIES, baseTools, capabilityCatalog, grantableTools, parseAgentTools, parseCapabilityIds, toolsForCapabilities,
} from "./personal-capabilities.js";
import { parseSuggestions, suggestCapabilities } from "./personal-capability-suggest.js";

describe("the capabilities an agent can be given", () => {
  it("each names tags that carry at least one tool, and ids are unique", () => {
    expect(new Set(CAPABILITIES.map((c) => c.id)).size).toBe(CAPABILITIES.length);
    for (const capability of CAPABILITIES) expect(toolsTagged(...capability.tags).length, capability.id).toBeGreaterThan(0);
  });

  it("never grants storing or listing secrets, installing updates, or the project-team tools", () => {
    const grantable = new Set(grantableTools());
    for (const tool of toolsTagged("secret-store", "updates", "issues", "team", "project-brief")) expect(grantable.has(tool), tool).toBe(false);
  });

  it("the starting kit is always in what a set of capabilities grants", () => {
    expect(toolsForCapabilities([])).toEqual(baseTools());
    expect(toolsForCapabilities(["office"])).toEqual(expect.arrayContaining([...baseTools(), "spreadsheet", "document"]));
  });

  it("a tool list keeps the starting kit and refuses what cannot be given", () => {
    expect(parseAgentTools(["spreadsheet"])).toEqual(expect.arrayContaining([...baseTools(), "spreadsheet"]));
    expect(parseAgentTools(["request_secret"])).toEqual({ error: "A personal agent cannot be given: request_secret" });
    expect(parseAgentTools("all")).toHaveProperty("error");
    expect(parseCapabilityIds(["office", "office"])).toEqual(["office"]);
    expect(parseCapabilityIds(["root"])).toHaveProperty("error");
  });

  it("the catalog marks the starting kit and the capabilities a user must pick themselves", () => {
    const catalog = capabilityCatalog();
    expect(catalog.filter((c) => c.base).map((c) => c.id)).toEqual(["web", "memory", "tasks"]);
    expect(catalog.filter((c) => c.sensitive).map((c) => c.id)).toEqual(expect.arrayContaining(["shell"]));
  });
});

describe("a model's suggestion for a new agent", () => {
  it("keeps known, non-starting capabilities once each, and flags the sensitive ones", () => {
    const answer = 'Here you go: [{"id":"office","why":"invoices are PDFs"},{"id":"office"},{"id":"web","why":"x"},{"id":"root"},{"id":"shell","why":"run scripts"}]';
    expect(parseSuggestions(answer)).toEqual([
      { id: "office", why: "invoices are PDFs", sensitive: false },
      { id: "shell", why: "run scripts", sensitive: true },
    ]);
  });

  it("an answer that is not a list, or no answer, suggests nothing", async () => {
    expect(parseSuggestions("I think office")).toEqual([]);
    expect(parseSuggestions(null)).toEqual([]);
    expect(await suggestCapabilities("Enter invoices", async () => null)).toEqual([]);
    expect(await suggestCapabilities("  ", async () => { throw new Error("not called"); })).toEqual([]);
  });

  it("asks the model with the job fenced as text to judge", async () => {
    let prompt = "";
    await suggestCapabilities("Enter invoices into Thrive", async (opts) => { prompt = opts.prompt; return "[]"; });
    expect(prompt).toContain("<job>\nEnter invoices into Thrive\n</job>");
    expect(prompt).toContain("- office: Office documents.");
    expect(prompt).not.toContain("- web:");
  });
});
