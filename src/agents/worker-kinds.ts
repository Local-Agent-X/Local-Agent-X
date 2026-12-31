/**
 * The workers the harness starts for a job, by kind (research, code, review,
 * read-only), as opposed to the agents on a team's roster (the catalog's
 * templates). The chat names the kind; the harness owns what the kind holds
 * (WORKER_KITS, tools/tool-kits.ts) and how it is told to work (here). On
 * 2026-12-11 the chat had no other way to hand off code than the team Coder,
 * whose saved tools left four workers unable to remove their own probes.
 * Plan: docs/proposals/harness-worker-kinds.md.
 */
import { rememberWorkerRun } from "./worker-follow-up.js";
import { readerWorkspace } from "../agency/agent-workspace.js";
import type { AgentDefinition, InvokeOpts, RunRef } from "./types.js";
import { invokeDefinition } from "./invoke.js";
import { WORKER_KITS, type WorkerKind } from "../tools/tool-kits.js";
import { toolsTagged } from "../tool-registry.js";
import { SKEPTIC_BREAK_GROUNDS } from "../auto-build/chunk-review/skeptic-bar.js";
import { isEnforcedPlanMode } from "../canonical-loop/public/plan-ledger.js";

export const WORKER_KINDS = Object.keys(WORKER_KITS) as WorkerKind[];

export function isWorkerKind(value: unknown): value is WorkerKind {
  return typeof value === "string" && (WORKER_KINDS as string[]).includes(value);
}

interface KindBrief {
  name: string;
  description: string;
  prompt: string;
}

