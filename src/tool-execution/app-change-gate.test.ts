// Which tools only the owner may ask for is a fact of each policy row
// (`changesApp`, `schedulesWork`, `startsBuild`), so the choice is made per tool and a new
// tool of the same shape cannot slip past it unmarked. The gate's behavior,
// through the real pipeline, is in mcp-serve/peer-who-asked.test.ts.
import { beforeAll, describe, expect, it } from "vitest";
import { TOOL_POLICIES } from "../tool-policy/tool-policies.data.js";
import { collectRuntimeTools } from "../tools/runtime-tool-names.js";
import type { ToolDefinition } from "../types.js";
import { scheduledWorkOf } from "./app-change-gate.js";

/** A name that installs, connects, sets up or sets something of the app's. */
const CHANGE_SHAPE = /(^|_)(install|uninstall|connect|connector|connectors|setup|setting|settings|permission|permissions|add_server)(_|$)/;

/** Rows of that shape a turn someone else started may still use, each with
 *  why it changes nothing of the app itself. Empty today: every one does. */
const NOT_APP_CHANGES: Readonly<Record<string, string>> = {};

/** What a destructive action says it does when it installs skills or sets up
 *  work to run later (an import that brings skills and scheduled jobs). */
const INSTALLS_SKILLS_OR_JOBS = /\bskills?\b|scheduled jobs?|\bmissions?\b/i;

/** For a family whose `changesApp` names the actions that change the app:
 *  every other action of its `action` enum, grouped with why none of them
 *  does. A new action is in neither list, so the build fails until someone
 *  decides which it is. */
const ACTIONS_NOT_CHANGING_APP: Readonly<Record<string, ReadonlyArray<readonly [readonly string[], string]>>> = {
  skin: [
    [["list", "get", "style_guide"], "they read the saved themes, or the guide to styling one"],
    [["export"], "it writes a copy of a theme as a file in the workspace, to share; the app looks the same"],
  ],
  migrate_agent: [[["discover"], "it reads what an import would bring and writes nothing"]],
  protocol: [
    [[
      "chain_advance", "chain_start", "curator_status", "dry_run", "format_caption", "format_composer", "get", "list", "list_archived",
      "progress_get", "progress_start", "progress_update", "refresh", "rollback_history", "rollback_init", "rollback_snapshot", "rollback_undo",
      "search", "stats", "templates_list", "var_get", "var_interpolate", "var_list",
    ], "they read the protocols or run one, and keep only that run's own state"],
    [[
      "archive_bulk", "chain_create", "create", "curate", "delete", "edit", "from_template", "pin", "prune", "save_preference", "unarchive", "var_delete", "var_set",
    ], "they write the user's own protocols and their variables, as a memory is written, not a skill the app installs from outside. " +
      "Whether a turn someone else started may write one is an owner call (src/mcp-serve/AGENTS.md, Owed)"],
  ],
};

describe("which tools change the app itself", () => {
  it("every row of an install, connect or setting shape declares changesApp, or says why not", () => {
    for (const [name, row] of Object.entries(TOOL_POLICIES)) {
      const installs = Object.keys(row.destructiveActions ?? {}).includes("install");
      if (!CHANGE_SHAPE.test(name) && !installs) continue;
      if (name in NOT_APP_CHANGES) {
        expect(row.changesApp, `${name} is named as no change to the app`).toBeUndefined();
        continue;
      }
      expect(row.changesApp, `${name}: declare changesApp, or name it in NOT_APP_CHANGES with the reason`).toBeDefined();
      // A family whose install is one of its actions is marked for that action.
      if (installs && row.changesApp?.forActions) expect(row.changesApp.forActions, name).toContain("install");
    }
  });

  it("every action that installs skills or sets up work to run later is marked, whatever the tool's name", () => {
    for (const [name, row] of Object.entries(TOOL_POLICIES)) {
      for (const [action, does] of Object.entries(row.destructiveActions ?? {})) {
        if (!INSTALLS_SKILLS_OR_JOBS.test(String(does))) continue;
        expect(row.changesApp, `${name} ${action} (${String(does)}): declare changesApp`).toBeDefined();
        if (row.changesApp?.forActions) expect(row.changesApp.forActions, `${name} ${action}`).toContain(action);
      }
    }
  });

  it("names only real rows of that shape as exceptions", () => {
    for (const [name, why] of Object.entries(NOT_APP_CHANGES)) {
      expect(TOOL_POLICIES[name], name).toBeDefined();
      expect(CHANGE_SHAPE.test(name), name).toBe(true);
      expect(why.trim(), name).not.toBe("");
    }
  });
});

