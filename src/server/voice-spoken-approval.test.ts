import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { ANSWER_IN_APP, ANSWER_WINDOW_MS, ASK_AGAIN, IN_APP_WINDOW_MS, LEFT_UNDONE, STILL_IN_APP, approvalQuestion, classifySpokenAnswer, createSpokenApprovals, isPlainRefusal, type SpokenApprovalDeps } from "./voice-spoken-approval.js";

describe("classifySpokenAnswer", () => {
  it.each(["Yes.", "yeah", "Yep, go ahead", "Sure, send it", "OK do it", "yes please", "Go for it", "Sounds good"])("%s is a yes", (text) => {
    expect(classifySpokenAnswer(text)).toBe("yes");
  });

  it.each(["No.", "nope", "Don't send it", "Cancel that", "wait", "hold on", "not yet"])("%s is a no", (text) => {
    expect(classifySpokenAnswer(text)).toBe("no");
  });

  it.each([
    "yes but change the subject first",
    "what is it going to say",
    "no wait yes",
    "yeah send it to my wife and also my brother and my mom",
    "right",
  ])("%s is unclear", (text) => {
    expect(classifySpokenAnswer(text)).toBe("unclear");
  });
});

describe("isPlainRefusal", () => {
  it.each(["No.", "no thanks", "Never mind.", "don't send it", "Cancel that", "stop", "forget it", "not now please"])("%s refuses", (text) => {
    expect(isPlainRefusal(text)).toBe(true);
  });
  it.each(["no idea where my keys are", "don't forget the milk", "I'm on it", "yes", "thank you", "stop by the store later", "нет", "never"])("%s does not", (text) => {
    expect(isPlainRefusal(text)).toBe(false);
  });
});

describe("approvalQuestion", () => {
  it("asks about the call's own approval line, not the model's words", () => {
    expect(approvalQuestion("Send email to bob@example.com: \"Notes\".")).toBe(' That needs your OK: Send email to bob@example.com: "Notes". Should I go ahead?');
  });

  it("cuts a long line", () => {
    const q = approvalQuestion(`Run command: "${"x".repeat(400)}"`);
    expect(q.length).toBeLessThan(220);
    expect(q).toContain("…");
  });
});

/** A spoken-approval setup whose answers come from `answers`, in order. */
function setup(answers: Array<string | null>, overrides: Partial<SpokenApprovalDeps> = {}) {
  const spoken: string[] = [];
  const resolved: Array<[string, boolean | "unanswered"]> = [];
  const turn = new AbortController();
  let settle!: () => void;
  const done = new Promise<void>((r) => { settle = r; });
  const deps: SpokenApprovalDeps = {
    speak: (line) => spoken.push(line),
    awaitAnswer: async () => answers.shift() ?? null,
    turnSignal: turn.signal,
    log: () => {},
    resolve: (id, approved) => { resolved.push([id, approved]); settle(); return true; },
    leave: (id) => { resolved.push([id, "unanswered"]); settle(); },
    ...overrides,
  };
  const approvals = createSpokenApprovals(deps);
  return { spoken, resolved, turn, done, approvals };
}

const ASK = { approvalId: "apr-1", context: "Send email to bob@example.com", toolName: "email_send" };

