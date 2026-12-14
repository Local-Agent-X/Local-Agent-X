/**
 * Contract tests for the delegated-worker toolset chooser.
 *
 * The chooser resolves from the live unifiedRegistry singleton (the one
 * source of truth — no second registry is ever constructed here). Each test
 * registers only the tools it needs and unregisters them afterwards, so the
 * registry's contents are exactly what the test declares.
 */
import { afterEach, describe, expect, it } from "vitest";
import type { Audience, ToolDefinition } from "../../types.js";
import { unifiedRegistry } from "../../tools/registry.js";
import {
  BUILD_MUTATION_TOOLS,
  BUILD_REACH_TOOLS,
  delegatedToolsetForOp,
  isDeniedForDelegatedWorker,
  type DelegatedOpLane,
} from "./delegated-toolset.js";
import { WORKER_KITS } from "../../tools/tool-kits.js";
import { WORKTREE_REQUIRED_TOOLS } from "../../security/layer/types.js";

const LANES: readonly DelegatedOpLane[] = ["interactive", "build", "background"];
const WORK_ROOT = "C:/tmp/lax/workspace/apps/proj";
const registered: string[] = [];

function mkTool(name: string, audiences: Audience[]): ToolDefinition {
  return {
    name,
    description: `test tool ${name}`,
    parameters: { type: "object", properties: {} },
    execute: async () => ({ content: "ok" }),
    audiences,
  };
}

function registerAll(names: string[], audiences: Audience[] = ["spawned-agent"]): void {
  for (const name of names) {
    unifiedRegistry.register(mkTool(name, audiences));
    registered.push(name);
  }
}

afterEach(() => {
  for (const name of registered.splice(0)) unifiedRegistry.unregister(name);
});

describe("delegatedToolsetForOp", () => {
  it("keeps the read/web/search core the spawned-agent audience carries", () => {
    const core = ["read", "glob", "grep", "web_search", "web_fetch", "tool_search", "view_image"];
    registerAll(core);

    const names = delegatedToolsetForOp("interactive").map((t) => t.name);

    for (const name of core) expect(names).toContain(name);
  });

  it("never includes spawn/mutation tools without a work root, even when the registry tags them spawned-agent", () => {
    const denied = [
      "op_submit", "op_submit_async", "op_submit_batch", "agent_spawn",
      "mission_schedule_create", "mission_schedule_update",
      "write", "edit", "bash", "ari_file", "process_start",
      "edit_lines", "multi_edit", "bulk_replace", "delete_file",
    ];
    // Adversarial registration: tag every denied tool with the spawned-agent
    // audience so only the subtraction belt can keep it out.
    registerAll(["read", ...denied]);

    for (const lane of LANES) {
      const names = new Set(delegatedToolsetForOp(lane).map((t) => t.name));
      expect(names).toContain("read");
      for (const name of denied) expect(names).not.toContain(name);
    }
  });

  it("returns the read-only belt for every lane without a work root", () => {
    registerAll(["read", "grep", "web_fetch", "tool_search", "op_status"]);

    const [interactive, build, background] = LANES.map((lane) =>
      delegatedToolsetForOp(lane).map((t) => t.name).sort(),
    );

    expect(build).toEqual(interactive);
    expect(background).toEqual(interactive);
  });

  it("build lane with a work root adds the write family and bash, still minus spawn/schedule and the other worktree spellings", () => {
    const stillDenied = [
      "op_submit", "op_submit_async", "op_submit_batch", "agent_spawn",
      "mission_schedule_create", "ari_file", "process_start", "bulk_replace",
    ];
    registerAll(["read", "grep", "write", "edit", "multi_edit", "edit_lines", "bash", ...stillDenied]);
    // delete_file / restore_file carry a main-chat audience in the real map;
    // the build belt must reach them by name, not through the audience.
    registerAll(["delete_file", "restore_file"], ["main-chat"]);

    const tools = delegatedToolsetForOp("build", { workRoot: WORK_ROOT });
    const names = new Set(tools.map((t) => t.name));

    expect(names).toContain("read");
    for (const name of BUILD_MUTATION_TOOLS) expect(names, name).toContain(name);
    for (const name of stillDenied) expect(names, name).not.toContain(name);
    // Registry instances, never fabricated stand-ins.
    for (const tool of tools) expect(unifiedRegistry.get(tool.name)).toBe(tool);
    // The same registration on the read-only lanes keeps the mutation belt out.
    for (const lane of ["interactive", "background"] as const) {
      const readOnly = new Set(delegatedToolsetForOp(lane, { workRoot: WORK_ROOT }).map((t) => t.name));
      for (const name of BUILD_MUTATION_TOOLS) expect(readOnly, `${lane}:${name}`).not.toContain(name);
    }
  });

  it("the denylist answers by belt: a build worker with a work root may hold the mutation tools, nobody else may", () => {
    const build = { lane: "build" as const, workRoot: WORK_ROOT };
    for (const name of BUILD_MUTATION_TOOLS) {
      expect(isDeniedForDelegatedWorker(name, build), name).toBe(false);
      expect(isDeniedForDelegatedWorker(name, { lane: "build" }), `${name} without work root`).toBe(true);
      expect(isDeniedForDelegatedWorker(name, { lane: "interactive", workRoot: WORK_ROOT }), `${name} interactive`).toBe(true);
      expect(isDeniedForDelegatedWorker(name), `${name} no belt`).toBe(true);
    }
    for (const name of ["op_submit_async", "agent_spawn", "mission_schedule_create", "ari_file", "bulk_replace"]) {
      expect(isDeniedForDelegatedWorker(name, build), name).toBe(true);
    }
    expect(isDeniedForDelegatedWorker("read", build)).toBe(false);
  });

  // A worker told to install a preview and test it on the phone was refused
  // `android` three times and drove adb through bash instead (2026-11-26).
  describe("what a build worker's job reaches: office files, a phone, an API", () => {
    const build = { lane: "build" as const, workRoot: WORK_ROOT };

    it("names the tools by what they are for", () => {
      for (const name of ["android", "ios", "device_check", "http_request", "document", "spreadsheet", "presentation", "pdf"]) {
        expect(BUILD_REACH_TOOLS, name).toContain(name);
      }
    });

    it("a build worker with a work root may hold them, and starts with the ones its audience carries", () => {
      for (const name of BUILD_REACH_TOOLS) expect(isDeniedForDelegatedWorker(name, build), name).toBe(false);
      registerAll(["read", "android", "presentation"]);
      registerAll(["device_check"], ["main-chat"]);

      const names = delegatedToolsetForOp("build", { workRoot: WORK_ROOT }).map((t) => t.name);

      expect(names).toEqual(expect.arrayContaining(["read", "android", "presentation"]));
      // Not pulled in at spawn: tool_search reaches it (the denylist above lets it through).
      expect(names).not.toContain("device_check");
    });

    it("a worker that may not write holds none of the ones that write or run commands", () => {
      registerAll(["read", "android", "presentation", "http_request"]);
      for (const belt of [{ lane: "build" as const }, { lane: "interactive" as const, workRoot: WORK_ROOT }, { lane: "background" as const }]) {
        for (const name of ["android", "ios", "device_check", "http_request", "document", "spreadsheet", "presentation", "pdf"]) {
          expect(isDeniedForDelegatedWorker(name, belt), `${belt.lane}:${name}`).toBe(true);
        }
        expect(delegatedToolsetForOp(belt.lane, belt).map((t) => t.name)).toEqual(["read"]);
      }
    });

    it("opens nothing else: spawning, scheduling and the other shell spellings stay out", () => {
      for (const name of ["op_submit_async", "agent_spawn", "mission_schedule_create", "process_start", "app_rebuild", "ari_file", "bulk_replace"]) {
        expect(isDeniedForDelegatedWorker(name, build), name).toBe(true);
      }
    });
  });

  it("skips tools absent from the registry instead of fabricating them", () => {
    registerAll(["read", "grep"]); // no web_search/web_fetch registered

    const tools = delegatedToolsetForOp("background");
    const names = tools.map((t) => t.name);

    expect(names.sort()).toEqual(["grep", "read"]);
    // Every returned definition is the registry's own live instance, not a
    // fabricated stand-in (fingerprints downstream depend on identity).
    for (const tool of tools) expect(unifiedRegistry.get(tool.name)).toBe(tool);
  });

  it("excludes tools not tagged for the spawned-agent audience", () => {
    registerAll(["read"]);
    registerAll(["screen_capture", "sidebar_pin"], ["main-chat"]);

    const names = delegatedToolsetForOp("interactive").map((t) => t.name);

    expect(names).toContain("read");
    expect(names).not.toContain("screen_capture");
    expect(names).not.toContain("sidebar_pin");
  });
});

