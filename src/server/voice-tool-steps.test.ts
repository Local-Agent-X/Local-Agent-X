import { describe, it, expect } from "vitest";
import { voiceToolStep } from "./voice-tool-steps.js";
import type { ServerEvent } from "../types.js";

describe("voiceToolStep", () => {
  it("names the call and its short arguments, leaving out long text and nested values", () => {
    const step = voiceToolStep({ type: "tool_start", toolName: "write", toolCallId: "c1", args: { path: "site/privacy.html", content: "x".repeat(5000), edits: [{ a: 1 }] } });
    expect(step).toEqual({ type: "tool_start", toolName: "write", toolCallId: "c1", args: { path: "site/privacy.html", content: "x".repeat(200) } });
  });

  it("masks a credential in the arguments, even one the cut would split", () => {
    const key = "sk-ant-api03-" + "Ab3dEf6hIj".repeat(9);
    const step = voiceToolStep({ type: "tool_start", toolName: "bash", args: { command: "x".repeat(180) + " " + key } });
    expect(JSON.stringify(step)).not.toContain("sk-ant-api03-Ab3");
  });

  it("never carries a call's result", () => {
    expect(voiceToolStep({ type: "tool_end", toolName: "read", toolCallId: "c1", result: "file text", allowed: true } as ServerEvent))
      .toEqual({ type: "tool_end", toolName: "read", toolCallId: "c1" });
  });

  it("is nothing for the sphere's decoration or any other event", () => {
    expect(voiceToolStep({ type: "tool_start", toolName: "voice_visual", args: {} })).toBeNull();
    expect(voiceToolStep({ type: "stream", delta: "hi" })).toBeNull();
  });
});
