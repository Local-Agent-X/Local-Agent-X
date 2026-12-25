/** A Product Build stores what its spec says the app is, beside the app. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const workspace = vi.hoisted(() => ({ dir: "" }));
vi.mock("../config.js", async (importOriginal) => {
  const { join: joinPath } = await import("node:path");
  return {
    ...await importOriginal<typeof import("../config.js")>(),
    workspaceRoot: () => workspace.dir,
    workspacePath: (...segments: string[]) => joinPath(workspace.dir, ...segments),
  };
});

import { storedAppDescription } from "../app-runtime/app-build-brief.js";
import { createBuildPlanKickoff } from "./kickoff.js";

const PLAN = "# Plan\n\n## Phase A\n\n### Chunk 1 — Skeleton\n- **Class:** trunk\n- **Slice:** x\n- **Depends on:** —\n- **Scenarios:** —\n- **Done when:** it builds\n";
const start = vi.fn(() => ({ opId: "op_test", initialMessage: "started" }));
const kickoff = createBuildPlanKickoff({ start });

function project(dir: string, summary?: string): string {
  mkdirSync(join(dir, "spec"), { recursive: true });
  writeFileSync(join(dir, "spec", "plan.md"), PLAN);
  if (summary) writeFileSync(join(dir, "spec", "product.md"), `# Product\n\n${summary}\n\n- a list\n`);
  return dir;
}

beforeEach(() => { workspace.dir = mkdtempSync(join(tmpdir(), "kickoff-description-")); });
afterEach(() => { rmSync(workspace.dir, { recursive: true, force: true }); });

it("stores the spec's summary, and the new one when the app is respecified", async () => {
  const dir = project(join(workspace.dir, "apps", "petbook"), "Keeps a pet's vet visits in one place.");
  expect((await kickoff({ projectDir: "petbook" })).isError).toBeFalsy();
  expect(storedAppDescription(dir)).toBe("Keeps a pet's vet visits in one place.");
  project(dir, "Finds a sitter for a pet.");
  await kickoff({ projectDir: "petbook" });
  expect(storedAppDescription(dir)).toBe("Finds a sitter for a pet.");
});

it("starts without a spec summary, and writes nothing into a project that is not one of the user's apps", async () => {
  project(join(workspace.dir, "apps", "bare"));
  expect((await kickoff({ projectDir: "bare" })).status).toBe("running");
  const elsewhere = project(join(workspace.dir, "code", "tool"), "A command line tool.");
  expect((await kickoff({ projectDir: elsewhere })).status).toBe("running");
  expect(existsSync(join(elsewhere, ".lax-build"))).toBe(false);
});
