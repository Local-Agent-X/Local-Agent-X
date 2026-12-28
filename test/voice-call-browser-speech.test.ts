// @vitest-environment happy-dom
//
// On the Browser voice tier the page says the reply itself, so only it knows
// when a question has been said. It tells the server when its speech starts and
// when all of it is over (src/voice/voice-session/spoken-question.ts).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

it("tells the call when its speech starts, and is over only after the last sentence", () => {
  const spoken: Array<{ text: string; onend?: () => void; onerror?: () => void }> = [];
  vi.stubGlobal("SpeechSynthesisUtterance", class { constructor(public text: string) {} });
  Object.defineProperty(window, "speechSynthesis", { configurable: true, value: { speak: (u: (typeof spoken)[number]) => { spoken.push(u); }, getVoices: () => [], addEventListener: () => {} } });
  const sent: Array<{ type: string; speaking: boolean }> = [];
  const socket = { readyState: 1, send: (data: string) => { sent.push(JSON.parse(data)); } };
  const source = readFileSync(join(import.meta.dirname, "../public/js/chat-voice-tts.js"), "utf8");
  const say = new Function("voiceWS", "WebSocket", `${source}\nreturn _sayOnCall;`)(socket, { OPEN: 1 }) as (text: string) => void;
  say("That needs your OK: Pay 900 to Eve.");
  say("Should I go ahead?");
  expect(spoken.map((u) => u.text)).toEqual(["That needs your OK: Pay 900 to Eve.", "Should I go ahead?"]);
  spoken[0].onend!();
  expect(sent.every((m) => m.type === "client_speech" && m.speaking)).toBe(true);
  spoken[1].onerror!();
  spoken[1].onend!();
  expect(sent.filter((m) => !m.speaking)).toHaveLength(1);
  // Its sentences go through that, not straight to the page's voice.
  expect(readFileSync(join(import.meta.dirname, "../public/js/chat-voice-ws-handler.js"), "utf8")).not.toContain("speechSynthesis.speak(");
});
