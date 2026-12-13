// agent_spawn's model and effort arguments: what a plan names for one task.
import { describe, expect, it } from "vitest";
import { effortFromArg, modelPinFromArg } from "./spawn-model.js";
import { REASONING_EFFORTS } from "../providers/reasoning-effort.js";

describe("agent_spawn's effort argument", () => {
  it("takes every level the chat's picker offers", () => {
    for (const level of REASONING_EFFORTS) expect(effortFromArg(level)).toEqual({ effort: level });
  });

  it("is absent when not given, and names the levels when wrong", () => {
    expect(effortFromArg(undefined)).toBeUndefined();
    expect(effortFromArg("")).toBeUndefined();
    expect(effortFromArg("max")).toEqual({ error: `effort must be one of: ${REASONING_EFFORTS.join(", ")}.` });
  });

  it("is independent of the model argument", () => {
    expect(modelPinFromArg("anthropic/claude-fable-5-2")).toEqual({ pin: { provider: "anthropic", model: "claude-fable-5-2" } });
  });
});
