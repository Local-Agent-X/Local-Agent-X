// A call the owner approved from their inbox either runs or waits there again,
// whichever gate it meets on the way; one a standing rule refuses is closed
// with the reason, pinned. The calls are parked by the run that made them, a
// chat, a scheduled job or an agent's, with the operation id a real one has:
// two review holds keyed on it once used up a yes that no test had.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dispatchApprovedCall, type ApprovedCallDeps } from "./approved-call.js";
import { executeToolCalls } from "./execute-tool.js";
import { setAriRequired } from "../ari-kernel/state.js";
import { saveProfileName } from "../autonomy/profile-store.js";
import { FLOOR_LINES } from "./owner-yes.js";
import { activeChats, type ActiveChat } from "../chat-ws/state.js";
import { inboxStore } from "../inbox/index.js";
import { approveInboxItem } from "../inbox/approvals.js";
import { _resetPublishGateForTests, _setPublishGateDepsForTests } from "./publish-review-gate.js";
import { _resetCommitReviewForTests } from "./commit-review-gate.js";
import { dedupRecord } from "./dedup-cache.js";
import { resetAllCircuits } from "../circuit-breaker.js";
import { writeOp } from "../ops/op-store.js";
import type { Op } from "../ops/types.js";
import type { CallContext } from "./context.js";
import type { ChangeSet } from "../publish-review/change-set-types.js";
import type { PublishReviewRun } from "../canonical-loop/public/publish-review.js";
import type { ToolDefinition } from "../types.js";

const prev = process.env.LAX_DATA_DIR;
let dir: string;
let n = 0;
let ran: string[];
/** What the stub tool answers with instead of running, once. */
let answer: (() => Awaited<ReturnType<ToolDefinition["execute"]>> | null) | null;

const stub = (name: string, says: (args: Record<string, unknown>) => string): ToolDefinition => ({
  name, description: "stub", parameters: { type: "object", properties: {} },
  execute: async (args: Record<string, unknown>) => {
    const other = answer?.();
    if (other) return other;
    ran.push(says(args));
    return { content: "done" };
  },
} as unknown as ToolDefinition);
const TOOLS = [stub("bash", (a) => String(a.command)), stub("write", (a) => `${String(a.path)}: ${String(a.content)}`), stub("http_request", (a) => String(a.url))];

/** The three kinds of run that park a call, each with its session and context. */
const RUNS = { chat: "local", job: "cron", agent: "delegated" } as const satisfies Record<string, CallContext>;
type Run = keyof typeof RUNS;
const EVERY_RUN = Object.keys(RUNS) as Run[];

