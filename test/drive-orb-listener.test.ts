// @vitest-environment happy-dom
//
// The orb's one microphone (public/js/drive-orb.js with drive-orb/voice.js):
// a sentence that could not be transcribed leaves it open, anything that ends
// listening closes it for real, and there is never a second one.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

class FakeSocket {
  static OPEN = 1;
  static all: FakeSocket[] = [];
  readyState = 0;
  binaryType = "";
  sent: unknown[] = [];
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((m: { data: unknown }) => void) | null = null;
  constructor(public url: string) {
    FakeSocket.all.push(this);
    setTimeout(() => {
      if (url.includes("/ws/voice") && voiceUnreachable) { this.readyState = 3; this.onerror?.(); return; }
      this.readyState = 1;
      this.onopen?.();
    }, 0);
  }
  send(data: unknown) { this.sent.push(data); }
  // As in a browser, the close event comes later, and what was already on its
  // way is still delivered.
  close() { this.readyState = 2; setTimeout(() => this.drop(), 0); }
  drop() { if (this.readyState === 3) return; this.readyState = 3; this.onclose?.(); }
  message(msg: unknown) { this.onmessage?.({ data: JSON.stringify(msg) }); }
}

type Track = { stop: ReturnType<typeof vi.fn>; enabled: boolean; readyState: string; onended: (() => void) | null };

let voiceUnreachable = false;
let mics: Track[] = [];
let contexts: { close: ReturnType<typeof vi.fn> }[] = [];
let captures: { port: { onmessage: ((e: unknown) => void) | null; postMessage: ReturnType<typeof vi.fn> } }[] = [];

class FakeAudioContext {
  state = "running";
  audioWorklet = { addModule: async () => {} };
  close = vi.fn(async () => {});
  constructor() { contexts.push(this); }
  createMediaStreamSource() { return { connect() {} }; }
  createAnalyser() { return { fftSize: 0 }; }
}
class FakeWorkletNode {
  port = { onmessage: null, postMessage: vi.fn() };
  constructor() { captures.push(this); }
}

const settle = () => vi.advanceTimersByTimeAsync(20);
const voiceSockets = () => FakeSocket.all.filter((s) => s.url.includes("/ws/voice"));
const openVoiceSockets = () => voiceSockets().filter((s) => s.readyState === 1);
const injected = () => FakeSocket.all
  .filter((s) => s.url.includes("/ws/chat"))
  .flatMap((s) => s.sent.map((d) => JSON.parse(String(d))))
  .filter((m) => m.type === "inject")
  .map((m) => m.message);
const micButton = () => document.getElementById("mic") as HTMLButtonElement;
const micOff = () => micButton().classList.contains("off");
const label = () => document.getElementById("label")!.textContent;

/** Every voice socket the page ever opened says it: a forgotten one that still listens would repeat it. */
function everySocketHears(text: string) { for (const s of voiceSockets()) s.message({ type: "final", text }); }

function expectReleased(i: number) {
  expect(mics[i].stop).toHaveBeenCalled();
  expect(contexts[i].close).toHaveBeenCalled();
  expect(voiceSockets()[i].readyState).toBe(3);
}

async function openOrb() {
  vi.resetModules();
  // @ts-expect-error -- a browser script, loaded for what it does to the page
  await import("../public/js/drive-orb.js");
}