describe("a family marked for some of its actions", () => {
  let tools: Map<string, ToolDefinition>;
  beforeAll(async () => { tools = await collectRuntimeTools(); }, 60_000);

  /** The values the tool's `action` argument takes. */
  function actionsOf(name: string): string[] {
    const action = (tools.get(name)?.parameters as { properties?: { action?: { enum?: unknown } } } | undefined)?.properties?.action;
    return Array.isArray(action?.enum) ? action.enum.map(String) : [];
  }

  it("names every other action as no change to the app, with why: a new action changes the app until decided", () => {
    for (const [name, row] of Object.entries(TOOL_POLICIES)) {
      const marked = row.changesApp?.forActions;
      if (!marked) continue;
      const actions = actionsOf(name);
      expect(actions.length, `${name}: no action enum on the runtime tool`).toBeGreaterThan(0);
      const notChanging = (ACTIONS_NOT_CHANGING_APP[name] ?? []).flatMap(([list]) => list);
      const undecided = actions.filter((a) => !marked.includes(a) && !notChanging.includes(a));
      expect(undecided, `${name}: add each to changesApp.forActions, or to ACTIONS_NOT_CHANGING_APP with why`).toEqual([]);
      for (const a of [...marked, ...notChanging]) expect(actions, `${name}: ${a} is not one of its actions`).toContain(a);
      for (const a of marked) expect(notChanging, `${name}: ${a} is in both lists`).not.toContain(a);
    }
  });

  it("names only marked families, each reason given", () => {
    for (const [name, groups] of Object.entries(ACTIONS_NOT_CHANGING_APP)) {
      expect(TOOL_POLICIES[name]?.changesApp?.forActions, name).toBeDefined();
      for (const [, why] of groups) expect(why.trim(), name).not.toBe("");
    }
  });
});

describe("which tools schedule work", () => {
  it("every scheduling row that is not read-only declares schedulesWork; any other row only behind an argument", () => {
    for (const [name, row] of Object.entries(TOOL_POLICIES)) {
      const schedules = (row.tags ?? []).includes("scheduling") && row.risk !== "safe";
      if (schedules) expect(row.schedulesWork, name).toBeDefined();
      else if (row.schedulesWork) expect(row.schedulesWork.whenArg, `${name}: only a scheduling row schedules on every call; name the argument that makes this one schedule`).toBeDefined();
    }
  });

  it("a program kept across restarts is scheduling: only keep_running makes process_start schedule", () => {
    for (const tool of ["process_start", "process_restart"]) {
      expect(scheduledWorkOf(tool, { command: "node server.js" }), tool).toBeNull();
      expect(scheduledWorkOf(tool, { command: "node server.js", keep_running: false }), tool).toBeNull();
      expect(scheduledWorkOf(tool, { command: "node server.js", keep_running: true }), tool).toMatch(/starts again/);
    }
  });
});

/** App-build rows that are not read-only and start no build that runs on
 *  after the turn, each with why. A new one is in neither list, so the build
 *  fails until someone decides. */
const NOT_BUILD_STARTS: Readonly<Record<string, string>> = {
  build_app: "it sets up the app's folder and returns the brief; the turn itself writes the app, inside its own limits",
  start_app_build: "it returns the /greenfield method; the turn itself follows it, and a build it reaches is started by run_build_plan",
  app_check: "it checks the app the chat built, inside the turn",
  device_check: "it reads the phone's log for a check, inside the turn",
  holdout_judge: "it scores the running app against its sealed scenarios, inside the turn",
  build_next: "it waits on a build that is already running, inside that build's own lead turn",
};

describe("which tools start a build", () => {
  it("every app-build row that is not read-only declares startsBuild, or says why not; no other row does", () => {
    for (const [name, row] of Object.entries(TOOL_POLICIES)) {
      const buildRow = (row.tags ?? []).includes("app-build") && row.risk !== "safe";
      if (!buildRow) {
        expect(row.startsBuild, name).toBeUndefined();
        continue;
      }
      if (name in NOT_BUILD_STARTS) {
        expect(row.startsBuild, `${name} is named as starting no build`).toBeUndefined();
        continue;
      }
      expect(row.startsBuild, `${name}: declare startsBuild, or name it in NOT_BUILD_STARTS with the reason`).toBeDefined();
    }
  });

  it("names only real app-build rows as exceptions, each reason given", () => {
    for (const [name, why] of Object.entries(NOT_BUILD_STARTS)) {
      expect(TOOL_POLICIES[name]?.tags, name).toContain("app-build");
      expect(why.trim(), name).not.toBe("");
    }
  });

  it("marks the build-start tools", () => {
    for (const name of ["run_build_plan", "build_plan_resume"]) expect(TOOL_POLICIES[name]?.startsBuild, name).toBeDefined();
  });
});