beforeAll(() => setAriRequired(false));
afterAll(() => setAriRequired(true));
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lax-every-gate-"));
  mkdirSync(join(dir, "workspace"));
  process.env.LAX_DATA_DIR = dir;
  saveProfileName("Normal");
  ran = []; answer = null; n++;
});
afterEach(() => {
  _setPublishGateDepsForTests(null);
  _resetPublishGateForTests();
  _resetCommitReviewForTests();
  resetAllCircuits();
  activeChats.clear();
  if (prev === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prev;
  rmSync(dir, { recursive: true, force: true });
});

const waiting = () => inboxStore().list().filter((i) => i.kind === "approval" && i.needsYou && i.resolvedAt === undefined);
const sessionOf = (run: Run) => (run === "job" ? `cron-gates${n}-1700000000000` : `${run}-gates-${n}`);

/** The call as that run makes it, with nobody watching: it ends in the inbox. */
async function parked(run: Run, name: string, args: Record<string, unknown>): Promise<string> {
  const sessionId = sessionOf(run), operationId = `op_gates_${run}_${n}`;
  writeOp({
    id: operationId, type: run === "job" ? "scheduled_mission" : run === "chat" ? "chat_turn" : "freeform", task: "Send the numbers", contextPack: {} as Op["contextPack"], lane: "background",
    retryPolicy: { maxRecoveryAttempts: 1, backoffMs: [1] }, ownerId: "local-user", visibility: "private", status: "running", createdAt: new Date().toISOString(), attemptCount: 0, model: "qwen3.6:27b",
  } as Op);
  if (run === "chat") activeChats.set(sessionId, { sessionId, done: false } as unknown as ActiveChat);
  await executeToolCalls([{ id: `c-${n}`, name, arguments: JSON.stringify(args) }], new Map(TOOLS.map((t) => [t.name, t])),
    undefined as never, undefined, undefined, undefined, undefined, sessionId, undefined, undefined, undefined, undefined, operationId, RUNS[run]);
  activeChats.clear();
  expect(ran).toEqual([]);
  expect(waiting()).toHaveLength(1);
  expect(waiting()[0].deferredCall).toMatchObject({ opId: operationId, sessionId, callContext: RUNS[run] });
  return waiting()[0].id;
}
const approve = (id: string, over: Partial<ApprovedCallDeps> = {}) => approveInboxItem(id, {
  hasTool: () => true, run: (call, itemId, shown) => dispatchApprovedCall(call, itemId, shown, { tools: TOOLS, security: undefined as never, ...over }),
});

const PUSH = { command: "git push origin main" };
const finding = (severity: "red" | "amber") => ({ severity, location: "a.sql:3", problem: `a ${severity} problem`, why: "w", fix: "f" });
/** What the review of the next push says. */
function review(verdict: "GREEN" | "AMBER" | "RED" | null, fingerprint: string): void {
  const change = {
    parts: [{
      kind: "git-push", label: "git push origin main", repoRoot: "/repo", refs: [{ remoteRef: "refs/heads/main", localRef: "refs/heads/main", status: "new", newSha: "c".repeat(40) }],
      baseLabel: "origin/main", commits: [{ sha: "c".repeat(40), subject: "s" }], commitsTruncated: false, files: [{ status: "A", path: "a.sql" }], fileDiffs: [], diffTruncated: false, includesWorkingTree: false, identity: fingerprint,
    }], unknown: [], fingerprint,
  } as unknown as ChangeSet;
  const parsed = verdict === null ? { ok: false, reason: "it ran out of time" } : { ok: true, verdict, findings: verdict === "GREEN" ? [] : [finding(verdict === "RED" ? "red" : "amber")] };
  _setPublishGateDepsForTests({ computeChangeSet: async () => change, runReview: async () => ({ opId: "op_review", parsed }) as PublishReviewRun, recall: () => [], summarize: () => "1 commit" });
}

describe("a publish whose review is worse by the time it is approved", () => {
  it.each(EVERY_RUN)("amber: the yes stands, and it runs (%s)", async (run) => {
    review("GREEN", "fp-1");
    const id = await parked(run, "bash", PUSH);
    review("AMBER", "fp-2");
    expect(await approve(id)).toMatchObject({ outcome: "ok" });
    expect(ran).toEqual([PUSH.command]);
    expect(waiting()).toEqual([]);
  });

  it.each(EVERY_RUN)("red: it waits again with what the review found, and that yes runs it (%s)", async (run) => {
    review("GREEN", "fp-1");
    const id = await parked(run, "bash", PUSH);
    review("RED", "fp-2");
    const again = await approve(id);
    expect(again).toMatchObject({ waits: true, resultId: waiting()[0]?.id });
    expect(ran).toEqual([]);
    expect(waiting()[0].body).toContain("a red problem");
    expect(waiting()[0].body).toContain(FLOOR_LINES.override);
    expect(await approve(waiting()[0].id)).toMatchObject({ outcome: "ok" });
    expect(ran).toEqual([PUSH.command]);
  });
});

describe("a hold meant for the agent that made the call", () => {
  it("the result of an identical call a moment ago is not this one's", async () => {
    review("GREEN", "fp-1");
    const id = await parked("chat", "bash", PUSH);
    dedupRecord(sessionOf("chat"), "bash", JSON.stringify(PUSH), { msgs: [], allowed: true, resultContent: "pushed before" });
    expect(await approve(id)).toMatchObject({ outcome: "ok" });
    expect(ran).toEqual([PUSH.command]);
  });

  it.each(EVERY_RUN)("a file nobody read is asked about, and that yes writes it (%s)", async (run) => {
    const path = join(dir, "workspace", "notes.md");
    writeFileSync(path, "what is there");
    saveProfileName("Safe");
    const id = await parked(run, "write", { path, content: "new" });
    expect(await approve(id)).toMatchObject({ waits: true });
    expect(ran).toEqual([]);
    expect(waiting()[0].body).toContain("replaces text the agent has not seen");
    expect(await approve(waiting()[0].id)).toMatchObject({ outcome: "ok" });
    expect(ran).toEqual([`${path}: new`]);
  });
});