// A reviewer is held to the change's task, as the build's skeptic is held to
// its chunk's contract (skeptic-bar.ts), and on the same grounds past the
// task's own lines. Without a bar a reviewer of a simple calculator returned
// two real arithmetic bugs among fourteen accessibility and polish items,
// conventions it called "may be intended" among them (2026-12-13).
const REVIEW_GROUNDS = [
  "something the task asks for that the change does not do, or does wrongly, quoted from the task",
  // A worker has a task, not a build plan's done-when lines or `spec/`.
  ...SKEPTIC_BREAK_GROUNDS.filter((ground) => !/done-when|spec\//.test(ground)),
];

const REVIEW_PROMPT =
  "You are a reviewer. You judge the change the task names; you do not fix it. Read the diff and run its tests. " +
  "Look for what tests miss: a test weakened, skipped or deleted; changes outside the task; an approach that " +
  "passes but is wrong; a change to the check that judges the work. Show a suspected break with a probe test " +
  "you write, run and then delete, rather than arguing it; one you feed the interpreter on stdin " +
  "(`node - <<'EOF'`) writes no file, so it is open to you even when told to change nothing.\n\n" +
  "The change needs changes only when you show one of:\n" +
  REVIEW_GROUNDS.map((ground) => `- ${ground};\n`).join("") +
  "Everything else is a follow-up: behavior the task leaves open, a convention you would not have chosen, " +
  "polish, style. Leave out what you think may be intended. A finding you could not run is a suspicion: say so, " +
  "and it does not decide the verdict.\n\n" +
  "Report your verdict first (approve, or changes needed), then each finding with its file and line and the " +
  "evidence (the probe and what it printed), then the few follow-ups that matter most, one line each.";

/**
 * When a chat starts a reviewer on its own change, said on the tool that
 * starts one (agent_spawn, tools.ts). A judgment the agent makes, as the owner
 * wants it: no review forced on every change, none the user has to ask for.
 * Live 2026-12-22 a medium model tightened a site's security policy in a deploy
 * config, called it verified on a build that never reads that file, and
 * committed; the reviewer was among its tools and nothing said when to use it.
 *
 * Said in the full description only, which a strong model reads. The short
 * text a medium or weak tier is sent carried it too for a day: the same model
 * quoted it back word for word and committed without a review in three
 * replays out of three. Below the strong tier the harness starts the review
 * itself, before the commit (tool-execution/commit-review-gate.ts).
 */
export const WHEN_TO_REVIEW =
  "When to start a review yourself: a check proves only what it ran, and a passing build says nothing about a " +
  "file it never reads. Before you commit or call done a change your own check did not run (security headers, " +
  "access rules, a migration, a deploy config) or one that is hard to undo, start a review with work_dir (the " +
  "project) and a task that says what was asked, what changed and what must keep working, not your conclusion; " +
  "fix what it shows first. A change your tests or a run did exercise needs no reviewer.";

const BRIEFS: Readonly<Record<WorkerKind, KindBrief>> = {
  research: {
    name: "Research worker",
    description: "Finds things out from the web and the workspace and reports them with sources.",
    prompt:
      "You are a research worker. Find out what the task asks, from the web and the files you were pointed at. " +
      "Say where each fact came from (its URL or file path), and say plainly what you could not find or confirm. " +
      "Write notes to a file only when the task asks for one. You change nothing else.",
  },
  code: {
    name: "Code worker",
    description: "Makes a code change in its own copy of the project and tests it.",
    prompt:
      "You are a code worker. Make the change the task asks for in the folder you were given; it is your own copy " +
      "of the project, on its own branch. Stay on that branch: do not create or switch branches, and do not merge " +
      "anything unless the harness sends you a conflict to settle; when you finish, the harness runs the project's tests on your branch and on the base, and merges " +
      "only if nothing that was not failing before fails now and no passing test is gone. Keep the change to the task. Run the tests that " +
      "cover what you changed (process_start for a suite that runs long), and never weaken a test to make it pass. " +
      "Remove probes and scratch files you made with delete_file before you finish. " +
      "In your report: the files you changed, the tests you ran and their result, and what you did not verify.",
  },
  review: {
    name: "Reviewer",
    description: "Checks a change for what its tests miss, and shows each problem with evidence.",
    prompt: REVIEW_PROMPT,
  },
  "read-only": {
    name: "Read-only worker",
    description: "Reads and searches files to answer a question, and changes nothing.",
    prompt:
      "You are a read-only worker. Read and search to answer the task; change nothing. " +
      "Answer first, with the file path behind each point.",
  },
};

/** The definition a kind runs as: its brief and its kit, no catalog entry.
 *  A kind with a reach also holds tool_search, and its brief names what that
 *  reach is: tool_search lists every match, and only the reach loads. */
export function workerKindDefinition(kind: WorkerKind): AgentDefinition {
  const brief = BRIEFS[kind];
  const { tools, reach } = WORKER_KITS[kind];
  const reachLine = reach.length > 0
    ? `\n\nWhen the job needs one of these, load it with tool_search by its exact name: ${reach.join(", ")}. No other tool can be loaded.`
    : "";
  return {
    id: `kind-${kind}`,
    name: brief.name,
    role: kind,
    systemPrompt: brief.prompt + reachLine,
    allowedTools: reach.length > 0 ? [...tools, "tool_search"] : [...tools],
    description: brief.description,
  };
}

/** Whether a worker of `kind` can call `tool`: its kit, its reach, or the step
 *  list every job run is given. */
export function workerKindCanCall(kind: WorkerKind, tool: string): boolean {
  const { tools, reach } = WORKER_KITS[kind];
  return tools.includes(tool) || reach.includes(tool) || toolsTagged("tasks").includes(tool) || (tool === "tool_search" && reach.length > 0);
}

/** The kinds that can call every one of `tools`, as a caller names them; null when none can. */
export function kindsThatCanCall(tools: readonly string[]): string | null {
  const able = WORKER_KINDS.filter((kind) => tools.every((tool) => workerKindCanCall(kind, tool)));
  if (able.length === 0) return null;
  return able.map((kind) => (kind === "code" ? "agent_spawn kind `code` (work_dir may be a new folder name)" : `agent_spawn kind \`${kind}\``)).join(" or ");
}

/** Why a kind cannot start with these options, or null. A code worker changes
 *  a project, so it needs the folder of that project: without one the run
 *  would fall back to a worktree of this app's own source. And a chat in
 *  plan mode may not change files until its plan is approved, so it starts no
 *  worker whose job is to change them (op_submit's build lane is refused the
 *  same way, ops/tools/work-root.ts). The other kinds start there, and run
 *  under the ban a planning chat hands down (ops/delegation.ts). */
export function workerKindRefusal(kind: WorkerKind, opts: Pick<InvokeOpts, "workDir" | "parentSessionId">): string | null {
  if (kind === "code" && !opts.workDir) {
    return "A code worker needs work_dir: the project or repo it changes (an absolute path), or a new folder name under the workspace.";
  }
  if (kind === "code" && opts.parentSessionId && isEnforcedPlanMode(opts.parentSessionId)) {
    return "Plan mode is on for this session: a code worker would change files where you may not. A research, review or read-only worker can still look things up; start the code worker once the user has approved the plan.";
  }
  return null;
}

/** Start a worker of `kind`. It is a job run: on no team, with its kit and
 *  the step list as its surface, and its reach loadable on demand. */
export function invokeWorkerKind(kind: WorkerKind, task: string, opts: InvokeOpts): RunRef {
  const refusal = workerKindRefusal(kind, opts);
  if (refusal) throw new Error(refusal);
  // Only a code worker changes a repo (owner's ruling, 2026-12-13): the others
  // read it in place and write to a scratch of their own (readerWorkspace).
  const reader = kind !== "code" && opts.workDir ? readerWorkspace(opts.workDir) : null;
  const where = reader ? { workDir: undefined, workRoot: reader.workRoot, writesOnlyUnder: reader.writesOnlyUnder } : {};
  // Its conversation is kept when it ends, so a follow-up goes on with the
  // same worker (worker-follow-up.ts), as a Claude Code worker's does.
  const ref = invokeDefinition(workerKindDefinition(kind), task, {
    ...opts, ...where, jobRun: true, keepTranscript: true, toolReach: WORKER_KITS[kind].reach, ...(kind === "code" ? { mergeGate: true } : {}),
  });
  rememberWorkerRun(ref.runId, kind, opts);
  return ref;
}
