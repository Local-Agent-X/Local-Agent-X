// A project whose build is running is written by that build, not beside it
// (running-build-gate.ts): the write is judged on what is running when it is
// made, never on how the user's message was worded.
import { describe, expect, it } from "vitest";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import type { ToolCallContext } from "./context.js";
import { runningBuildGate, writeIntoRunningBuild, type RunningBuild } from "./running-build-gate.js";
import { toolsTagged } from "../tool-registry.js";

const PROJECT = resolve(tmpdir(), "lax-running-build", "Space Explorer");
const BUILD: RunningBuild = { opId: "op-build-1", projectDir: PROJECT };

type Ended = { result?: { content: string; status?: string; metadata?: { layer?: string; recovery?: string } }; allowed?: boolean };

function call(name: string, args: Record<string, unknown>, operationId = "op-chat"): ToolCallContext & Ended {
  return { tc: { id: "t1", name, arguments: "{}" }, args, sessionId: "chat-1", operationId, msgs: [] } as unknown as ToolCallContext & Ended;
}
const ops: Record<string, unknown> = {
  "op-chat": { contextPack: { routing: {} } },
  "op-builder": { contextPack: { routing: { buildWorker: true } } },
  "op-reviewer": { contextPack: { routing: { buildReviewer: true } } },
};
const facts = (builds: RunningBuild[]) => ({ builds: () => builds, opOf: (id: string) => (ops[id] ?? null) as never });

describe("runningBuildGate", () => {
  it("refuses a chat's write into a project whose build is running, and says how to change the build instead", async () => {
    const ctx = call("write", { path: join(PROJECT, "src", "game.ts"), content: "x" });
    const outcome = await runningBuildGate(ctx, facts([BUILD]));
    expect(outcome.kind).not.toBe("continue");
    expect(ctx.allowed).toBe(false);
    expect(ctx.result?.status).toBe("blocked");
    expect(ctx.result?.metadata?.layer).toBe("app-build");
    expect(ctx.result?.content).toContain("op-build-1");
    expect(ctx.result?.content).toContain("two builders in the same files");
    expect(ctx.result?.metadata?.recovery).toContain("build_decide");
  });

  it.each(["edit", "delete_file"])("refuses %s the same way", async (tool) => {
    const ctx = call(tool, { path: join(PROJECT, "index.html"), old_string: "a", new_string: "b" });
    expect((await runningBuildGate(ctx, facts([BUILD]))).kind).not.toBe("continue");
  });

  it("refuses a shell command that names a file of the project as its output", async () => {
    const ctx = call("bash", { command: `echo done > "${join(PROJECT, "src", "game.ts").replace(/\\/g, "/")}"` });
    expect((await runningBuildGate(ctx, facts([BUILD]))).kind).not.toBe("continue");
  });

  it("lets the same write through when no build is running", async () => {
    const ctx = call("write", { path: join(PROJECT, "src", "game.ts"), content: "x" });
    expect((await runningBuildGate(ctx, facts([]))).kind).toBe("continue");
    expect(ctx.result).toBeUndefined();
  });

  it("lets a write to another project through while this one builds", async () => {
    const ctx = call("write", { path: resolve(PROJECT, "..", "Space Explorer 2", "src", "game.ts"), content: "x" });
    expect((await runningBuildGate(ctx, facts([BUILD]))).kind).toBe("continue");
  });

  it("leaves the project's spec folder to the chat that leads the build", async () => {
    const ctx = call("edit", { path: join(PROJECT, "spec", "ledger.md"), old_string: "a", new_string: "b" });
    expect((await runningBuildGate(ctx, facts([BUILD]))).kind).toBe("continue");
  });

  it.each(["op-builder", "op-reviewer"])("lets the build's own agent (%s) write its project", async (opId) => {
    const ctx = call("write", { path: join(PROJECT, "src", "game.ts"), content: "x" }, opId);
    expect((await runningBuildGate(ctx, facts([BUILD]))).kind).toBe("continue");
  });

  it("does not judge reading, or a command that names no file it writes", async () => {
    expect((await runningBuildGate(call("read", { path: join(PROJECT, "src", "game.ts") }), facts([BUILD]))).kind).toBe("continue");
    expect((await runningBuildGate(call("bash", { command: "npm test", cwd: PROJECT }), facts([BUILD]))).kind).toBe("continue");
  });

  // A build tool answers for the folder itself: run_build_plan refuses a
  // second build of it, device_check appends its verdict to the ledger.
  it("leaves every build tool to its own rules", async () => {
    const buildTools = toolsTagged("app-build", "app-build-spec");
    expect(buildTools).toContain("device_check");
    for (const tool of buildTools) {
      const ctx = call(tool, { project_dir: PROJECT });
      expect((await runningBuildGate(ctx, facts([BUILD]))).kind, tool).toBe("continue");
    }
  });
});

describe("writeIntoRunningBuild", () => {
  it("matches the project however its folder is spelled", () => {
    const spelled = process.platform === "win32" ? `${PROJECT.toUpperCase().replace(/\\/g, "/")}/` : `${PROJECT}/`;
    expect(writeIntoRunningBuild([join(PROJECT, "a.ts")], [{ opId: "o", projectDir: spelled }])?.path).toBe(join(PROJECT, "a.ts"));
  });

  it("does not take a sibling folder that starts with the project's name for the project", () => {
    expect(writeIntoRunningBuild([`${PROJECT}-old${"/"}a.ts`], [BUILD])).toBeNull();
  });

  it("takes a file named spec outside the spec folder for the project's", () => {
    expect(writeIntoRunningBuild([join(PROJECT, "src", "spec", "a.ts")], [BUILD])).not.toBeNull();
    expect(writeIntoRunningBuild([join(PROJECT, "specs.md")], [BUILD])).not.toBeNull();
    expect(writeIntoRunningBuild([join(PROJECT, "spec")], [BUILD])).toBeNull();
  });
});
