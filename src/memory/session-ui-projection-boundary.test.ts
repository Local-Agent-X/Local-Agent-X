// A stopped or errored turn is saved with an assistant row whose text is a
// note to the model. A reloaded chat shows the error as the live reply did,
// and never the note.
import { describe, expect, it } from "vitest";
import type { Session } from "../types.js";
import { INTERRUPTED_TURN_BOUNDARY, renderTurnErrorBoundary } from "../providers/sanitize.js";
import { projectSessionForUI } from "./session-ui-projection.js";

function sessionWith(boundary: Record<string, unknown>): Session {
  return {
    id: "s", title: "", createdAt: 0, updatedAt: 0,
    messages: [
      { role: "user", content: "walk through the app" },
      { role: "assistant", content: "Checking the streak across several days next." },
      boundary,
    ],
  } as unknown as Session;
}

const error = { code: "transport_error", message: "Anthropic 400: request body is not valid JSON" };

describe("projectSessionForUI — a turn's boundary row", () => {
  it("shows an errored turn's error, not the note written for the model", () => {
    const session = sessionWith({ role: "assistant", content: renderTurnErrorBoundary(error), _error: error });
    const reply = projectSessionForUI(session).messages[1];
    expect(reply.content).toBe("Checking the streak across several days next.\n\nError: Anthropic 400: request body is not valid JSON");
    expect(reply.content).not.toContain("explain the error to the user");
    // The stored row, which the next turn's model reads, keeps the note.
    expect(session.messages[2].content).toBe(renderTurnErrorBoundary(error));
    // How it ended rides on the reply, so its unfinished step is drawn stopped.
    expect((reply as { _turnEnd?: string })._turnEnd).toBe("error");
  });

  it("shows nothing for a turn the person stopped", () => {
    const session = sessionWith({ role: "assistant", content: INTERRUPTED_TURN_BOUNDARY, _interrupted: true });
    const reply = projectSessionForUI(session).messages[1];
    expect(reply.content).toBe("Checking the streak across several days next.");
    expect((reply as { _turnEnd?: string })._turnEnd).toBe("stopped");
  });

  const limit = { reason: "Stopped after 2 hours — time limit for one request reached. Say \"continue\" to keep going.", firedBy: "wall-clock", debug: "deadline_exceeded: maxWallTimeMs=7200000" };
  const stoppedByLimit = { role: "assistant", content: INTERRUPTED_TURN_BOUNDARY, _interrupted: true, _stopNote: limit };

  it("says why a limit stopped a turn, as the live reply did", () => {
    const reply = projectSessionForUI(sessionWith(stoppedByLimit)).messages[1] as { content: string; _turnEnd?: string; _stopNote?: unknown };
    // The notice is drawn under the reply (public/js/chat-render-artifacts.js), never as its words.
    expect(reply.content).toBe("Checking the streak across several days next.");
    expect(reply._turnEnd).toBe("stopped");
    expect(reply._stopNote).toEqual(limit);
  });

  it("a turn the person stopped carries no notice", () => {
    const session = sessionWith({ role: "assistant", content: INTERRUPTED_TURN_BOUNDARY, _interrupted: true });
    expect(projectSessionForUI(session).messages[1]).not.toHaveProperty("_stopNote");
  });

  it("a turn a limit stopped before it said anything is still a reply: the notice", () => {
    const session = { id: "s", title: "", createdAt: 0, updatedAt: 0, messages: [{ role: "user", content: "go" }, stoppedByLimit] } as unknown as Session;
    const shown = projectSessionForUI(session).messages;
    expect(shown).toHaveLength(2);
    expect(shown[1]).toMatchObject({ role: "assistant", content: "", _turnEnd: "stopped", _stopNote: limit });
  });

  it("how one turn ended is never drawn on the next one's reply", () => {
    const stoppedEmpty = { role: "assistant", content: INTERRUPTED_TURN_BOUNDARY, _interrupted: true };
    for (const boundary of [stoppedEmpty, stoppedByLimit]) {
      const session = { id: "s", title: "", createdAt: 0, updatedAt: 0, messages: [
        { role: "user", content: "go" }, boundary,
        { role: "user", content: "continue" }, { role: "assistant", content: "Done." },
      ] } as unknown as Session;
      const next = projectSessionForUI(session).messages.at(-1)!;
      expect(next.content).toBe("Done.");
      expect(next).not.toHaveProperty("_turnEnd");
      expect(next).not.toHaveProperty("_stopNote");
    }
  });

  it("a notice with no reason is not one", () => {
    const session = sessionWith({ role: "assistant", content: INTERRUPTED_TURN_BOUNDARY, _interrupted: true, _stopNote: { firedBy: "wall-clock" } });
    expect(projectSessionForUI(session).messages[1]).not.toHaveProperty("_stopNote");
  });

  it("leaves an ordinary assistant row alone", () => {
    const session = sessionWith({ role: "assistant", content: "Done." });
    const reply = projectSessionForUI(session).messages[1];
    expect(reply.content).toBe("Checking the streak across several days next.\n\nDone.");
    expect(reply).not.toHaveProperty("_turnEnd");
  });
});
