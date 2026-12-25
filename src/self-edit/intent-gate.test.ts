/**
 * intent-gate — schema-validated match/mismatch/unsure verdict.
 *
 * The classifier tests inject the model through the classifySchema `_llm` seam;
 * the gate, which takes no seam, gets the same reply text from a stand-in for
 * classifyWithLLM. No test touches the network. Locks in: which verdicts let
 * a self_edit run and which refuse it, the strict verdict enum (off-vocabulary →
 * single retry → null → caller's fallback), the tolerant reason field, the
 * classifier being told a config/ change is a self_edit intent, and the
 * deterministic affirmative-go-ahead backstop.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const { askModel, checkFault } = vi.hoisted(() => ({
  askModel: vi.fn<(ask: { userPrompt: string }) => Promise<string | null>>(),
  checkFault: { error: null as Error | null },
}));
vi.mock("../classifiers/classify-with-llm.js", () => ({ classifyWithLLM: askModel }));
// The real classifySchema turns a failed model call into null, so a check that
// throws has to be made to throw here.
vi.mock("../classifiers/schema-output.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../classifiers/schema-output.js")>();
  const classifySchema: typeof real.classifySchema = async (opts) => {
    if (checkFault.error) throw checkFault.error;
    return real.classifySchema(opts);
  };
  return { ...real, classifySchema };
});

import { checkSelfEditIntent, isAffirmativeGoAhead, selfEditIntentRefusal } from "./intent-gate.js";

type Llm = (systemPrompt: string, userPrompt: string) => Promise<string | null>;

const TASK = "patch the chat renderer so the caret clears on turn end";
const USER_MSG = "fix the chat freeze, the caret never goes away";
const ASSISTANT_MSG = "I can patch the renderer if you want.";

function check(llm: Llm) {
  return checkSelfEditIntent(TASK, USER_MSG, ASSISTANT_MSG, llm);
}

describe("checkSelfEditIntent — schema-validated path (injected _llm)", () => {
  it("accepts each valid verdict", async () => {
    for (const verdict of ["match", "mismatch", "unsure"] as const) {
      const llm = vi.fn<Llm>(async () => `{"verdict": "${verdict}", "reason": "because"}`);
      await expect(check(llm)).resolves.toEqual({ verdict, reason: "because" });
      expect(llm).toHaveBeenCalledTimes(1);
    }
  });

  it("an off-vocabulary verdict is rejected — single retry with error feedback, then null", async () => {
    const llm = vi.fn<Llm>(async () => `{"verdict": "maybe", "reason": "hmm"}`);
    await expect(check(llm)).resolves.toBeNull();
    expect(llm).toHaveBeenCalledTimes(2);
    expect(llm.mock.calls[1][1]).toContain("Your previous reply was invalid:");
  });

  it("self-corrects on retry", async () => {
    const llm = vi.fn<Llm>()
      .mockResolvedValueOnce(`the verdict is match`)
      .mockResolvedValueOnce(`{"verdict": "match", "reason": "user reported a bug"}`);
    await expect(check(llm)).resolves.toEqual({ verdict: "match", reason: "user reported a bug" });
    expect(llm).toHaveBeenCalledTimes(2);
  });

  it("tolerates a missing or non-string reason (verdict is the load-bearing field)", async () => {
    const missing = vi.fn<Llm>(async () => `{"verdict": "mismatch"}`);
    await expect(check(missing)).resolves.toEqual({ verdict: "mismatch", reason: "" });
    const numeric = vi.fn<Llm>(async () => `{"verdict": "unsure", "reason": 42}`);
    await expect(check(numeric)).resolves.toEqual({ verdict: "unsure", reason: "42" });
  });

  it("caps a runaway reason at 200 chars", async () => {
    const llm = vi.fn<Llm>(async () => `{"verdict": "match", "reason": "${"r".repeat(500)}"}`);
    const result = await check(llm);
    expect(result?.reason).toHaveLength(200);
  });

  it("LLM unavailable (null) → null without a retry (the gate then fails closed)", async () => {
    const llm = vi.fn<Llm>(async () => null);
    await expect(check(llm)).resolves.toBeNull();
    expect(llm).toHaveBeenCalledTimes(1);
  });
});

describe("checkSelfEditIntent — a change to the agent's own config/ is a self_edit intent", () => {
  // self_edit is the only route that writes config/, so a classifier told
  // self_edit is for source code alone answers "mismatch" to a config/
  // request, and the gate, which fails closed, strands every one of them.
  it("the classifier's \"match\" rule names config/ changes and gives one as an example", async () => {
    const llm = vi.fn<Llm>(async () => `{"verdict": "match", "reason": "config change"}`);
    await checkSelfEditIntent(
      "raise the default bash timeout to 300 seconds",
      "raise the default bash timeout to 5 minutes",
      "",
      llm,
    );
    const systemPrompt = llm.mock.calls[0][0];
    expect(systemPrompt).toMatch(/- "match":[^\n]*a change to the agent's own config\//);
    expect(systemPrompt).toContain(`"raise the default bash timeout"`);
  });
});

describe("isAffirmativeGoAhead — deterministic backstop", () => {
  it("matches explicit go-aheads anchored at the start", () => {
    expect(isAffirmativeGoAhead("yes")).toBe(true);
    expect(isAffirmativeGoAhead("  go ahead, ship it")).toBe(true);
    expect(isAffirmativeGoAhead("fix it please")).toBe(true);
  });

  it("matches a go-ahead said more than one way", () => {
    for (const said of ["Yes!", "ok.", "yes, please", "yes please", "please do", "please fix it", "yes, go ahead", "Yes. Ship it!!", "ok\ngo for it", "sure, do it please"]) {
      expect(isAffirmativeGoAhead(said), said).toBe(true);
    }
  });

  it("is the whole message: a word after the go-ahead leaves it to the classifier", () => {
    for (const said of [
      "yes?", "ok...", "do it later", "fix it later", "ok stop", "yeah no", "yes, but not yet", "ok but first tell me why",
      "go to sleep", "go ahead and explain it", "continue explaining", "ok thanks", "sure, what would it change?", "yes\nno", "goyes", "",
    ]) {
      expect(isAffirmativeGoAhead(said), said).toBe(false);
    }
  });

  it("does not match observations or questions", () => {
    expect(isAffirmativeGoAhead("i dont see the committed change")).toBe(false);
    expect(isAffirmativeGoAhead("did that actually work?")).toBe(false);
  });
});

describe("selfEditIntentRefusal — who may start a self_edit", () => {
  type Answer = "match" | "mismatch" | "unsure" | "unavailable" | "model call fails" | "check throws";

  const QUESTION = "why did the caret stay on screen after the reply?";
  const REMARK = "i dont see the committed change";
  const GO_AHEAD = "yes do it";
  const NOT_YET = "do it later";

  function classifierAnswers(answer: Answer) {
    if (answer === "check throws") checkFault.error = new Error("classifier broke");
    else if (answer === "model call fails") askModel.mockRejectedValue(new Error("provider down"));
    else if (answer === "unavailable") askModel.mockResolvedValue(null);
    else askModel.mockResolvedValue(`{"verdict": "${answer}", "reason": "because"}`);
  }

  function refusalFor(user: string, task = TASK, fromOutside = false) {
    return selfEditIntentRefusal(task, { user, assistant: ASSISTANT_MSG, fromOutside }, () => {});
  }

  beforeEach(() => {
    askModel.mockReset();
    checkFault.error = null;
  });

  it.each<[string, Answer, "runs" | "refused"]>([
    [QUESTION, "match", "runs"],
    [QUESTION, "mismatch", "refused"],
    [QUESTION, "unsure", "refused"],
    [QUESTION, "unavailable", "refused"],
    [QUESTION, "model call fails", "refused"],
    [QUESTION, "check throws", "refused"],
    [REMARK, "match", "runs"],
    [REMARK, "mismatch", "refused"],
    [REMARK, "unsure", "refused"],
    [REMARK, "unavailable", "refused"],
    [REMARK, "model call fails", "refused"],
    [REMARK, "check throws", "refused"],
    [GO_AHEAD, "match", "runs"],
    [GO_AHEAD, "mismatch", "refused"],
    [GO_AHEAD, "unsure", "runs"],
    [GO_AHEAD, "unavailable", "runs"],
    [GO_AHEAD, "model call fails", "runs"],
    [GO_AHEAD, "check throws", "runs"],
    [NOT_YET, "match", "runs"],
    [NOT_YET, "mismatch", "refused"],
    [NOT_YET, "unsure", "refused"],
    [NOT_YET, "unavailable", "refused"],
    [NOT_YET, "model call fails", "refused"],
    [NOT_YET, "check throws", "refused"],
  ])("last message %j, classifier: %s → %s", async (user, answer, outcome) => {
    classifierAnswers(answer);
    const refusal = await refusalFor(user);
    // One question to the model, unless the check broke before asking it.
    expect(askModel).toHaveBeenCalledTimes(answer === "check throws" ? 0 : 1);
    if (outcome === "runs") {
      expect(refusal).toBeNull();
      return;
    }
    expect(refusal).toMatch(/^BLOCKED/);
    expect(refusal).toContain(user);
    expect(refusal).toContain(TASK);
  });

  it.each<Answer>(["match", "mismatch", "unsure", "unavailable", "model call fails", "check throws"])(
    "a message from outside the app is refused without asking the classifier (which would say: %s)",
    async (answer) => {
      classifierAnswers(answer);
      for (const user of ["", GO_AHEAD]) {
        const refusal = await refusalFor(user, TASK, true);
        expect(refusal).toMatch(/^BLOCKED/);
        expect(refusal).toContain("outside this app");
      }
      expect(askModel).not.toHaveBeenCalled();
    },
  );

  it.each<Answer>(["match", "mismatch", "unsure", "unavailable", "model call fails", "check throws"])(
    "no message from the user is no permission, and nothing to ask the classifier about (which would say: %s)",
    async (answer) => {
      classifierAnswers(answer);
      const refusal = await refusalFor("");
      expect(refusal).toMatch(/^BLOCKED/);
      expect(refusal).toContain("no message from the user");
      expect(askModel).not.toHaveBeenCalled();
    },
  );

  it("the owner's yes to this exact call stands in for a message, never against one", async () => {
    const approved = (user: string) => selfEditIntentRefusal(TASK, { user, assistant: "", fromOutside: false, approved: true }, () => {});
    await expect(approved("")).resolves.toBeNull();
    classifierAnswers("mismatch");
    await expect(approved(QUESTION)).resolves.toMatch(/^BLOCKED/);
  });

  it.each<Answer>(["mismatch", "unsure"])("a refusal (%s) quotes only the first 200 characters of a long message and task", async (answer) => {
    classifierAnswers(answer);
    const refusal = await refusalFor("u".repeat(200) + "USER-TAIL", "t".repeat(200) + "TASK-TAIL");
    expect(refusal).toContain("u".repeat(200) + "...");
    expect(refusal).toContain("t".repeat(200) + "...");
    expect(refusal).not.toContain("USER-TAIL");
    expect(refusal).not.toContain("TASK-TAIL");
  });
});
