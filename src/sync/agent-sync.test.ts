/**
 * A personal agent travels with its record (agent-templates.json) and its
 * picture. Which chat belongs to it is homed on each computer
 * (agents/personal-chat-home.ts), so the binding file is never synced; nor
 * are its notes, which it reads as how to do its jobs (a control file).
 */
import { describe, expect, it } from "vitest";
import { BRAIN_DIRS, BRAIN_JSON_FILES } from "./constants.js";

describe("personal agents across computers", () => {
  it("syncs the agent's record and picture, never which chat is whose or its notes", () => {
    expect(BRAIN_JSON_FILES).toContain("agent-templates.json");
    expect(BRAIN_DIRS).toContain("agent-avatars");
    for (const local of ["session-agent-bindings.json", "agent-notes"]) {
      expect([...BRAIN_JSON_FILES, ...BRAIN_DIRS], local).not.toContain(local);
    }
  });
});