describe("createSpokenApprovals", () => {
  it("asks out loud and a yes approves the call", async () => {
    const s = setup(["yes go ahead"]);
    s.approvals.requested(ASK);
    await s.done;
    expect(s.spoken).toEqual([approvalQuestion(ASK.context)]);
    expect(s.resolved).toEqual([["apr-1", true]]);
  });

  it("a no declines it", async () => {
    const s = setup(["no don't"]);
    s.approvals.requested(ASK);
    await s.done;
    expect(s.resolved).toEqual([["apr-1", false]]);
  });

  it("an unclear answer is asked once more", async () => {
    const s = setup(["what will it say", "yes"]);
    s.approvals.requested(ASK);
    await s.done;
    expect(s.spoken).toEqual([approvalQuestion(ASK.context), ASK_AGAIN]);
    expect(s.resolved).toEqual([["apr-1", true]]);
  });

  it("two unclear answers are neither a yes nor a no", async () => {
    const s = setup(["hmm", "maybe later"]);
    s.approvals.requested(ASK);
    await s.done;
    expect(s.resolved).toEqual([["apr-1", "unanswered"]]);
  });

  it("silence is no answer", async () => {
    const s = setup([null]);
    s.approvals.requested(ASK);
    await s.done;
    expect(s.resolved).toEqual([["apr-1", "unanswered"]]);
  });

  it("two asks at once are asked one after the other, each with its own answer", async () => {
    const s = setup(["yes", "no"]);
    s.approvals.requested(ASK);
    s.approvals.requested({ ...ASK, approvalId: "apr-2", context: "Delete notes.md" });
    await vi.waitFor(() => expect(s.resolved).toHaveLength(2));
    expect(s.spoken).toEqual([approvalQuestion(ASK.context), approvalQuestion("Delete notes.md")]);
    expect(s.resolved).toEqual([["apr-1", true], ["apr-2", false]]);
  });

  it("one settled in the app while another was being asked is not asked at all", async () => {
    const s = setup(["yes"]);
    s.approvals.requested(ASK);
    s.approvals.requested({ ...ASK, approvalId: "apr-2" });
    s.approvals.settled("apr-2");
    await s.done;
    await new Promise((r) => setTimeout(r, 0));
    expect(s.spoken).toHaveLength(1);
    expect(s.resolved).toEqual([["apr-1", true]]);
  });

  it("words begun before the question was over answer nothing, a no as little as a yes, and it is asked again", async () => {
    const s = setup(["", "", "yes"]);
    s.approvals.requested(ASK);
    await s.done;
    expect(s.spoken.slice(1)).toEqual([ASK_AGAIN, ASK_AGAIN]);
    expect(s.resolved).toEqual([["apr-1", true]]);
    const over = setup(["", "", ""]);
    over.approvals.requested(ASK);
    await over.done;
    expect(over.resolved).toEqual([["apr-1", "unanswered"]]);
  });

  it("a session with nobody to answer goes on without asking", async () => {
    const s = setup([], { awaitAnswer: undefined });
    s.approvals.requested(ASK);
    await s.done;
    expect(s.spoken).toEqual([]);
    expect(s.resolved).toEqual([["apr-1", "unanswered"]]);
  });

  it("an ask answered elsewhere stops waiting, and a late yes approves nothing", async () => {
    let cancelSignal!: AbortSignal;
    let answer!: (text: string | null) => void;
    const s = setup([], {
      awaitAnswer: (_ms, cancel) => { cancelSignal = cancel; return new Promise((r) => { answer = r; }); },
    });
    s.approvals.requested(ASK);
    await Promise.resolve();
    s.approvals.settled("apr-1");
    expect(cancelSignal.aborted).toBe(true);
    answer("yes");
    await s.done;
    expect(s.resolved).toEqual([["apr-1", "unanswered"]]);
  });

  describe("a question too long to say", () => {
    const LONG = { ...ASK, spoken: "" };
    /** Hears `said` a second apart, then nothing until the window closes. */
    const hears = (...said: string[]) => ({
      awaitAnswer: (ms: number, cancel: AbortSignal) => new Promise<string | null>((r) => {
        const words = said.shift();
        setTimeout(() => r(words ?? null), words === undefined ? ms : 1_000);
        cancel.addEventListener("abort", () => r(null), { once: true });
      }),
    });
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it("sends the user to the app, and leaves the card to be answered there", async () => {
      const s = setup([], hears());
      s.approvals.requested(LONG);
      await vi.advanceTimersByTimeAsync(ANSWER_WINDOW_MS);
      expect(s.spoken).toEqual([ANSWER_IN_APP]);
      expect(ANSWER_IN_APP).toContain("answer it in the app");
      expect(s.resolved).toEqual([]);
      s.approvals.settled("apr-1");
      await vi.advanceTimersByTimeAsync(IN_APP_WINDOW_MS);
      expect(s.spoken).toEqual([ANSWER_IN_APP]);
      expect(s.resolved.filter(([, how]) => how !== "unanswered")).toEqual([]);
    });

    it("a yes or other talk is not an answer: told once more, and the card keeps waiting", async () => {
      const s = setup([], hears("no idea where my keys are", "they are on the table", "yes"));
      s.approvals.requested(LONG);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(s.resolved).toEqual([]);
      expect(s.spoken).toEqual([ANSWER_IN_APP, STILL_IN_APP, STILL_IN_APP]);
      await vi.advanceTimersByTimeAsync(IN_APP_WINDOW_MS);
      expect(s.resolved).toEqual([["apr-1", "unanswered"]]);
    });

    it("a refusal said out loud declines it", async () => {
      const s = setup([], hears("Never mind."));
      s.approvals.requested(LONG);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(s.resolved).toEqual([["apr-1", false]]);
      expect(s.spoken).toEqual([ANSWER_IN_APP]);
    });

    it("the turn ending ends it: no card left behind, and nobody said no", async () => {
      const s = setup([], hears());
      s.approvals.requested(LONG);
      await vi.advanceTimersByTimeAsync(1_000);
      s.turn.abort();
      await vi.advanceTimersByTimeAsync(0);
      expect(s.resolved).toEqual([["apr-1", "unanswered"]]);
      expect(s.spoken).toEqual([ANSWER_IN_APP]);
    });

    it("nobody answers: says so and leaves it, so the turn goes on", async () => {
      const s = setup([], hears());
      s.approvals.requested(LONG);
      await vi.advanceTimersByTimeAsync(IN_APP_WINDOW_MS);
      expect(s.spoken).toEqual([ANSWER_IN_APP, LEFT_UNDONE]);
      expect(s.resolved).toEqual([["apr-1", "unanswered"]]);
    });
  });

  it("a turn that ends while waiting is not a yes", async () => {
    let answer!: (text: string | null) => void;
    const s = setup([], { awaitAnswer: () => new Promise((r) => { answer = r; }) });
    s.approvals.requested(ASK);
    await Promise.resolve();
    s.turn.abort();
    answer("yes");
    await s.done;
    expect(s.resolved).toEqual([["apr-1", "unanswered"]]);
  });
});
