// @vitest-environment happy-dom
//
// On the Browser voice tier the page says the reply itself, so only it knows
// when a question has been said. It tells the server when its speech starts and
// when all of it is over (src/voice/voice-session/spoken-question.ts).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, expect, it, vi } from "vitest";

type Utterance = { text: string; onstart?: () => void; onend?: () => void; onerror?: () => void };
type Page = { _sayOnCall(text: string): void; stopSpeaking(): void; speakBubble(btn: HTMLElement, body: HTMLElement): void; _cancelSpeech(): void };

const source = (name: string) => readFileSync(join(import.meta.dirname, "../public/js", name), "utf8");
let queued: Utterance[];
let said: string[];
let sent: Array<{ type: string; speaking: boolean }>;
let page: Page;

/** As Chromium does it: a cancel reports the sentence being said, and none of
 *  those still queued. */
const synthesis = {
  speaking: false,
  speak: (u: Utterance) => { said.push(u.text); queued.push(u); },
  cancel: () => { const [now] = queued.splice(0); now?.onerror?.(); },
  getVoices: () => [], addEventListener: () => {},
};
const ends = () => queued.shift()!.onend!();
const speaking = () => sent.at(-1)?.speaking;

beforeEach(() => {
  queued = []; said = []; sent = [];
  vi.stubGlobal("SpeechSynthesisUtterance", class { constructor(public text: string) {} });
  Object.defineProperty(window, "speechSynthesis", { configurable: true, value: synthesis });
  const socket = { readyState: 1, send: (data: string) => { sent.push(JSON.parse(data)); } };
  page = new Function("voiceWS", "WebSocket", "voicePlaybackNode", "isSpeaking", "updateVoiceUI", `${source("chat-voice-tts.js")}\nreturn { _sayOnCall, stopSpeaking, speakBubble, _cancelSpeech };`)(socket, { OPEN: 1 }, null, false, () => {}) as Page;
});

it("tells the call when its speech starts, and is over only after the last sentence", () => {
  page._sayOnCall("That needs your OK: Pay 900 to Eve.");
  page._sayOnCall("Should I go ahead?");
  expect(said).toEqual(["That needs your OK: Pay 900 to Eve.", "Should I go ahead?"]);
  const [, last] = queued;
  ends();
  expect(sent.every((m) => m.type === "client_speech" && m.speaking)).toBe(true);
  last.onerror!();
  last.onend!();
  expect(sent.filter((m) => !m.speaking)).toHaveLength(1);
  // Its sentences go through that, not straight to the page's voice.
  expect(source("chat-voice-ws-handler.js")).not.toContain("speechSynthesis.speak(");
});

it.each<[string, () => void]>([
  ["a message sent, or Escape", () => page.stopSpeaking()],
  ["a bubble read aloud", () => { const body = document.createElement("p"); body.textContent = "An older reply."; page.speakBubble(document.createElement("button"), body); }],
])("speech cut off with sentences still queued is over, and so is the next question once said: %s", (_what, cut) => {
  for (const text of ["One.", "Two.", "Three."]) page._sayOnCall(text);
  cut();
  expect(speaking()).toBe(false);
  queued.length = 0;
  page._sayOnCall("Should I pay?");
  expect(speaking()).toBe(true);
  ends();
  expect(speaking()).toBe(false);
});

// The question may be on its way here: an "over" now would be taken for its end.
it("cutting off speech that is already cut off tells the call nothing more", () => {
  for (const text of ["One.", "Two."]) page._sayOnCall(text);
  page.stopSpeaking();
  const told = sent.length;
  page.stopSpeaking();
  expect(sent).toHaveLength(told);
});

it("a sentence the browser never reported is over once a later one is", () => {
  page._sayOnCall("Lost.");
  queued.length = 0;
  page._sayOnCall("Should I pay?");
  ends();
  expect(speaking()).toBe(false);
});

it("a page with no voice of its own says at once that it is over", () => {
  Reflect.deleteProperty(window, "speechSynthesis");
  page._sayOnCall("Should I?");
  expect(sent).toEqual([{ type: "client_speech", speaking: false }]);
});

it("a call starts with nothing of an earlier one's still to be said", () => {
  const opened: string[] = [];
  const cut = vi.fn();
  const open = new Function("_cancelSpeech", "WebSocket", "AUTH_TOKEN", `${source("chat-voice-mic.js")}\nreturn _openCallSocket;`)(cut, class { constructor(url: string) { opened.push(url); expect(cut).toHaveBeenCalledOnce(); } }, "t") as () => void;
  open();
  expect(opened).toHaveLength(1);
});

it("nothing else cuts the page's speech off", () => {
  for (const name of ["chat-voice-mic.js", "chat-voice-ws-handler.js", "chat-send.js", "chat-uploads.js", "chat-ws.js"]) expect(source(name)).not.toContain("speechSynthesis.cancel(");
  expect(source("chat-voice-tts.js").split("speechSynthesis.cancel(")).toHaveLength(2);
});
