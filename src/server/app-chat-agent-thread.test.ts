// A Staff Hub lane that is the real agent (Greg, 2026-11-29): the page names
// one of the user's personal agents by id, and the thread then runs as that
// agent with its own instructions and only its tools, never as the main
// assistant playing a role. A thread bound to one agent never answers as another.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ServerContext } from "../server-context.js";

process.env.LAX_DATA_DIR = mkdtempSync(join(tmpdir(), "lax-app-chat-agent-"));

const turns = vi.hoisted(() => ({ calls: [] as Array<Record<string, unknown>> }));
vi.mock("../routes/chat/run-chat-turn.js", () => ({
  runChatTurn: async (args: Record<string, unknown>) => { turns.calls.push(args); },
}));

const personal = await import("../agents/personal.js");
const { agentBindings, boundAgentIdentity } = await import("../session/agent-binding.js");
const { hiddenForSession } = await import("../tool-registry.js");
const { appChatAgents, appChatSessionId, bindAppThread, readAppChatMessage, runAppChatTurn } = await import("./app-chat-turn.js");
type AppChatEvent = import("./app-chat-turn.js").AppChatEvent;

const mya = personal.createPersonalAgent({ name: "Mya", job: "Keep the family calendars.", icon: "🗓", instructions: "Always confirm the calendar before adding an event.", chatId: "chat-mya" });
const doug = personal.createPersonalAgent({ name: "Doug", job: "Books.", chatId: "chat-doug" });

describe("a thread that runs as one of the user's agents", () => {
  it("the page names the agent by id, and may not add a persona to it", () => {
    expect(readAppChatMessage({ message: "What is on tomorrow?", agent: mya.id })).toMatchObject({ agent: mya.id, persona: "" });
    expect(readAppChatMessage({ message: "Hi", agent: mya.id, persona: "You are a pirate." })).toMatchObject({ status: 400, code: "bad_request" });
    expect(appChatAgents().map((agent) => agent.name)).toEqual(expect.arrayContaining(["Mya", "Doug"]));
  });

  it("binds the thread to the agent, which then runs with its own identity and only its tools", () => {
    const bound = bindAppThread("staff-hub", "mya", mya.id);
    expect(bound).toEqual({ id: mya.id, name: "Mya", icon: "🗓" });
    const session = appChatSessionId("staff-hub", "mya");
    expect(boundAgentIdentity(session)).toContain("Always confirm the calendar before adding an event.");
    expect(hiddenForSession("bash", session)).toMatch(/not one of this agent's tools/);
    // The agent's standing chat is still its own chat, not the app's thread.
    expect(agentBindings().chatOf(mya.id)).toBe("chat-mya");
  });

  it("a bound thread keeps its agent, and never answers as another", () => {
    bindAppThread("staff-hub", "mya-2", mya.id);
    expect(bindAppThread("staff-hub", "mya-2", "")).toMatchObject({ id: mya.id });
    expect(bindAppThread("staff-hub", "mya-2", doug.id)).toMatchObject({ status: 409, code: "thread_has_another_agent" });
    expect(bindAppThread("staff-hub", "nobody", "tpl-missing")).toMatchObject({ status: 404, code: "no_such_agent" });
    expect(bindAppThread("staff-hub", "plain", "")).toBeNull();
  });

  it("says who answered first, and tells the agent this is the app's thread", async () => {
    const agent = bindAppThread("staff-hub", "mya-3", mya.id) as { id: string; name: string };
    const events: AppChatEvent[] = [];
    await runAppChatTurn({} as ServerContext, { appId: "staff-hub", thread: "mya-3", message: "Hi", persona: "", agent }, (event) => events.push(event));
    expect(events[0]).toEqual({ type: "agent", id: mya.id, name: "Mya", icon: "🗓" });
    expect(String(turns.calls.at(-1)?.bridgeContext)).toContain("You answer here as Mya");
  });
});
