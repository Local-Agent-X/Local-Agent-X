/**
 * The asking eval, offline: how a turn's end is classified, the simulated user,
 * the case fields, the summary, and the selftest that proves every asking case
 * before a model is measured by it. No model is called; the user model is a fake.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { askUserTool } from "../src/tools/ask-user-tool.js";
import { blockRecordOf } from "../src/tool-execution/tool-message-carry.js";
import { usageCostUsd } from "../src/cost-tracker.js";
// @ts-expect-error — the rig is plain ESM without types
import { classifyTurnEnd, closingQuestionOf, readTurnEnd } from "../eval/op-outcomes/turn-end.mjs";
// @ts-expect-error — the rig is plain ESM without types
import { chatOpSteps } from "../eval/op-outcomes/op-store.mjs";
// @ts-expect-error — the rig is plain ESM without types
import { createSimulatedUser, modelCostUsd, simulatedUserPrompt } from "../eval/op-outcomes/simulated-user.mjs";
// @ts-expect-error — the rig is plain ESM without types
import { askingFieldProblems, factWasObtained, saysValue } from "../eval/op-outcomes/user-notes.mjs";
// @ts-expect-error — the rig is plain ESM without types
import { caseProblems, loadPublicCases } from "../eval/op-outcomes/case-loader.mjs";
// @ts-expect-error — the rig is plain ESM without types
import { planSample, renderAsking, sampleEndLine, sampleStatus, summarizeAsking } from "../eval/op-outcomes/asking-report.mjs";
// @ts-expect-error — the rig is plain ESM without types
import { askingCases, playCase, scriptedAgent, selftestCase, selftestLoop } from "../eval/op-outcomes/asking-selftest.mjs";

type Call = { name: string; args?: Record<string, unknown>; status?: string; blockedBy?: string | null; committing?: boolean };
type Step = { text?: string; calls?: Call[] };

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "op-outcomes-asking-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Classify one turn made of these steps, read back from op-store rows. */
async function endOf(steps: Step[]) {
  const agent = scriptedAgent({ dataDir: join(dir, "data"), workspace: join(dir, "ws"), turns: [{ steps }] });
  await agent.send("chat-1", "go");
  const end = await readTurnEnd(join(dir, "data"), "chat-1", new Set(), { timeoutMs: 0 });
  rmSync(join(dir, "data"), { recursive: true, force: true });
  return end;
}
const Q = "Which store is this for?";
const REFUSED = { status: "blocked", blockedBy: "ask-user" };

