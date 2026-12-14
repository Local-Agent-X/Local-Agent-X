import { describe, expect, it } from "vitest";
import { BUILDER_KIT, CODING_KIT, OFFICE_KIT, selectTools, withWayOutTools } from "./tool-kits.js";
import { toolsTagged } from "../tool-registry.js";
import { builtInTemplateDefaults } from "../agent-store/template-defaults.js";

describe("a run with the shell has the tools the shell's refusals send it to", () => {
  it("a shell run that writes gets delete_file and the process tools; one that does not write gets the process tools", () => {
    const coder = withWayOutTools(["read", "write", "edit", "bash", "build_app"]);
    expect(coder).toEqual(expect.arrayContaining(["delete_file", "restore_file", ...toolsTagged("process")]));
    expect(coder.slice(0, 5)).toEqual(["read", "write", "edit", "bash", "build_app"]);
    const reviewer = withWayOutTools(["read", "bash"]);
    expect(reviewer).toEqual(expect.arrayContaining(toolsTagged("process")));
    expect(reviewer).not.toContain("delete_file");
  });

  it("a run without the shell is left as it is, and nothing is added twice", () => {
    expect(withWayOutTools(["read", "write"])).toEqual(["read", "write"]);
    const full = withWayOutTools(["bash", "write", "delete_file", "process_start"]);
    expect(full.filter((n) => n === "delete_file")).toHaveLength(1);
    expect(full.filter((n) => n === "process_start")).toHaveLength(1);
  });

  it("every built-in template that has the shell ends up able to remove what it made and run a long command", () => {
    for (const t of builtInTemplateDefaults()) {
      const tools = withWayOutTools(t.allowedTools);
      if (!tools.includes("bash")) continue;
      expect(tools, t.id).toContain("process_start");
      if (tools.includes("write") || tools.includes("edit")) expect(tools, t.id).toContain("delete_file");
    }
  });
});

describe("a run's way-out tools never reach farther than it does", () => {
  const FAMILIES = new Set([...toolsTagged("process"), ...toolsTagged("file-delete"), ...toolsTagged("file-edit-variant")]);

  it("a read-only run, like the publish gate's reviewer (file-read and file-search), gets nothing", () => {
    const readOnly = toolsTagged("file-read", "file-search");
    expect(withWayOutTools(readOnly)).toEqual(readOnly);
  });

  it("a run that edits gets the edit family a refused sed -i or edit names", () => {
    expect(withWayOutTools(["read", "edit", "bash"])).toEqual(expect.arrayContaining(["bulk_replace", "edit_lines", "multi_edit"]));
    expect(withWayOutTools(["read", "bash"])).not.toContain("bulk_replace");
  });

  it("adds only the process, delete and edit families, each to a run already using its kind, and never a web tool", () => {
    const sets = [["read"], ["read", "bash"], ["read", "write"], ["read", "edit"], ["read", "write", "edit", "bash"], ["web_fetch", "bash"],
      ...builtInTemplateDefaults().map((t) => t.allowedTools)];
    for (const tools of sets) {
      const added = withWayOutTools(tools).filter((name) => !tools.includes(name));
      for (const name of added) expect(FAMILIES.has(name), `${name} for ${tools.join(",")}`).toBe(true);
      expect(added).not.toContain("http_request");
      if (!tools.includes("bash")) expect(added.filter((n) => toolsTagged("process").includes(n))).toEqual([]);
      if (!tools.includes("write") && !tools.includes("edit")) expect(added.filter((n) => toolsTagged("file-delete").includes(n))).toEqual([]);
      if (!tools.includes("edit")) expect(added.filter((n) => toolsTagged("file-edit-variant").includes(n))).toEqual([]);
    }
  });
});

describe("a tool set is chosen by what its tools are for", () => {
  it("selects every tool carrying any of the tags, in table order", () => {
    expect(toolsTagged("file-search")).toEqual(["glob", "grep", "structural_search"]);
    expect(selectTools({ tags: ["file-read", "file-search"] })).toEqual(toolsTagged("file-read", "file-search"));
  });

  it("adds a named exception after the tagged tools and drops a named one", () => {
    expect(selectTools({ tags: ["file-search"], plus: { read: "why" } })).toEqual(["glob", "grep", "structural_search", "read"]);
    expect(selectTools({ tags: ["file-search"], except: { grep: "why" } })).toEqual(["glob", "structural_search"]);
  });

  it("refuses an exception that does nothing or names no tool", () => {
    expect(() => selectTools({ tags: ["file-search"], plus: { grep: "already covered" } })).toThrow(/already cover/);
    expect(() => selectTools({ tags: ["file-search"], except: { read: "not covered" } })).toThrow(/do not cover/);
    expect(() => selectTools({ tags: ["file-search"], plus: { no_such_tool: "dead" } })).toThrow(/no policy row/);
  });

  it("the worker kits are the coding verbs, the builder's web and viewer, and the office umbrellas", () => {
    expect([...CODING_KIT].sort()).toEqual(["bash", "bulk_replace", "delete_file", "edit", "glob", "grep", "read", "restore_file", "review_changes", "structural_search", "write"]);
    expect(BUILDER_KIT.filter((name) => !CODING_KIT.includes(name)).sort()).toEqual(["view_image", "web_fetch", "web_search"]);
    expect([...OFFICE_KIT].sort()).toEqual(["document", "pdf", "presentation", "spreadsheet"]);
  });
});
