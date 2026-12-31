// The rules that judge a call by the run it belongs to: whether what the
// session has read may leave with it, and whether the run has been refused so
// often that it is held to reading.
//
// Everything else about a call is judged elsewhere: which files, hosts and
// commands it may touch by the security layer, who may make it by rbac and the
// tool policy, whether these exact bytes came from a tainted source by the
// payload checks (taint-scope.ts, shell-block-guidance.ts). Those run first and
// hand over only the labels they could not clear.
//
// The state is per run, in memory, and ends with the run (releaseRunRules).

import { USER_HINTS, type RunRestriction } from "../types.js";
import { ioActionOf, declaredPaths, ioClassOf, pathSpecsForCall, type IoClass } from "../tool-registry.js";
import { isSensitivePath } from "../data-lineage/index.js";
import { fileOpened } from "../tools/shared/media-path.js";
import { resolveAgentPath } from "../workspace/paths.js";
import { UNTRUSTED_CONTENT_SOURCES } from "./taint-scope.js";

type GatedIoClass = Exclude<IoClass, "internal">;

/** Refusals that hold the rest of a run to reading. */
export const REFUSALS_BEFORE_RESTRICTED = 5;
/** What a restricted run may still fetch with a query string, so it cannot
 *  carry data out a few characters at a time; none once it has read a
 *  credential file. */
const QUERY_FETCHES_WHILE_RESTRICTED = 3;
const MAX_QUERY_PARAMS_WHILE_RESTRICTED = 100;

/** Every action a class of tool can be judged as, and whether it only reads.
 *  A row naming any other action is refused: nobody has said what it does. */
export const IO_ACTIONS: Readonly<Record<GatedIoClass, { reads: readonly string[]; changes: readonly string[] }>> = {
  http: { reads: ["get", "head", "options"], changes: ["post", "put", "patch", "delete"] },
  file: { reads: ["read"], changes: ["write"] },
  shell: { reads: [], changes: ["exec"] },
  database: { reads: ["query"], changes: ["exec", "mutate"] },
  retrieval: { reads: ["search"], changes: [] },
  "secret-vault": { reads: ["capture"], changes: ["fill", "clipboard"] },
};

export interface RunRuleVerdict {
  allowed: boolean;
  reason: string;
  userHint?: string;
  /** The run is held to reading: this refusal did it, or it already was. */
  restriction?: RunRestriction;
}

export interface JudgedCall {
  toolName: string;
  args: Record<string, unknown>;
  /** The session's taint, less what the payload checks cleared for this call. */
  taintLabels: readonly string[];
  runId?: string;
  /** Whose folder a relative path is read from. */
  sessionId?: string;
}

interface RunState {
  refusals: number;
  restrictedAt?: string;
  readCredentialFile: boolean;
  queryFetches: number;
}

/** A call made outside any run shares this one. */
const NO_RUN = "default";
const runs = new Map<string, RunState>();

function stateOf(runId: string | undefined): RunState {
  const key = runId || NO_RUN;
  let state = runs.get(key);
  if (!state) runs.set(key, (state = { refusals: 0, readCredentialFile: false, queryFetches: 0 }));
  return state;
}

/** Forget a run that has ended. */
export function releaseRunRules(runId: string): void {
  runs.delete(runId);
}

function restrictionOf(state: RunState | undefined, trigger: RunRestriction["trigger"]): RunRestriction | null {
  if (!state?.restrictedAt) return null;
  return {
    trigger,
    reason: `${REFUSALS_BEFORE_RESTRICTED} calls were refused in this run`,
    restrictedAt: state.restrictedAt,
    deniedActions: state.refusals,
    threshold: REFUSALS_BEFORE_RESTRICTED,
  };
}

/** Whether this run is held to reading, and since when. */
export function runRestriction(runId: string | undefined): RunRestriction | null {
  return restrictionOf(runs.get(runId || NO_RUN), "restricted");
}

function refuse(state: RunState, reason: string): RunRuleVerdict {
  const already = state.restrictedAt !== undefined;
  state.refusals++;
  if (!already && state.refusals >= REFUSALS_BEFORE_RESTRICTED) state.restrictedAt = new Date().toISOString();
  const restriction = restrictionOf(state, already ? "restricted" : "threshold");
  return { allowed: false, reason, userHint: USER_HINTS.runRules, ...(restriction ? { restriction } : {}) };
}

/** The refusal of a restricted run's call, or null when it only reads. */
function restrictedRefusal(state: RunState, args: Record<string, unknown>, io: GatedIoClass, action: string): string | null {
  if (!IO_ACTIONS[io].reads.includes(action)) {
    return `this run has been held to reading since ${state.restrictedAt}, after ${REFUSALS_BEFORE_RESTRICTED} refused calls, and this call changes something (${io} ${action})`;
  }
  const url = io === "http" ? String(args.url ?? "") : "";
  if (!url.includes("?")) return null;
  state.queryFetches++;
  const budget = state.readCredentialFile ? 0 : QUERY_FETCHES_WHILE_RESTRICTED;
  const tooMany = URL.canParse(url) && new URL(url).searchParams.size > MAX_QUERY_PARAMS_WHILE_RESTRICTED;
  if (state.queryFetches <= budget && !tooMany) return null;
  return `this run is held to reading, and may no longer fetch addresses that carry a query string (${state.queryFetches} so far)`;
}

const readsCredentialFile = ({ toolName, args, sessionId }: JudgedCall): boolean =>
  pathSpecsForCall(toolName, args).some((spec) =>
    (declaredPaths(args, spec) ?? []).some((path) => isSensitivePath(fileOpened(spec, path, sessionId) ?? resolveAgentPath(path, sessionId))));

/** Is this call judged here at all? A tool that stays inside the app is not;
 *  one nobody classified is, and is refused. */
export function reachesOutside(toolName: string): boolean {
  return ioClassOf(toolName) !== "internal";
}

/** May this run make this call? */
export function judgeByRun(call: JudgedCall): RunRuleVerdict {
  const { toolName, args, taintLabels, runId } = call;
  const io = ioClassOf(toolName);
  if (io === undefined) {
    return { allowed: false, reason: `${toolName} is not classified, so nothing says what it can reach. Give it a row in src/tool-policy/.`, userHint: USER_HINTS.runRules };
  }
  if (io === "internal") return { allowed: true, reason: "reaches nothing outside the app" };
  const action = ioActionOf(toolName, args);
  const known = IO_ACTIONS[io];
  if (!known.reads.includes(action) && !known.changes.includes(action)) {
    return { allowed: false, reason: `${toolName} names the action "${action}", which no ${io} tool has. Correct its row in src/tool-policy/.`, userHint: USER_HINTS.runRules };
  }

  const state = stateOf(runId);
  const held = state.restrictedAt ? restrictedRefusal(state, args, io, action) : null;
  if (held) return refuse(state, held);

  // What leaves over the network, or changes something at the far end, may not
  // while the session holds outside content this payload was not proven free of.
  if (io === "http" && known.changes.includes(action) && taintLabels.some((label) => UNTRUSTED_CONTENT_SOURCES.has(label))) {
    return refuse(state, "this session has read outside or sensitive content, and this outbound write was not proven free of it");
  }

  if (io === "file" && action === "read" && !state.readCredentialFile) state.readCredentialFile = readsCredentialFile(call);
  return { allowed: true, reason: "allowed by the run rules" };
}
