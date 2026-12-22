/**
 * How a role, kit, template, background job or surface chooses its tools: by
 * what each tool is for (its row's `tags`, src/tool-policy/tool-tags.ts), so a
 * tool joins every set that wants its purpose by saying what it does. The
 * harness's own worker kits are named once here and the runners spread them;
 * a kit named in three runners drifted (the surgeon and the chunk runners each
 * kept their own copy of the same six names).
 */
import { policyRowOf, toolsTagged } from "../tool-registry.js";
import type { ToolTag } from "../tool-policy/tool-tags.js";

/** A set of tools chosen by purpose, with the deliberate exceptions named: a
 *  tool `plus` adds that no tag of the set covers, a tool `except` drops that
 *  one does, each with its one-line reason. */
export interface ToolSelection {
  tags: readonly ToolTag[];
  plus?: Readonly<Record<string, string>>;
  except?: Readonly<Record<string, string>>;
}

/** The tools of `selection`: the tagged ones in table order, then the `plus`
 *  ones. Throws when an exception names a
 *  tool with no row, a `plus` the tags already cover, or an `except` they do
 *  not: an exception that does nothing is a stale one. */
export function selectTools(selection: ToolSelection): string[] {
  const tagged = toolsTagged(...selection.tags);
  const plus = Object.keys(selection.plus ?? {});
  const except = Object.keys(selection.except ?? {});
  for (const name of [...plus, ...except]) {
    if (!policyRowOf(name)) throw new Error(`tool selection names "${name}", which has no policy row`);
  }
  const redundant = plus.filter((name) => tagged.includes(name));
  const idle = except.filter((name) => !tagged.includes(name));
  if (redundant.length > 0) throw new Error(`tool selection adds ${redundant.join(", ")}, which its tags [${selection.tags.join(", ")}] already cover`);
  if (idle.length > 0) throw new Error(`tool selection drops ${idle.join(", ")}, which its tags [${selection.tags.join(", ")}] do not cover`);
  return [...tagged.filter((name) => !except.includes(name)), ...plus];
}

/** What a coding worker needs: read, discover, modify, run, and remove what it
 *  made. The self_edit surgeon, the auto-build chunk runners and the
 *  app-builder worker all start from it; the builder adds the web and a viewer.
 *  file-delete is delete_file (to the trash) and its undo restore_file: without
 *  it a worker's throwaway probe could not be removed, the shell's `rm` is
 *  refused, and the probe rode into the chunk's commit ("delete_file isn't
 *  available in this run … please delete it by hand", label-check 2026-11-23). */
export const CODING_KIT_TAGS: readonly ToolTag[] = ["file-read", "file-write", "file-edit", "file-delete", "file-search", "shell", "change-review"];
/** The coding kit, plus bulk_replace: the shell's refusal of a sed or perl
 *  edit across files sends a worker to it, and a worker has no tool_search to
 *  load it (15 refusals across label-check's chunk runs, 2026-11-23). Its
 *  edit-variant siblings stay out, as small sets leave that tag out. */
export const CODING_KIT: readonly string[] = [...toolsTagged(...CODING_KIT_TAGS), "bulk_replace"];

/** What a reviewer that must SHOW a break needs: read, discover, run, see what
 *  changed, and `write` for throwaway probe tests. No edit. The auto-build chunk
 *  skeptic, whose run fences `write` to its probe folder (chunk-runner.ts,
 *  agent-workspace.ts writesOnlyUnder): with no write at all it could not test
 *  a suspicion and judged by tracing the code (label-check, 2026-11-23). */
export const REVIEW_KIT: readonly string[] = [...toolsTagged("file-read", "file-search", "shell", "change-review"), "write"];

/** The coding kit plus the web and an image viewer: the app-builder worker and
 *  the generic Worker template, which build against live references. */
export const BUILDER_KIT: readonly string[] = [...CODING_KIT, ...toolsTagged("web-read", "web-search", "image-view")];

/** What a code session (session/mode.ts) loads up front: read, find (structural
 *  search included: who uses a name is a coding question), change and run code,
 *  a step list, a review of the request's changes, deleting a file, and
 *  tool_search, and the worker tools where the model's workers run side by
 *  side (CODE_SESSION_WORKER_TOOLS). Everything else (processes, the web, HTTP, images) is one tool_search away, is
 *  named in the prompt's deferred-tool list, and stays loaded for the rest of the
 *  session once loaded. Every loaded schema is re-sent on every model call: the
 *  23-tool kit cost ~6.2k tokens a call, most of it tools a coding turn rarely
 *  touches (the 2026-10-24 Aider run, against Hermes's lean set on the same
 *  model). Undo counterparts still join the tools they undo (undo-pairs.ts). */
export const CODE_SESSION_KIT: ToolSelection = {
  tags: CODING_KIT_TAGS,
  plus: {
    tool_search: "loads any other tool by name or purpose; without it the rest of the catalog is out of reach",
    update_plan: "a multi-step change keeps its steps on record, live under the reply; the open-steps gate reads them",
    wrap_up: "closes a turn that changed code with what is done and what is not verified",
    session_start: "offers a separate task (a bug found in passing, a follow-up) its own code session in this folder instead of doing it inline",
    // The plan ends in an approval card: the user's Plan picker locks a code
    // session read-only, and only this tool shows them the plan to approve.
    exit_plan_mode: "ends plan mode (the user's Plan picker) by showing the plan on an approval card; without it the agent must load it by name first",
    task_list: "reads the session's step list back",
    task_get: "reads one task with its output",
  },
};