beforeEach(async () => {
  vi.useFakeTimers();
  FakeSocket.all = [];
  mics = []; contexts = []; captures = [];
  voiceUnreachable = false;
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal("AudioContext", FakeAudioContext);
  vi.stubGlobal("AudioWorkletNode", FakeWorkletNode);
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: {
      getUserMedia: vi.fn(async () => {
        const track: Track = { stop: vi.fn(() => { track.readyState = "ended"; }), enabled: true, readyState: "live", onended: null };
        mics.push(track);
        return { getTracks: () => [track], getAudioTracks: () => [track] };
      }),
    },
  });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  window.history.replaceState(null, "", "?session=s1&token=t");
  document.body.innerHTML = `<span id="label"></span><button id="mic" class="off"></button>
    <button id="stop"></button><button id="back"></button><div id="bubble" hidden></div>`;
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the drive orb's listener", () => {
  it("one sentence that failed to transcribe leaves the same listener open", async () => {
    await openOrb();
    await settle();
    expect(label()).toBe("Listening");
    const [socket] = voiceSockets();
    socket.message({ type: "vad_speech_start" });
    socket.message({ type: "partial", text: "OPEN THE" });
    socket.message({ type: "vad_speech_end" });
    socket.message({ type: "whisper_transcribing" });
    socket.message({ type: "whisper_error", message: "decoder failed" });

    expect(micOff()).toBe(false);
    expect(label()).toBe("Didn't catch that. Say it again?");
    expect(mics[0].stop).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2500);
    expect(label()).toBe("Listening");

    everySocketHears("open the browser");
    expect(injected()).toEqual(["open the browser"]);
    expect(voiceSockets()).toHaveLength(1);

    // The mic button still mutes: the orb holds the listener it had.
    micButton().click();
    await settle();
    expect(mics).toHaveLength(1);
    expect(mics[0].enabled).toBe(false);
  });

  it("an error in the live preview leaves it open and says nothing: the sentence itself still comes", async () => {
    await openOrb();
    await settle();
    voiceSockets()[0].message({ type: "stt_error", message: "decode" });
    expect(micOff()).toBe(false);
    expect(label()).toBe("Listening");
    expect(mics[0].stop).not.toHaveBeenCalled();
    everySocketHears("go on");
    expect(injected()).toEqual(["go on"]);
  });

  it.each([
    ["the server says voice is gone", () => voiceSockets()[0].message({ type: "voice_error", message: "it ended" })],
    ["the socket closes", () => voiceSockets()[0].drop()],
    ["the microphone is taken away", () => { mics[0].readyState = "ended"; mics[0].onended?.(); }],
  ])("%s: the mic is closed, and clicking it opens exactly one", async (_name, end) => {
    await openOrb();
    await settle();
    end();
    expect(micOff()).toBe(true);
    expect(label()).toContain("Can't hear you");
    // Already on its way when the listener ended: nothing hears it any more.
    everySocketHears("too late");
    await settle();
    expectReleased(0);
    expect(captures[0].port.postMessage).toHaveBeenLastCalledWith({ cmd: "stop" });
    expect(injected()).toEqual([]);

    micButton().click();
    await settle();
    expect(micOff()).toBe(false);
    expect(label()).toBe("Listening");
    expect(mics).toHaveLength(2);
    expect(openVoiceSockets()).toHaveLength(1);
    everySocketHears("press left");
    expect(injected()).toEqual(["press left"]);
  });

  it("a listener lost while muted comes back unmuted, as the orb shows it", async () => {
    await openOrb();
    await settle();
    micButton().click();
    expect(label()).toBe("Muted");
    voiceSockets()[0].drop();
    micButton().click();
    await settle();
    expect(label()).toBe("Listening");
    expect(mics[1].enabled).toBe(true);
  });

  it("clicks while the mic is still opening do not open another", async () => {
    await openOrb();
    micButton().click();
    micButton().click();
    await settle();
    expect(mics).toHaveLength(1);
    expect(voiceSockets()).toHaveLength(1);
    expect(label()).toBe("Listening");

    voiceSockets()[0].drop();
    micButton().click();
    micButton().click();
    await settle();
    expect(mics).toHaveLength(2);
    expect(openVoiceSockets()).toHaveLength(1);
    everySocketHears("press left");
    expect(injected()).toEqual(["press left"]);
  });

  it("a start that fails half way closes the mic it had opened", async () => {
    voiceUnreachable = true;
    await openOrb();
    await settle();
    expect(micOff()).toBe(true);
    expect(label()).toBe("Can't hear you: could not reach speech recognition");
    expect(mics[0].stop).toHaveBeenCalled();
    expect(contexts[0].close).toHaveBeenCalled();

    voiceUnreachable = false;
    micButton().click();
    await settle();
    expect(label()).toBe("Listening");
    expect(openVoiceSockets()).toHaveLength(1);
  });
});
