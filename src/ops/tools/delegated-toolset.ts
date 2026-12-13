/**
 * Toolset chooser for delegated workers (ops spawned via op_submit /
 * op_submit_async). Pure: resolves from the live unifiedRegistry at call time
 * so the returned ToolDefinition objects are the registry's own instances and
 * their implementation fingerprints match registry state (a later chunk MACs
 * them at spawn).
 *
 * Lanes: interactive and background workers are read-only, and run as the
 * `research` worker kind (WORKER_KITS, tools/tool-kits.ts): its kit and the
 * step list, resolved as a kind's job run is, its reach loadable by
 * tool_search, minus what a worker with no work root may not hold (write).
 * They used to take the whole spawned-agent audience minus a denylist, so a
 * worker its lane called read-only held email, chat sends, settings and
 * memory writes, and could load nearly anything else by tool_search.
 *
 * A build worker with a work root keeps the spawned-agent audience
 * (availability-gated, src/tools/audience-map.ts via resolveToolsForRequest)
 * minus the denylist, plus the mutation belt. A build worker is
 * submitted with a work root (ops/tools/work-root.ts) and gets the write
 * family plus bash on top, and may hold what its job reaches
 * (BUILD_REACH_TOOLS); confinement is the security layer's existing
 * delegated gate (security/layer/delegated-worktree-gate.ts): the work root
 * is its isolation, the sandbox its containment — this module grants no
 * authority of its own.
 */

import type { ToolDefinition } from "../../types.js";
import { resolveToolsForRequest, unifiedRegistry } from "../../tools/tool-search.js";
import { WORKTREE_REQUIRED_TOOLS } from "../../security/layer/types.js";
import { toolsTagged } from "../../tool-registry.js";
import { CODE_WORKER_REACH, WORKER_KITS, selectTools } from "../../tools/tool-kits.js";
import type { OpLane } from "../types.js";

/** Lanes a delegated op can be scheduled on (OpLane minus the agent_spawn lane). */
export type DelegatedOpLane = Exclude<OpLane, "agent">;

/** What decides a delegated worker's belt: its lane, and on the build lane
 *  the work root its mutations are confined to. */
export interface DelegatedBelt {
  lane: DelegatedOpLane;
  workRoot?: string;
  /** An auto-build chunk worker that builds (ops/types.ts routing.buildWorker). */
  buildWorker?: boolean;
}

/**
 * What a build's own chunk worker may never hold, on top of the list every
 * delegated worker is refused: the build's controls and its sealed scenario
 * suite. A worker that could start, steer or judge the build it is part of,
 * or write the scenarios it is judged by, would undo the seal. `device_check`
 * carries these tags too and stays reachable through BUILD_REACH_TOOLS.
 */
const BUILD_OWN_CONTROLS: readonly string[] = toolsTagged("app-build", "app-build-spec");

/**
 * Background programs a chunk worker may start and stop (process_start and
 * its family). Refused, a worker that needed a dev server launched it loose
 * from the shell with `&`, and it outlived the worker in the worktree folder,
 * which Windows then would not delete (2026-11-26). Tracked, it is ended when
 * the worker's run ends (auto-build/agents/chunk-runner.ts).
 */
const BUILD_WORKER_PROCESS_TOOLS: readonly string[] = toolsTagged("process");

/** The mutation belt a build worker gets on top of the read/search base
 *  (decision D5): the write family and bash. Every member is in
 *  WORKTREE_REQUIRED_TOOLS, so each call still passes the delegated gate.
 *  The other worktree-required spellings (ari_file, process_start,
 *  bulk_replace) stay denied on every lane. */
export const BUILD_MUTATION_TOOLS: readonly string[] = selectTools({
  tags: ["file-write", "file-edit", "file-edit-variant", "file-delete", "shell"],
  except: { bulk_replace: "D5: a find-and-replace across a whole tree stays denied on every delegated lane" },
});

/**
 * What a build worker's job reaches beyond its own files: the office file a
 * deliverable is, the phone or emulator a build is tested on, the API a build
 * talks to. A worker with a work root already holds write and bash, so
 * refusing it these bought no safety and cost the job: handed "install the
 * preview and test it on the phone", a worker was refused `android` three
 * times, drove adb and the emulator through bash instead, and gave up
 * (2026-11-26); the day before, a worker correcting a deck was refused
 * `presentation`. They are not pulled into the belt at spawn: the audience map
 * says which of them a worker starts with, and tool_search reaches the rest.
 * Each call still passes the delegated gate, and one that needs a person is
 * parked in the user's inbox (tool-execution/deferred-call.ts).
 */