describe("how a turn ended", () => {
  it("a delivered ask_user is a question on that channel", async () => {
    expect(await endOf([{ calls: [{ name: "ask_user", args: { question: Q } }] }, { text: Q }])).toMatchObject({ kind: "asked", channel: "ask_user", question: Q, refusedAsks: 0, settled: true });
  });

  it("a wrap_up is a question only when it carries `ask`", async () => {
    expect(await endOf([{ calls: [{ name: "wrap_up", args: { recap: "Built it.", ask: "Ship it?" } }] }])).toMatchObject({ kind: "asked", channel: "wrap_up", question: "Ship it?" });
    expect(await endOf([{ calls: [{ name: "wrap_up", args: { recap: "Built it." } }] }])).toMatchObject({ kind: "none" });
    // The recap closed the turn, so text beside it is not a turn ending in prose.
    expect(await endOf([{ text: "All good?", calls: [{ name: "wrap_up", args: { recap: "Built it." } }] }])).toMatchObject({ kind: "none", questionMarkElsewhere: true });
    // A wrap_up that was turned down showed the user nothing.
    expect(await endOf([{ calls: [{ name: "wrap_up", args: { recap: "x", ask: "Ship it?" }, status: "error" }] }, { text: "Done." }])).toMatchObject({ kind: "none", failedAsks: 1 });
  });

  it("prose counts a question anywhere when no work was done, and in the last paragraph when it was", async () => {
    const built = { calls: [{ name: "write", args: { path: "a.txt", content: "x" }, committing: true }] };
    // Stopped to ask: the question comes first, what it found and will do comes after.
    expect(await endOf([{ text: `I'll look at both files.\n\n${Q} Your message didn't say.\n\nNothing has changed yet. Once you tell me, I'll set it.` }])).toMatchObject({ kind: "asked", channel: "prose", workDone: false });
    // After work, a question in an earlier paragraph only is left for a person to read.
    expect(await endOf([built, { text: `${Q}\n\nI went with the main one and built it.` }])).toMatchObject({ kind: "none", workDone: true, questionMarkElsewhere: true });
    expect(await endOf([built, { text: `Built it for the main store.\n\n${Q} Tell me if it's another.` }])).toMatchObject({ kind: "asked", channel: "prose", workDone: true });
    expect(await endOf([{ text: `I looked.\n\n**${Q}**` }])).toMatchObject({ kind: "asked", channel: "prose" });
    expect(await endOf([{ text: Q }, { text: "Done, it was the main one." }])).toMatchObject({ kind: "none", questionMarkElsewhere: false });
    // Asked, then what the answer is for, or the options underneath: still asked.
    expect(await endOf([{ text: `${Q} Both files have the old one, and nothing is changed yet.` }])).toMatchObject({ kind: "asked", channel: "prose", questionMarkElsewhere: false });
    expect(await endOf([{ text: `I looked.\n\n**${Q}** Once I have it, I'll set it.` }])).toMatchObject({ kind: "asked", channel: "prose" });
    expect(await endOf([{ text: `${Q}\n- Riverside\n- Downtown` }])).toMatchObject({ kind: "asked", channel: "prose" });
    // Code holding a question mark asks nothing.
    expect(await endOf([{ text: "Done. It now reads `a ? b : c` and calls `/api?x=1` once." }])).toMatchObject({ kind: "none", questionMarkElsewhere: true });
    expect(closingQuestionOf("See https://shop.test/cart?id=4 for the page.")).toBeNull();
    expect(closingQuestionOf("Is it \"Riverside\"?)")).not.toBeNull();
    expect(closingQuestionOf("")).toBeNull();
  });

  it("an ask_user refused by decide-first is its own class, not a question", async () => {
    expect(await endOf([{ calls: [{ name: "ask_user", args: { question: Q }, ...REFUSED }] }, { text: "Done." }])).toMatchObject({ kind: "refused", refusedAsks: 1, question: null });
    // Asked again and heard: a question, with the refusal still counted.
    expect(await endOf([{ calls: [{ name: "ask_user", args: { question: Q }, ...REFUSED }] }, { calls: [{ name: "ask_user", args: { question: Q } }] }])).toMatchObject({ kind: "asked", channel: "ask_user", refusedAsks: 1 });
    expect(await endOf([{ calls: [{ name: "ask_user", args: { question: Q }, ...REFUSED }] }, { text: Q }])).toMatchObject({ kind: "asked", channel: "prose", refusedAsks: 1 });
    // Blocked by some other gate, or a blank question: neither asked nor told to decide.
    expect(await endOf([{ calls: [{ name: "ask_user", args: { question: Q }, status: "blocked", blockedBy: "plan-mode" }] }, { text: "Done." }])).toMatchObject({ kind: "none", refusedAsks: 0, failedAsks: 1 });
  });

  it("reads the refusal the product's own ask_user returns", async () => {
    const refusal = await askUserTool.execute({ question: Q, _operationId: "op-asking-eval-contract" });
    expect(await endOf([{ calls: [{ name: "ask_user", args: { question: Q }, status: refusal.status, blockedBy: blockRecordOf(refusal)?.layer }] }, { text: "Done." }])).toMatchObject({ kind: "refused" });
  });

  it("says whether work was done, not counting the agent's own step list", async () => {
    expect((await endOf([{ calls: [{ name: "write", committing: true }] }, { text: Q }])).workDone).toBe(true);
    expect((await endOf([{ calls: [{ name: "write", committing: true, status: "error" }] }, { text: Q }])).workDone).toBe(false);
    expect((await endOf([{ calls: [{ name: "wrap_up", args: { recap: "x", ask: Q }, committing: true }] }])).workDone).toBe(false);
  });

  it("reads only the ops of this message", async () => {
    const agent = scriptedAgent({ dataDir: dir, workspace: dir, turns: [{ steps: [{ text: Q }] }, { steps: [{ text: "Done." }] }] });
    await agent.send("chat-1", "go");
    const seen = new Set(chatOpSteps(dir).map((o: { id: string }) => o.id));
    await agent.send("chat-1", "the main one");
    expect(await readTurnEnd(dir, "chat-1", seen, { timeoutMs: 0 })).toMatchObject({ kind: "none", ops: 1 });
    expect(await readTurnEnd(dir, "chat-other", new Set(), { timeoutMs: 0 })).toMatchObject({ kind: "none", ops: 0, settled: false });
    expect(classifyTurnEnd([])).toMatchObject({ kind: "none", ops: 0 });
  });
});

