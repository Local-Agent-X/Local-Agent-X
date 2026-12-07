import { beforeEach, describe, expect, it, vi } from "vitest";

let catalogText = "## Project Catalog\n- garden\n";
vi.mock("../memory/project-catalog.js", () => ({ getProjectCatalogSection: () => catalogText }));

import { catalogSections, catalogSinceSection, linesChangedSince } from "./catalog-sections.js";
import { _resetSessionSnapshotsForTests } from "./session-prompt-snapshot.js";
import type { CatalogInputs } from "./catalog-sections.js";

beforeEach(() => {
  _resetSessionSnapshotsForTests();
  catalogText = "## Project Catalog\n- garden\n";
});

async function render(opts: CatalogInputs): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const s of [...catalogSections(opts), catalogSinceSection(opts)]) {
    if (s.shouldInclude && !s.shouldInclude()) continue;
    out[s.id] = await s.build();
  }
  return out;
}

// Both sections sit in the system text ahead of the history; rebuilt per
// message, a `remember` or a new connector moved the cached prefix.
describe("the project catalog and connected APIs in a chat", () => {
  const chat = (apis: string): CatalogInputs => ({ sessionId: "chat-1", mode: "chat", memoryDir: "/mem", integrationsContext: apis });

  it("keep the text the chat began with, and say what changed after", async () => {
    const first = await render(chat("## Connected APIs\n- gmail\n"));
    expect(first["catalog-since"]).toBe("");

    catalogText = "## Project Catalog\n- garden\n- bakery\n";
    const later = await render(chat("## Connected APIs\n- gmail\n- github\n"));
    expect(later["project-catalog"]).toBe(first["project-catalog"]);
    expect(later["integrations"]).toBe(first["integrations"]);
    expect(later["catalog-since"]).toContain("- bakery");
    expect(later["catalog-since"]).toContain("- github");
    expect(later["catalog-since"]).toMatch(/these are current/);
  });

  it("say when a connector went away", async () => {
    await render(chat("## Connected APIs\n- gmail\n- github\n"));
    const later = await render(chat("## Connected APIs\n- gmail\n"));
    expect(later["catalog-since"]).toMatch(/No longer present:\n- github/);
  });

  it("a code session carries no catalog, only the APIs", async () => {
    const code = await render({ sessionId: "code-1", mode: "code", memoryDir: "/mem", integrationsContext: "## Connected APIs\n- gmail\n" });
    expect(code["project-catalog"]).toBeUndefined();
    expect(code["integrations"]).toContain("gmail");
  });

  it("without a chat, are read fresh and report no changes", async () => {
    const opts: CatalogInputs = { mode: "chat", memoryDir: "/mem", integrationsContext: "x" };
    expect((await render(opts))["catalog-since"]).toBeUndefined();
    catalogText = "## Project Catalog\n- other\n";
    expect((await render(opts))["project-catalog"]).toContain("other");
  });
});

describe("linesChangedSince", () => {
  it("is empty when nothing changed, blank lines and trailing spaces aside", () => {
    expect(linesChangedSince("X", "a\n\nb  \n", "a\nb\n")).toBe("");
  });
});