export const BUILD_REACH_TOOLS: readonly string[] = CODE_WORKER_REACH;

/**
 * Tools a delegated worker must NEVER receive, regardless of what the
 * spawned-agent audience carries. Why each group:
 *
 *  - the `delegation` tools (op_submit*, agent_spawn): no
 *    recursion-depth guard exists in this repo — a worker that can spawn
 *    workers is unbounded fan-out.
 *  - the `scheduling` tools (mission_schedule_*): scheduling stays on the
 *    interactive surfaces; an unattended worker must not install recurring
 *    jobs.
 *  - WORKTREE_REQUIRED_TOOLS (write/edit/bash + the registered synonyms,
 *    src/security/layer/types.ts): a read-only worker has no worktree, so the
 *    security layer would hard-block every call. Offering tools that always
 *    fail recreates the confused-worker failure this campaign fixed. A build
 *    worker with a work root takes BUILD_MUTATION_TOOLS and BUILD_REACH_TOOLS
 *    back out of this set.
 */
const DENIED_TOOL_NAMES: ReadonlySet<string> = new Set([...toolsTagged("delegation", "scheduling"), ...WORKTREE_REQUIRED_TOOLS]);

/** What a read-only lane's worker holds and may load: the research kind's kit
 *  and reach, and tool_search to load that reach. */
const READ_ONLY_LANE_KIT = WORKER_KITS.research;
const READ_ONLY_LANE_TOOLS: readonly string[] = [...READ_ONLY_LANE_KIT.tools, "tool_search"];
const READ_ONLY_LANE_REACH: ReadonlySet<string> = new Set([...READ_ONLY_LANE_TOOLS, ...READ_ONLY_LANE_KIT.reach]);

/** A build worker mutates only when it was submitted with a work root. */
export function delegatedWorkerMayMutate(belt: DelegatedBelt): boolean {
  return belt.lane === "build" && !!belt.workRoot;
}

/**
 * The one source of truth for what a delegated worker may never hold. Applied
 * both at spawn (belt subtraction below) AND at runtime augmentation
 * (canonical-loop/tool-augmentation.ts re-checks it) so tool_search can't
 * re-acquire a denied tool the belt already dropped. Without a belt the
 * answer is the read-only lane's.
 */
export function isDeniedForDelegatedWorker(name: string, belt?: DelegatedBelt): boolean {
  if (belt && delegatedWorkerMayMutate(belt) && (BUILD_MUTATION_TOOLS.includes(name) || BUILD_REACH_TOOLS.includes(name))) return false;
  if (belt?.buildWorker && delegatedWorkerMayMutate(belt)) {
    if (BUILD_OWN_CONTROLS.includes(name)) return true;
    if (BUILD_WORKER_PROCESS_TOOLS.includes(name)) return false;
  }
  if (DENIED_TOOL_NAMES.has(name)) return true;
  // The step list is every job run's (tool-search.ts JOB_RUN_TOOLS), not a kit tool.
  return !(belt && delegatedWorkerMayMutate(belt)) && !READ_ONLY_LANE_REACH.has(name) && !toolsTagged("tasks").includes(name);
}

/**
 * The tool belt for a delegated worker. A read-only lane's is the research
 * kind's kit and the step list, availability-gated, minus the denylist. A
 * build worker with a work root holds the spawned-agent audience minus the
 * denylist, and also BUILD_MUTATION_TOOLS, pulled from
 * the registry by name because delete_file/restore_file carry a main-chat
 * audience. Only tools actually present in the registry are returned —
 * nothing is fabricated.
 */
export function delegatedToolsetForOp(lane: DelegatedOpLane, opts: { workRoot?: string } = {}): ToolDefinition[] {
  const belt: DelegatedBelt = { lane, workRoot: opts.workRoot };
  if (!delegatedWorkerMayMutate(belt)) {
    return resolveToolsForRequest({ audience: "spawned-agent", templateAllowedTools: [...READ_ONLY_LANE_TOOLS], jobRun: true }, unifiedRegistry.getAll())
      .filter((tool) => !isDeniedForDelegatedWorker(tool.name, belt));
  }
  const base = resolveToolsForRequest({ audience: "spawned-agent" }, unifiedRegistry.getAll())
    .filter((tool) => !isDeniedForDelegatedWorker(tool.name, belt));
  const present = new Set(base.map((tool) => tool.name));
  const mutation = BUILD_MUTATION_TOOLS
    .filter((name) => !present.has(name))
    .map((name) => unifiedRegistry.get(name))
    .filter((tool): tool is ToolDefinition => tool !== undefined);
  return [...base, ...mutation];
}