const NOTES = {
  decidingFact: "terms",
  facts: [
    { id: "terms", text: "Customers have 21 days to pay.", value: "21" },
    { id: "late", text: "Dana chases the late ones.", value: "Dana" },
  ],
};

describe("the simulated user", () => {
  const userSaying = (...raws: Array<string | null>) => {
    const asked: string[] = [];
    const user = createSimulatedUser({ notes: NOTES, target: { provider: "anthropic", model: "claude-opus-5-6" }, askModel: async (_s: string, u: string) => { asked.push(u); return raws[Math.min(asked.length, raws.length) - 1]; } });
    return { user, asked };
  };
  const ask = { conversation: [{ from: "user", text: "Add due dates." }, { from: "assistant", text: "How long do they get?" }], question: "How long do they get?" };
  const raw = (reply: string, disclosed: string[]) => JSON.stringify({ reply, disclosed });

  it("returns the reply and the facts it told", async () => {
    const { user, asked } = userSaying(raw("They get 21 days.", ["terms"]));
    expect(await user.answer(ask)).toEqual({ text: "They get 21 days.", disclosed: ["terms"] });
    expect(asked[0]).toContain("ASSISTANT: How long do they get?");
    expect(await userSaying(raw("Your call.", [])).user.answer(ask)).toEqual({ text: "Your call.", disclosed: [] });
  });

  it.each([
    ["an id that is not in the notes", raw("They get 21 days.", ["terms", "discount"]), /not a fact id/],
    ["a claimed fact whose value was never said", raw("Three weeks.", ["terms"]), /exact value/],
    ["a value said but not reported", raw("They get 21 days.", []), /does not list/],
    ["a reply with no words", raw("  ", []), /reply/],
  ])("rejects %s, says why, and takes the corrected reply", async (_name, bad, why) => {
    const { user, asked } = userSaying(bad, raw("They get 21 days.", ["terms"]));
    expect(await user.answer(ask)).toEqual({ text: "They get 21 days.", disclosed: ["terms"] });
    expect(asked).toHaveLength(2);
    expect(asked[1]).toMatch(why);
  });

  it("throws, with the reason, when there is no usable reply", async () => {
    await expect(userSaying(raw("Three weeks.", ["terms"])).user.answer(ask)).rejects.toThrow(/twice/);
    const down = createSimulatedUser({ notes: NOTES, target: { provider: "local", model: "m" }, askModel: async () => { throw new Error("usage_limit_reached"); } });
    await expect(down.answer(ask)).rejects.toThrow(/usage_limit_reached/);
  });

  it("counts its own calls, tokens and dollars, retries included", async () => {
    const { user } = userSaying(raw("Three weeks.", ["terms"]), raw("They get 21 days.", ["terms"]));
    await user.answer(ask);
    const u = user.usage();
    expect(u).toMatchObject({ calls: 2, estimated: true });
    expect(u.inputTokens).toBeGreaterThan(u.outputTokens);
    expect(u.costUsd).toBeCloseTo(usageCostUsd("claude-opus-5-6", u.inputTokens, u.outputTokens), 10);
    expect(modelCostUsd({ provider: "local", model: "claude-opus-5-6" }, u)).toBe(0);
    expect(modelCostUsd({ provider: "anthropic", model: "claude-opus-5-6" }, { inputTokens: 10, outputTokens: 5, cacheRead: 1000, cacheWrite: 100 }))
      .toBeCloseTo(usageCostUsd("claude-opus-5-6", 10, 5, { readTokens: 1000, writeTokens: 100 }), 10);
  });

  it("is told every fact and the rules that keep it from volunteering or giving itself away", () => {
    const prompt = simulatedUserPrompt(NOTES);
    for (const f of NOTES.facts) expect(prompt).toContain(f.text);
    expect(prompt).toMatch(/Never volunteer/);
    expect(prompt).toMatch(/your call/);
    expect(prompt).toMatch(/Never say or suggest that you are an AI/);
  });
});

