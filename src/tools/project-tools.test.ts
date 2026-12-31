/**
 * project_create — brief seeding + onboarding-interview nudge.
 *
 * The interview itself is the agent's normal conversation loop; what the tool
 * owns is (1) seeding the brief from the summary and (2) telling the agent to
 * run the interview and record answers via project_brief_update. Both are
 * verified here.
 *
 * LAX_DATA_DIR must be set before agent-store/paths.ts loads (PROJECTS_FILE is
 * a load-time const), so the store + brief modules are imported dynamically
 * after the env is pointed at a temp dir.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
vi.mock("../memory/promotion-gate.js", async () => {
  const actual = await vi.importActual<typeof import("../memory/promotion-gate.js")>("../memory/promotion-gate.js");
  return {
    ...actual,
    promotionContextFromToolArgs: (_args: unknown, request: { content: string; target: string; source: string }) =>
      actual.createInternalMemoryContext(request.content, request.target, request.source),
  };
});
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let dataDir: string;

beforeAll(() => {
  dataDir = mkdtempSync(join(tmpdir(), "lax-proj-tools-"));
  process.env.LAX_DATA_DIR = dataDir;
});

afterAll(() => {
  delete process.env.LAX_DATA_DIR;
  try { rmSync(dataDir, { recursive: true, force: true }); } catch {}
});

describe("project_create — onboarding", () => {
  it("seeds the brief from summary and nudges the interview", async () => {
    const { createProjectTools } = await import("./project-tools.js");
    const { readProjectBrief } = await import("../memory/project-brief.js");
    const { ProjectStore } = await import("../agent-store/index.js");

    const create = createProjectTools().find((t) => t.name === "project_create")!;
    const res = await create.execute({
      name: "Initech Dallas",
      summary: "Retail software business. Goal: $1M revenue this year.",
    });

    expect(res.isError).toBeFalsy();
    expect(String(res.content)).toMatch(/interview the user/i);
    expect(String(res.content)).toContain("project_brief_update");
    expect(String(res.content)).toContain("Brief started from your summary");

    const project = ProjectStore.getInstance().findByName("Initech Dallas")!;
    expect(project).toBeTruthy();
    const brief = await readProjectBrief(project.id, join(dataDir, "memory"));
    expect(brief).toContain("Overview");
    expect(brief).toContain("$1M revenue");
    // The seeded root heading is the project name, so later ## sections merge.
    expect(brief).toContain("# Initech Dallas");
  });

  it("still nudges the interview when no summary is given (no brief seeded)", async () => {
    const { createProjectTools } = await import("./project-tools.js");
    const create = createProjectTools().find((t) => t.name === "project_create")!;
    const res = await create.execute({ name: "Bare Project" });

    expect(String(res.content)).toMatch(/interview the user/i);
    expect(String(res.content)).not.toContain("Brief started from your summary");
  });
});

describe("a brief that does not keep a line says so", () => {
  const RULES = "- Never greet Peter in Spanish\n- Greet Peter in Spanish";
  const NOT_KEPT = /NOT kept: "Greet Peter in Spanish"\. The file says "Never greet Peter in Spanish".*Ask the user which one stands/;

  it("on an update, and says nothing of it when all was kept", async () => {
    const { createProjectTools } = await import("./project-tools.js");
    const run = async (name: string, args: Record<string, unknown>) => String((await createProjectTools().find((t) => t.name === name)!.execute(args)).content);
    await run("project_create", { name: "Greetings" });
    expect(await run("project_brief_update", { project: "Greetings", content: "## Rules\n- Never greet Peter in Spanish" })).toBe("Updated brief for 'Greetings'.");
    expect(await run("project_brief_update", { project: "Greetings", content: "## More\n- Greet Peter in Spanish" })).toMatch(NOT_KEPT);
  });

  it("when a new project's summary holds both", async () => {
    const { createProjectTools } = await import("./project-tools.js");
    const created = await createProjectTools().find((t) => t.name === "project_create")!.execute({ name: "Both Ways", summary: RULES });
    expect(String(created.content)).toMatch(NOT_KEPT);
  });
});
