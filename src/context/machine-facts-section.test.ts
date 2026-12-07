/**
 * The "## This machine" section reaches the sessions that write code and no
 * others: an ordinary chat (a reminder, a question) would pay its tokens on
 * every message for nothing.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSystemPromptBuilder } from "./system-prompt-builder.js";
import { _resetMachineFactsCache, recordMachineRefusal } from "../machine-facts/index.js";
import { _resetSessionSnapshotsForTests } from "./session-prompt-snapshot.js";
import { writeMachineFacts } from "../machine-facts/store.js";

const INPUTS = { basePrompt: "You are X.", providerHint: "" };

beforeEach(() => writeMachineFacts({ seen: [] }));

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

  // The section is frozen at a session's first message for the prompt cache;
  // what is learned later reaches the same session in a per-message section.
  it("brings a fact learned mid-session to that session without moving the frozen part", async () => {
    const first = await createSystemPromptBuilder({ ...INPUTS, mode: "code", sessionId: "s-long" }).buildWithTelemetry();
    expect(first.prompt).not.toContain("This machine");
    recordMachineRefusal({ what: "Windows Application Control blocked a file the command loads", command: "probe.exe" });
    const later = await createSystemPromptBuilder({ ...INPUTS, mode: "code", sessionId: "s-long" }).buildWithTelemetry();
    expect(later.prompt).toContain("## This machine (learned since this chat began)");
    expect(later.prompt).toContain("Blocked here before: Windows Application Control");
    expect(later.prompt).not.toMatch(/## This machine\n/);
    recordMachineRefusal({ what: "Windows Application Control blocked a file the command loads", command: "probe2.exe" });
    const fresh = await createSystemPromptBuilder({ ...INPUTS, mode: "code", sessionId: "s-new" }).buildWithTelemetry();
    expect(fresh.prompt).toContain("## This machine\n");
    expect(fresh.prompt).not.toContain("learned since this chat began");
  });
});
