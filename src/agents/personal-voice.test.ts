// A personal agent's own voice (personal-voice.ts): set and cleared by the
// user in its settings, only to a voice a call here can speak, and found by
// the chat a call is in.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

process.env.LAX_DATA_DIR = mkdtempSync(join(tmpdir(), "lax-agent-voice-"));
vi.mock("../chat-ws/index.js", () => ({ broadcastAll: vi.fn() }));

const { AgentTemplateStore } = await import("../agent-store/index.js");
const { createPersonalAgent, updatePersonalAgent, PersonalAgentError } = await import("./personal.js");
const { parseAgentVoice, voiceOfAgent, voiceOfAgentChat } = await import("./personal-voice.js");

const store = AgentTemplateStore.getInstance();
let invoId = "";
beforeEach(() => { invoId = createPersonalAgent({ name: "Invo", job: "Enter invoices into Thrive.", chatId: "chat-invo" }, store).id; });
afterEach(() => { for (const template of store.list()) if (template.personal) store.delete(template.id); });

describe("an agent's voice", () => {
  it("accepts a Kokoro voice or one of the user's clones, and clears on empty", () => {
    expect(parseAgentVoice("bf_emma")).toBe("bf_emma");
    expect(parseAgentVoice(" vx:optimus ")).toBe("vx:optimus");
    expect(parseAgentVoice("")).toBe("");
    expect(parseAgentVoice(null)).toBe("");
    expect(parseAgentVoice("not-a-voice")).toEqual({ error: expect.any(String) });
    expect(parseAgentVoice("vx:../../etc")).toEqual({ error: expect.any(String) });
    expect(parseAgentVoice(42)).toEqual({ error: expect.any(String) });
  });

  it("is saved from its settings, shown on the agent, found by its chat, and cleared", () => {
    expect(updatePersonalAgent(invoId, { voice: "bf_emma" }, store).voice).toBe("bf_emma");
    expect(voiceOfAgent(invoId, store)).toBe("bf_emma");
    expect(voiceOfAgentChat("chat-invo", store)).toBe("bf_emma");
    const cleared = updatePersonalAgent(invoId, { voice: "" }, store);
    expect(cleared.voice).toBeUndefined();
    expect(voiceOfAgent(invoId, store)).toBeUndefined();
  });

  it("refuses a voice no call here can speak, and leaves the one it had", () => {
    updatePersonalAgent(invoId, { voice: "am_onyx" }, store);
    expect(() => updatePersonalAgent(invoId, { voice: "robot-9000" }, store)).toThrow(PersonalAgentError);
    expect(voiceOfAgent(invoId, store)).toBe("am_onyx");
  });

  it("is nobody's in a chat that is not an agent's, and the user's in an agent's chat with none", () => {
    expect(voiceOfAgentChat("chat-main", store)).toBeUndefined();
    expect(voiceOfAgentChat("chat-invo", store)).toBeUndefined();
  });
});
