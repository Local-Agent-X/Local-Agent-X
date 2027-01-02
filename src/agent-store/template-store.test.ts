// `updatedAt` is a personal agent's version (agents/personal.ts), so every
// update must move it, whatever the clock says.
import { rmSync, writeFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AgentTemplateStore } from "./template-store.js";
import { templatesFile } from "./paths.js";
import { builtInTemplateDefaults } from "./template-defaults.js";

const fresh = () => { rmSync(templatesFile(), { force: true }); AgentTemplateStore._resetForTest(); };
beforeEach(fresh);
afterEach(() => { vi.restoreAllMocks(); fresh(); });

const make = () => AgentTemplateStore.getInstance().create({ name: "Steve", role: "steve", description: "", systemPrompt: "", allowedTools: [] });

describe("the stamp an update leaves", () => {
  it("is the time of the update when the clock moved on", () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000);
    const { id } = make();
    clock.mockReturnValue(5_000);
    expect(AgentTemplateStore.getInstance().update(id, { icon: "a" })!.updatedAt).toBe(5_000);
  });

  it("strictly increases within one millisecond and after the clock went back, and is what a reload reads", () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000);
    const { id, updatedAt } = make();
    expect(updatedAt).toBe(1_000);
    const store = AgentTemplateStore.getInstance();
    expect(store.update(id, { icon: "a" })!.updatedAt).toBe(1_001);
    expect(store.update(id, { icon: "b", updatedAt: 1 })!.updatedAt).toBe(1_002);
    clock.mockReturnValue(500);
    expect(store.update(id, { icon: "c" })!.updatedAt).toBe(1_003);
    AgentTemplateStore._resetForTest();
    expect(AgentTemplateStore.getInstance().get(id)!.updatedAt).toBe(1_003);
  });
});

describe("the model a built-in agent runs on", () => {
  const manager = () => AgentTemplateStore.getInstance().get("builtin-manager")!;
  const stored = (model: object) => {
    const template = builtInTemplateDefaults().find((t) => t.id === "builtin-manager")!;
    writeFileSync(templatesFile(), JSON.stringify([{ ...template, ...model, createdAt: 1, updatedAt: 1 }]));
    AgentTemplateStore._resetForTest();
  };

  it("is the user's: no built-in ships naming a provider", () => {
    expect(builtInTemplateDefaults().filter((t) => t.defaultModel)).toEqual([]);
  });

  it.each(["claude-opus-4-7", "claude-opus-4-8"])("a stored Manager loses the %s it shipped with", (model) => {
    stored({ defaultModel: { provider: "anthropic", model } });
    expect(manager().defaultModel).toBeUndefined();
  });

  it("a Manager the user put on another model keeps it", () => {
    const defaultModel = { provider: "anthropic", model: "claude-sonnet-5-5" };
    stored({ defaultModel });
    expect(manager().defaultModel).toEqual(defaultModel);
  });

  it("the same model chosen by the user afterwards stays, over a restart", () => {
    const defaultModel = { provider: "anthropic" as const, model: "claude-opus-4-8" };
    AgentTemplateStore.getInstance().update("builtin-manager", { defaultModel });
    AgentTemplateStore._resetForTest();
    expect(manager().defaultModel).toEqual(defaultModel);
  });
});
