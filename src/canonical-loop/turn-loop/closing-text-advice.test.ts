import { describe, expect, it } from "vitest";
import { closingTextAdvice } from "./closing-text-advice.js";
import { namedNextStep, namedNextStepNudge } from "./named-next-step.js";
import { deadEndCloseNudge, deadEndCloseRefusal } from "./dead-end-close.js";
import { ANNOUNCED_ONLY_NUDGE } from "./empty-turn-termination.js";

// Every note built on the agent's closing words. A new one belongs in this list.
const NOTES: Array<[string, string, "reply" | "wrap_up"]> = [
  ["named next step", namedNextStepNudge("I'll run the type-check again."), "reply"],
  ["announced only", ANNOUNCED_ONLY_NUDGE, "reply"],
  ["dead end", deadEndCloseNudge("Still blocked."), "reply"],
  ["dead end refused", deadEndCloseRefusal("Still blocked."), "wrap_up"],
];

describe("a note that reads only the agent's words", () => {
  it.each(NOTES)("%s gives advice that holds whatever the reason, never one move", (_name, note, surface) => {
    expect(note).toContain("This note reads only your words, not why you wrote them.");
    expect(note).toContain("- It is yours to do now and nothing stops you: do it now");
    expect(note).toContain("- It waits on the user (an offer, a choice, an approval, something only they can do): do not do it.");
    expect(note).toContain("- It is already done, or was never part of the request");
    expect(note).toContain(surface === "wrap_up" ? "in `ask`" : "as the last line of your reply");
    expect(note).not.toMatch(/Take it now|Make the tool call now|Before you stop/);
  });

  it("an offer to the user is told not to act on it: the qwen4 cleanup case, 2026-12-12", () => {
    const reply = "src/config.ts still holds `host`, so I kept it. If you'd rather have zero dead code, I can delete " +
      "src/config.ts — say the word and I'll run the type-check again.";
    const step = namedNextStep(reply);
    expect(step).not.toBeNull();
    expect(namedNextStepNudge(step!)).toContain("It waits on the user (an offer");
  });

  it("only wrap_up's version promises the next call closes", () => {
    expect(closingTextAdvice("wrap_up")).toContain("The next wrap_up call closes the turn.");
    expect(closingTextAdvice("reply")).not.toContain("wrap_up");
  });
});
