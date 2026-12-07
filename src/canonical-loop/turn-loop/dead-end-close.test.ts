// A reply that says the owner's request is not done and asks nothing. The
// first case is GPT's close of the pc-lights build (2026-12-06), word for word
// but for its citation markers.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Op } from "../../ops/types.js";
import { PROVIDER_IDS } from "../../providers/provider-ids.js";
import { deadEndClose, deadEndCloseNudge, deadEndCloseRefusal } from "./dead-end-close.js";

const appendNudgeAsUserMessage = vi.fn((..._a: unknown[]) => true);
vi.mock("./nudges.js", () => ({ appendNudgeAsUserMessage: (...a: unknown[]) => appendNudgeAsUserMessage(...a) }));
const { redriveAnnouncedOnlyTurn } = await import("./empty-turn-termination.js");
const { clearMiddlewareStateForOp } = await import("../middlewares/state.js");

const GPT_PC_LIGHTS =
  "Your RGB Fusion test counts. I recorded it and won't ask you to repeat it. **I haven't built the dashboard's lighting controls.** " +
  "The missing piece is a way for the dashboard to send Color and Off to your exact RTX 5090. Gigabyte's public SDK documents " +
  "motherboard lighting, not control of this card. NVIDIA documents a GPU lighting API, but Windows blocked our probe before we " +
  "could verify it on your card.\n\nI should've separated those two questions sooner. The hardware responds; the dashboard still " +
  "has no verified way to command it. I updated the project ledger and left the lights and Windows security settings unchanged.";

describe("deadEndClose", () => {
  it("finds GPT's pc-lights close and quotes the sentence that says it is not done", () => {
    expect(deadEndClose(GPT_PC_LIGHTS)).toBe("**I haven't built the dashboard's lighting controls.**");
    expect(deadEndClose("The hardware responds; the dashboard still has no verified way to command it.")).toBe(
      "The hardware responds; the dashboard still has no verified way to command it.");
  });

  it("finds the other ways a request is left stuck", () => {
    expect(deadEndClose("Dashboard lighting remains blocked on a supported backend for this card.")).not.toBeNull();
    expect(deadEndClose("I looked through the SDK. I couldn't find a way to set the fan curve.")).toBe("I couldn't find a way to set the fan curve.");
    expect(deadEndClose("Setting the color from the app is not possible on this machine.")).not.toBeNull();
    expect(deadEndClose("I have not implemented the export, since the format is undocumented.")).not.toBeNull();
  });

  it("is not a dead end: a question to the user, a finished report, or an honest note of what is unverified", () => {
    expect(deadEndClose(`${GPT_PC_LIGHTS} Do you want me to try OpenRGB's protocol for this card?`)).toBeNull();
    expect(deadEndClose("Built and tested: Apply Color and Turn Off both work, with tests.")).toBeNull();
    expect(deadEndClose("Done. I didn't find any errors in the log.")).toBeNull();
    expect(deadEndClose("The fix is in and the tests pass. Not verified on the phone: it was unplugged.")).toBeNull();
    expect(deadEndClose("I haven't changed any files outside src/.")).toBeNull();
    expect(deadEndClose("")).toBeNull();
    // A reply carrying tool-call text is the tool-intent gate's to re-drive.
    expect(deadEndClose('Still blocked.\n<atem:function_calls><atem:invoke name="grep"><atem:parameter name="pattern">x</atem:parameter></atem:invoke></atem:function_calls>')).toBeNull();
  });

  it("the nudge and the refusal quote the sentence and ask for another route or the one question", () => {
    for (const text of [deadEndCloseNudge("Still blocked."), deadEndCloseRefusal("Still blocked.")]) {
      expect(text).toContain('("Still blocked.")');
      expect(text).toContain("an open-source project that already does this");
      expect(text).toContain("the one question or decision of the user's");
    }
  });
});

describe("a dead-end reply is re-driven once per request, on every provider", () => {
  beforeEach(() => appendNudgeAsUserMessage.mockClear());

  // The check reads the reply after the adapter has turned the provider's
  // stream into text, so no provider is exempt; a new provider id is covered
  // the day it is added.
  it.each(PROVIDER_IDS)("%s", (provider) => {
    const op = { id: `op-dead-end-${provider}`, lane: "interactive", provider, model: `${provider}-model` } as unknown as Op;
    const turn = (turnIdx: number) => redriveAnnouncedOnlyTurn({ op, turnIdx, assistantText: GPT_PC_LIGHTS, toolCalls: [] });
    expect(turn(0)).toBe(true);
    expect(appendNudgeAsUserMessage.mock.calls[0]?.[2]).toContain("I haven't built the dashboard's lighting controls.");
    expect(appendNudgeAsUserMessage.mock.calls[0]?.[3]).toMatchObject({ reason: "dead-end-close" });
    expect(turn(1)).toBe(false); // the second dead end is the agent's answer
    clearMiddlewareStateForOp(op.id);
  });

  it("fires after the op has run tools too: a long build can end in a dead end", () => {
    const op = { id: "op-dead-end-after-tools", lane: "interactive" } as unknown as Op;
    redriveAnnouncedOnlyTurn({ op, turnIdx: 0, assistantText: "", toolCalls: [{ id: "t", tool: "read", args: {} } as never] });
    expect(redriveAnnouncedOnlyTurn({ op, turnIdx: 1, assistantText: GPT_PC_LIGHTS, toolCalls: [] })).toBe(true);
    clearMiddlewareStateForOp(op.id);
  });
});
