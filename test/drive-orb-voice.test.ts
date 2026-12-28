import { describe, expect, it } from "vitest";
import { isStopCommand, ORB_STOP_WORDS, voiceEvent } from "../public/js/drive-orb/voice.js";
import { plainWords, saidOutright, SPOKEN_STOP_WORDS } from "../src/drive-mode/spoken-answers.js";

// What the orb makes of each message the dictate-mode voice socket sends.
describe("drive orb voice events", () => {
  it("a finished sentence is a final, trimmed", () => {
    expect(voiceEvent({ type: "final", text: "  press left  " })).toEqual({ kind: "final", text: "press left" });
  });

  it("an empty sentence is nothing to send", () => {
    expect(voiceEvent({ type: "final", text: "   " })).toBeNull();
    expect(voiceEvent({ type: "final" })).toBeNull();
  });

  it("an emptied partial is the server dropping what it heard", () => {
    expect(voiceEvent({ type: "partial", text: "" })).toEqual({ kind: "dropped" });
  });

  it("words still coming are a partial", () => {
    expect(voiceEvent({ type: "partial", text: "open the" })).toEqual({ kind: "partial", text: "open the" });
  });

  it("speech starting and pausing are reported", () => {
    expect(voiceEvent({ type: "vad_speech_start" })).toEqual({ kind: "speaking" });
    expect(voiceEvent({ type: "vad_speech_end" })).toEqual({ kind: "paused" });
  });

  it.each(["voice_error", "stt_error", "whisper_error", "error"])("%s is an error with its message", (type) => {
    expect(voiceEvent({ type, message: "no model" })).toEqual({ kind: "error", message: "no model" });
  });

  it("anything else, including a reply the dictate socket should never send, is ignored", () => {
    expect(voiceEvent({ type: "assistant_delta", text: "hi" })).toBeNull();
    expect(voiceEvent({ type: "ready" })).toBeNull();
    expect(voiceEvent(null)).toBeNull();
  });
});

describe("a spoken stop", () => {
  it.each(["stop", "Stop.", "stop it!", "Cancel", " STOP NOW "])("%j stops the turn", (text) => {
    expect(isStopCommand(text)).toBe(true);
  });

  it.each(["stop at the second folder", "don't stop", "close it", ""])("%j is said to the agent instead", (text) => {
    expect(isStopCommand(text)).toBe(false);
  });
});

describe("a spoken stop in another language", () => {
  it.each(["¡Para!", "Basta.", "Arrête !", "Stopp!", "Pare.", "Fermati!", "Стоп.", "停。", "停 止", "ストップ！", "그만.", "توقف.", "रुको।"])("%j stops the turn", (text) => {
    expect(isStopCommand(text)).toBe(true);
  });

  it.each(["para el correo", "para Ana", "arrête la musique", "стоп, открой почту", "停车场", "やめてもいい", "그만두지 마", "لا تتوقف", "no", "нет", "ｓｔｏｐ", "Para…", "Para...", "para,", "Basta:", "стоп —", "取消?", "取消？", "停、", "やめて…", "¿Para?", "قف،"])("%j is said to the agent instead", (text) => {
    expect(isStopCommand(text)).toBe(false);
  });

  it("the page's list is the server's", () => {
    expect([...ORB_STOP_WORDS].sort()).toEqual([...SPOKEN_STOP_WORDS].sort());
  });

  it("and reads speech the way the server does", () => {
    for (const word of SPOKEN_STOP_WORDS) {
      for (const said of [word, word.toUpperCase(), `¡${word}!`, `${word}。`, ` ${word} . `, word.normalize("NFD"), `${word}\u200b`, `x ${word}`, `${word} 5`,
        ...[..."?？؟﹖︖⸮‽…,、،，:：-–—!.。।"].map((mark) => word + mark), `${word}...`, `${word}…»`, `«${word}.»`, `¿${word}`, [...word].join(" ")]) {
        expect(isStopCommand(said), said).toBe(SPOKEN_STOP_WORDS.includes(plainWords(said)) && saidOutright(said));
      }
    }
  });
});
