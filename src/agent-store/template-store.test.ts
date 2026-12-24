// `updatedAt` is a personal agent's version (agents/personal.ts), so every
// update must move it, whatever the clock says.
import { rmSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AgentTemplateStore } from "./template-store.js";
import { templatesFile } from "./paths.js";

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
