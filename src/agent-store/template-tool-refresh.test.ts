// A built-in template's tools follow its code default, and the user's own
// changes to them stay (template-tool-refresh.ts). Replaces the one-off
// migrations that pushed each new default tool to existing installs.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";

import { refreshTemplateTools } from "./template-tool-refresh.js";
import { AgentTemplateStore } from "./template-store.js";
import { builtInTemplateDefaults } from "./template-defaults.js";
import { templatesFile } from "./paths.js";

describe("refreshTemplateTools", () => {
  it("adds a tool the default gained, and records it as seen", () => {
    const t = { allowedTools: ["read", "write"], defaultToolsSeen: ["read", "write"] };
    expect(refreshTemplateTools(t, ["read", "write", "pdf"])).toEqual({ added: ["pdf"], removed: [] });
    expect(t).toEqual({ allowedTools: ["read", "write", "pdf"], defaultToolsSeen: ["read", "write", "pdf"] });
  });

  it("keeps a tool the user removed removed, and one the user added", () => {
    const t = { allowedTools: ["read", "telegram_send"], defaultToolsSeen: ["read", "bash"] };
    expect(refreshTemplateTools(t, ["read", "bash"])).toBeNull();
    expect(t.allowedTools).toEqual(["read", "telegram_send"]);
  });

  it("drops a seen tool the default dropped, and only that one", () => {
    const t = { allowedTools: ["list_directory", "read", "telegram_send"], defaultToolsSeen: ["list_directory", "read"] };
    expect(refreshTemplateTools(t, ["read", "glob"])).toEqual({ added: ["glob"], removed: ["list_directory"] });
    expect(t.allowedTools).toEqual(["read", "telegram_send", "glob"]);
  });

  it("brings a template saved before the record up to its default, removing nothing", () => {
    const t: { allowedTools: string[]; defaultToolsSeen?: string[] } = { allowedTools: ["read", "list_directory"] };
    expect(refreshTemplateTools(t, ["read", "docx"])).toEqual({ added: ["docx"], removed: [] });
    expect(t).toEqual({ allowedTools: ["read", "list_directory", "docx"], defaultToolsSeen: ["read", "docx"] });
  });

  it("is null once a template is current", () => {
    const t = { allowedTools: ["read"], defaultToolsSeen: ["read"] };
    expect(refreshTemplateTools(t, ["read"])).toBeNull();
  });
});

describe("the template store", () => {
  afterEach(() => {
    rmSync(templatesFile(), { force: true });
    AgentTemplateStore._resetForTest();
  });

  const worker = () => builtInTemplateDefaults().find((d) => d.id === "builtin-worker")!;

  it("seeds each built-in with what it has seen", () => {
    AgentTemplateStore._resetForTest();
    rmSync(templatesFile(), { force: true });
    const t = AgentTemplateStore.getInstance().get("builtin-worker")!;
    expect(t.defaultToolsSeen).toEqual(worker().allowedTools);
  });

  it("gives a saved built-in the tools its default gained, and keeps the user's removal across loads", () => {
    const defaults = worker().allowedTools;
    const [gained, removedByUser] = defaults;
    const saved = { ...worker(), allowedTools: defaults.filter((tool) => tool !== gained && tool !== removedByUser),
      defaultToolsSeen: defaults.filter((tool) => tool !== gained), createdAt: 1, updatedAt: 1 };
    writeFileSync(templatesFile(), JSON.stringify([saved]));
    AgentTemplateStore._resetForTest();

    const t = AgentTemplateStore.getInstance().get("builtin-worker")!;
    expect(t.allowedTools).toContain(gained);
    expect(t.allowedTools).not.toContain(removedByUser);
    expect(existsSync(templatesFile()) && JSON.parse(readFileSync(templatesFile(), "utf8"))[0].defaultToolsSeen).toEqual(defaults);

    AgentTemplateStore._resetForTest();
    expect(AgentTemplateStore.getInstance().get("builtin-worker")!.allowedTools).not.toContain(removedByUser);
  });
});