// A read-only lane's worker is the research kind (WORKER_KITS): it held the
// whole spawned-agent audience minus a denylist, so a worker its lane called
// read-only could send email and chat messages, change settings and write
// memory, and load nearly anything else by tool_search.
describe("a read-only lane runs as the research kind", () => {
  const outside = ["email_send", "telegram_send", "slack_send", "notify_user", "setting", "memory_save", "remember", "browser", "http_request"];

  it("holds the research kit and the step list, and none of what it used to take from the audience", () => {
    registerAll(["read", "glob", "web_fetch", "web_search", "view_image", "memory_search", "tool_search", "update_plan", "wrap_up", ...outside]);
    for (const lane of ["interactive", "background"] as const) {
      const names = new Set(delegatedToolsetForOp(lane).map((t) => t.name));
      for (const name of ["read", "glob", "web_fetch", "web_search", "view_image", "memory_search", "tool_search", "update_plan"]) expect(names, `${lane} ${name}`).toContain(name);
      for (const name of [...outside, "wrap_up"]) expect(names, `${lane} ${name}`).not.toContain(name);
    }
  });

  it("may load what the research kind holds by tool_search, and nothing outside it", () => {
    for (const lane of ["interactive", "background"] as const) {
      // write and the Office tools write files, so a worker with no work root
      // was refused them before the fold too (WORKTREE_REQUIRED_TOOLS).
      for (const name of WORKER_KITS.research.tools) expect(isDeniedForDelegatedWorker(name, { lane }), name).toBe(WORKTREE_REQUIRED_TOOLS.has(name));
      for (const name of WORKER_KITS.research.reach) expect(isDeniedForDelegatedWorker(name, { lane }), name).toBe(WORKTREE_REQUIRED_TOOLS.has(name));
      for (const name of outside) expect(isDeniedForDelegatedWorker(name, { lane }), name).toBe(true);
    }
  });

  it("while a build worker with a work root keeps what it holds today", () => {
    expect(isDeniedForDelegatedWorker("http_request", { lane: "build", workRoot: WORK_ROOT })).toBe(false);
    expect(isDeniedForDelegatedWorker("email_send", { lane: "build", workRoot: WORK_ROOT })).toBe(false);
  });
});
