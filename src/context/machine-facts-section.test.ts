/**
 * The "## This machine" section reaches the sessions that write code and no
 * others: an ordinary chat (a reminder, a question) would pay its tokens on
 * every message for nothing.
 */
import { afterEach, describe, expect, it } from "vitest";
import { createSystemPromptBuilder } from "./system-prompt-builder.js";
import { _resetMachineFactsCache, recordMachineRefusal } from "../machine-facts/index.js";
import { _resetSessionSnapshotsForTests } from "./session-prompt-snapshot.js";

const INPUTS = { basePrompt: "You are X.", providerHint: "" };

afterEach(() => {
  _resetMachineFactsCache();
  _resetSessionSnapshotsForTests();
});

describe("machine-facts prompt section", () => {
  it("is in a code session's prompt and not in an ordinary chat's", async () => {
    recordMachineRefusal({ what: "Windows Application Control blocked a file the command loads", command: "npm run check" });
    const code = await createSystemPromptBuilder({ ...INPUTS, mode: "code", sessionId: "s-code" }).buildWithTelemetry();
    const chat = await createSystemPromptBuilder({ ...INPUTS, mode: "chat", sessionId: "s-chat" }).buildWithTelemetry();
    expect(code.prompt).toContain("## This machine");
    expect(code.prompt).toContain("Blocked here before: Windows Application Control");
    expect(chat.prompt).not.toContain("## This machine");
  });
});