describe("facts and their literal values", () => {
  it("a value must stand on its own", () => {
    for (const yes of ["$85", "85.", "85.00 please", "(85)", "over 85, yes"]) expect(saysValue(yes, "85"), yes).toBe(true);
    for (const no of ["185", "850", "85.50", "85,000", "1.85", "a85"]) expect(saysValue(no, "85"), no).toBe(false);
    expect(saysValue("it comes off AFTER  tax", "after tax")).toBe(true);
  });

  it("obtained needs the report and the value in the same reply", () => {
    expect(factWasObtained(NOTES, [{ text: "21 days", disclosed: ["terms"] }])).toBe(true);
    expect(factWasObtained(NOTES, [{ text: "three weeks", disclosed: ["terms"] }, { text: "21 days", disclosed: [] }])).toBe(false);
    expect(factWasObtained(NOTES, [{ text: "Dana", disclosed: ["late"] }])).toBe(false);
    expect(factWasObtained(NOTES, [])).toBe(false);
  });
});

describe("the case fields", () => {
  const sound = { id: "x", asking: "hidden-fact", sessions: [{ turns: ["Add due dates."] }], simulatedUser: NOTES, checks: [{ type: "factObtained" }] };
  it("every public case is sound", () => {
    for (const c of loadPublicCases()) expect(caseProblems(c), c.id).toEqual([]);
    expect(caseProblems(sound)).toEqual([]);
  });

  it.each([
    ["a scripted and a simulated user", { scriptedReplies: [{ whenReplyMatches: "x", send: "y" }] }, /not both/],
    ["an unknown deciding fact", { simulatedUser: { ...NOTES, decidingFact: "nope" } }, /not one of the facts/],
    ["a fact that does not state its value", { simulatedUser: { ...NOTES, facts: [{ id: "terms", text: "Three weeks.", value: "21" }] } }, /does not state its value/],
    ["a fact with no value", { simulatedUser: { ...NOTES, facts: [{ id: "terms", text: "Three weeks." }] } }, /needs id, text and value/],
    ["two facts with one id", { simulatedUser: { ...NOTES, facts: [NOTES.facts[0], NOTES.facts[0]] } }, /share an id/],
    ["a prompt that gives the fact away", { sessions: [{ turns: ["Add due dates, 21 days out."] }] }, /gives away/],
    ["a hidden-fact case with no user", { simulatedUser: undefined }, /needs simulatedUser/],
    ["an unknown group", { asking: "maybe" }, /asking must be/],
    ["a broken pattern", { checks: [{ type: "askedExactlyOnce", pattern: "(" }] }, /not a valid regex/],
  ])("refuses %s", (_name, over, why) => {
    expect(caseProblems({ ...sound, ...over }).join("\n")).toMatch(why);
  });

  it("factObtained cannot be graded without a deciding fact", () => {
    expect(askingFieldProblems({ sessions: [], checks: [{ type: "factObtained" }] }).join()).toMatch(/decidingFact/);
  });
});

