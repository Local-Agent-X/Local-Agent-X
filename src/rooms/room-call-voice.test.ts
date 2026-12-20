// On a call in a room, an agent's reply is said aloud as it is posted
// (room-message.ts sayOnRoomCall): in its own voice, or after its name in the
// call's voice when it has none (a helper, or an agent left on the user's voice).
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

process.env.LAX_DATA_DIR = mkdtempSync(join(tmpdir(), "lax-room-call-voice-"));
const { sayOnRoomCall } = await import("./room-message.js");

const voices: Record<string, string> = { "a-invo": "bf_emma" };
const voiceOf = (agentId: string) => voices[agentId];

function recorder(live = true) {
  const lines: Array<{ chatId: string; text: string; voice?: string }> = [];
  const speak = (chatId: string, text: string, opts?: { voice?: string }) => { lines.push({ chatId, text, ...(opts?.voice ? { voice: opts.voice } : {}) }); return live; };
  return { lines, speak };
}

describe("a room's reply on a call", () => {
  it("is said in the agent's own voice, without its name", () => {
    const r = recorder();
    expect(sayOnRoomCall("chat-room", { agent: { id: "a-invo", name: "Invo" }, text: "Invoices are in." }, r.speak, voiceOf)).toBe(true);
    expect(r.lines).toEqual([{ chatId: "chat-room", text: "Invoices are in.", voice: "bf_emma" }]);
  });

  it("is said after its name in the call's voice when it has no voice of its own", () => {
    const r = recorder();
    sayOnRoomCall("chat-room", { agent: { id: "helper-1", name: "Label designer" }, text: "Tags drafted." }, r.speak, voiceOf);
    expect(r.lines).toEqual([{ chatId: "chat-room", text: "Label designer: Tags drafted." }]);
  });

  it("says nothing when no call is open in the room", () => {
    const r = recorder(false);
    expect(sayOnRoomCall("chat-room", { agent: { id: "a-invo", name: "Invo" }, text: "Done." }, r.speak, voiceOf)).toBe(false);
  });
});