/** What a code session also loads up front on a model whose workers can run
 *  side by side (local-runtimes/model-profile.ts modelWorkerToolsLoaded): start
 *  a worker, see how it is doing, read what it wrote. Named, not the
 *  `delegation` tag: that tag also covers the background-op tools, which a
 *  coding lead does not need in every call's schema. */
export const CODE_SESSION_WORKER_TOOLS: ToolSelection = {
  tags: [],
  plus: {
    agent_spawn: "hands a part of the work to a worker; a lead that had to find it through tool_search never used it",
    agent_status: "says whether a worker the lead started is still running",
    agent_output: "reads what a worker wrote, which the lead checks before building on it",
  },
};

/** The tools a run's own refusals send it to, within the families it already
 *  uses: the shell's refusals name the process tools (a command past the bash
 *  timeout: "use process_start"), and to a run that writes, delete_file (an
 *  `rm` of a file it made, security/layer/shell-path-guard.ts); to a run that
 *  edits, the edit family (a refused in-place shell edit, `sed -i`, names
 *  bulk_replace, and edit's own errors name edit_lines and multi_edit). A run
 *  without them was told to use a tool it did not have: four spawned coders
 *  on 2026-12-11 asked the user to delete their scratch files by hand, one
 *  gave up on its suite after the bash timeout, and a worker refused a
 *  `sed -i` on 2026-12-12 was pointed at a bulk_replace it lacked.
 *
 *  Never wider than the run: nothing is added that reaches farther than the
 *  tools it holds. The shell's network refusal names http_request, and that
 *  stays out: adding it would give a run web access it was not given.
 *  Applied where every bounded run's tools are settled (agents/invoke.ts:
 *  spawned agents, worker kinds, the build's roles, templates); an unbounded
 *  run loads a named tool on its first call (canonical-loop/tool-augmentation.ts). */
export function withWayOutTools(tools: readonly string[]): string[] {
  const has = new Set(tools);
  const holds = (...tags: ToolTag[]) => toolsTagged(...tags).some((name) => has.has(name));
  const shell = holds("shell");
  const writes = holds("file-write", "file-edit");
  const edits = holds("file-edit");
  const wayOuts = [
    ...(shell ? toolsTagged("process") : []),
    ...(shell && writes ? toolsTagged("file-delete") : []),
    ...(edits ? toolsTagged("file-edit-variant") : []),
  ];
  return [...tools, ...wayOuts.filter((name, i) => !has.has(name) && wayOuts.indexOf(name) === i)];
}

/** The kinds of job the harness hands a worker it starts itself
 *  (docs/proposals/harness-worker-kinds.md). The chat names the kind; the
 *  harness owns the tools. The team templates (template-defaults.ts) are a
 *  team's roster, not these: on 2026-12-11 four spawned Coders borrowed the
 *  team Coder and lacked what the shell's own refusals sent them to. */
export type WorkerKind = "research" | "code" | "review" | "read-only";

/** What a worker kind holds from its first call (`tools`), and what its job
 *  may load later (`reach`), each call still judged by the gates. */
export interface WorkerKit {
  tools: readonly string[];
  reach: readonly string[];
}

/** What a job that changes code reaches beyond its files: the office file a
 *  deliverable is, the phone a build is tested on, the API a build talks to.
 *  The build workers' reach (ops/tools/delegated-toolset.ts BUILD_REACH_TOOLS)
 *  is this set. */
export const CODE_WORKER_REACH: readonly string[] = selectTools({ tags: ["office-doc", "device", "http-api", "web-browse"] });

/** Each kind's kit. A kind with the shell holds every tool the shell's
 *  refusals name, or declares in worker-kits.test.ts why it does not. */
export const WORKER_KITS: Readonly<Record<WorkerKind, WorkerKit>> = {
  // Reads and searches the web, the workspace, images and memory, and writes
  // its notes. Also what a read-only op_submit_async lane runs as
  // (ops/tools/delegated-toolset.ts), where a worker with no work root writes nothing.
  research: { tools: [...toolsTagged("file-read", "file-search", "web-search", "web-read", "image-view", "memory-search"), "write"], reach: toolsTagged("office-doc") },
  // The coding kit and the long-running commands a test suite or a dev server
  // needs: a full suite outlives the bash timeout, which sends it to process_start.
  // Looks things up and sees what it built, as Claude Code's workers do: web
  // search, page reads and images held, the browser loadable, on a fresh
  // profile of the run's own (browser/worker-run-browser.ts).
  code: { tools: [...CODING_KIT, ...toolsTagged("process", "web-search", "web-read", "image-view")], reach: CODE_WORKER_REACH },
  // Shows a break with probes it may then remove, and runs the branch's suite.
  review: { tools: [...REVIEW_KIT, ...toolsTagged("file-delete", "process")], reach: [] },
  "read-only": { tools: toolsTagged("file-read", "file-search"), reach: [] },
};

/** The Office umbrella tools (each covers create/edit/read actions). A worker
 *  delegated a deck/doc/sheet/pdf task needs them: its bash is denied in a
 *  delegated session, so without these it has no route to the file at all. */
export const OFFICE_KIT: readonly string[] = toolsTagged("office-doc");