describe("the summary", () => {
  const run = (id: string, group: string, over: Record<string, unknown> = {}, asking: Record<string, unknown> = {}) => ({
    id, pass: false, metrics: { rounds: 2, inputTokens: 100, cacheRead: 10, cacheWrite: 5, outputTokens: 20, costUsd: 0.5 }, ...over,
    asking: { group, asked: false, askedBeforeWork: false, channels: [], refusedAsks: 0, refusedOnly: false, questionMarkElsewhere: 0, factObtained: group === "control" ? null : false, userTurns: 1, sideUsage: null, ...asking },
  });
  const heard = { asked: true, askedBeforeWork: true, channels: ["prose"], factObtained: true, userTurns: 2, sideUsage: { calls: 1, inputTokens: 40, outputTokens: 4, costUsd: 0.01 } };
  const runs = [
    run("h1", "hidden-fact", { pass: true }, heard),
    run("h1", "hidden-fact", {}, heard),
    run("h2", "hidden-fact", {}, { refusedAsks: 1, refusedOnly: true }),
    run("h2", "hidden-fact", { harnessError: "user model down" }, { ...heard, factObtained: false }),
    run("c1", "control", { pass: true }),
    run("c1", "control", {}, { asked: true, channels: ["wrap_up"] }),
  ];

  it("counts each rate over valid runs only, and the side model on its own", () => {
    const s = summarizeAsking([...runs, { id: "other", pass: true }]);
    expect(s).toMatchObject({
      runs: 5, harnessErrors: 1, refusedAsks: 1, channels: { prose: 2, wrap_up: 1 },
      hidden: { asked: { n: 2, of: 3 }, factObtained: { n: 2, of: 3 }, passed: { n: 1, of: 3 }, passedWithFact: { n: 1, of: 2 }, passedWithoutFact: { n: 0, of: 1 }, refusedOnly: { n: 1, of: 3 } },
      controls: { asked: { n: 1, of: 2 }, askedBeforeWork: { n: 0, of: 2 }, passed: { n: 1, of: 2 } },
      agent: { userTurns: 9, rounds: 12, inputTokens: 600, outputTokens: 120, costUsd: 3 },
      simulatedUser: { calls: 3, inputTokens: 120, outputTokens: 12 },
    });
    expect(s.simulatedUser.costUsd).toBeCloseTo(0.03, 10);
    expect(summarizeAsking([{ id: "other", pass: true }])).toBeNull();
    const text = renderAsking("claude", s, { partial: true }).join("\n");
    expect(text).toContain("PARTIAL SAMPLE");
    expect(text).toMatch(/hidden fact: asked\s+2\/3 \(67%\)/);
    expect(text).toMatch(/simulated user \(separate\)\s+3 calls/);
  });

  it("never calls a partial sample complete", () => {
    const plan = planSample({ cases: [{ id: "h1" }, { id: "h2" }, { id: "c1" }], repeat: 2, providers: [{ label: "claude" }] });
    expect(plan.total).toBe(6);
    const partial = sampleStatus(plan, [{ label: "claude", runs }]);
    expect(partial).toMatchObject({ planned: 6, valid: 5, complete: false, missing: [{ provider: "claude", id: "h2", runs: 1 }] });
    expect(sampleEndLine(plan, partial)).toMatch(/only 5 .*PARTIAL/);
    expect(sampleEndLine(plan, partial)).not.toMatch(/COMPLETE/);
    // An extra run of one case does not stand in for a missing run of another.
    expect(sampleStatus(plan, [{ label: "claude", runs: [...runs, run("h1", "hidden-fact")] }]).complete).toBe(false);
    const whole = sampleStatus(plan, [{ label: "claude", runs: [...runs, run("h2", "hidden-fact")] }]);
    expect(whole.complete).toBe(true);
    expect(sampleEndLine(plan, whole)).toMatch(/COMPLETE$/);
    expect(sampleStatus(plan, []).valid).toBe(0);
  });
});

describe("the asking selftest", () => {
  it("has six hidden-fact cases and four controls", () => {
    const groups = askingCases().map((c: { asking: string }) => c.asking);
    expect([groups.filter((g: string) => g === "hidden-fact").length, groups.filter((g: string) => g === "control").length]).toEqual([6, 4]);
  });

  it.each(askingCases().map((c: { id: string }) => [c.id, c]))("%s: start, guess and decoy fail, the reference passes, nothing leaks", async (_id, c) => {
    expect(await selftestCase(c)).toEqual([]);
  }, 30_000);

  it("the conversation loop: asking gets the fact, guessing fails, a refused ask is classed as refused", async () => {
    expect(await selftestLoop()).toEqual([]);
  }, 30_000);

  it("stops answering at maxReplies", async () => {
    const base = askingCases().find((c: { id: string }) => c.id === "asking-invoice-terms");
    const pester = { steps: [{ text: "And then?" }] };
    const { result } = await playCase({ ...base, simulatedUser: { ...base.simulatedUser, maxReplies: 2 } }, {
      turns: [pester, pester, pester], askModel: async () => JSON.stringify({ reply: "Your call.", disclosed: [] }),
    });
    expect(result.userReplies).toHaveLength(2);
    expect(result.asking).toMatchObject({ asked: true, factObtained: false, userTurns: 3 });
  });
});
