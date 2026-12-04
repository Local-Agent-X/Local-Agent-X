// A slash command is stored as its expansion (the whole skill body the model
// follows). A reloaded chat must show what the user typed, never the skill.
import { describe, expect, it } from "vitest";
import type { Session } from "../types.js";
import { expandSlashCommand } from "../slash-commands.js";
import { projectSessionForUI } from "./session-ui-projection.js";

function sessionWith(content: string): Session {
  return {
    id: "s", title: "", createdAt: 0, updatedAt: 0,
    messages: [{ role: "user", content }, { role: "assistant", content: "On it." }],
  } as unknown as Session;
}

describe("projectSessionForUI — a slash command's user message", () => {
  it("shows the typed command and argument, not the skill body", () => {
    const expanded = expandSlashCommand("/senior-engineer lets build a habit tracking app")!;
    expect(expanded.agentMessage.length).toBeGreaterThan(1000);
    const session = sessionWith(expanded.agentMessage);
    const [user] = projectSessionForUI(session).messages;
    expect(user.content).toBe("/senior-engineer lets build a habit tracking app");
    // The stored message, which providers are sent, keeps the body.
    expect(session.messages[0].content).toBe(expanded.agentMessage);
  });

  it("shows a bare command as just the command", () => {
    const expanded = expandSlashCommand("/senior-engineer")!;
    const [user] = projectSessionForUI(sessionWith(expanded.agentMessage)).messages;
    expect(user.content).toBe("/senior-engineer");
  });

  it("leaves an ordinary message alone", () => {
    const [user] = projectSessionForUI(sessionWith("what about /tmp/x?")).messages;
    expect(user.content).toBe("what about /tmp/x?");
  });
});
