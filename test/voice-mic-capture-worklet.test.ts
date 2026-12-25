// The desktop's microphone worklet (public/js/voice/mic-capture-worklet.js)
// sends true 16 kHz mono Int16 PCM whatever rate the sound device runs at.
//
// The server takes every frame as 16 kHz (src/voice/audio-ws.ts). The worklet
// used to keep every Nth sample, N rounded: a 44.1 kHz device sent about 14.8 kHz
// audio and a 24 kHz headset sent 12 kHz, so speech recognition heard fast,
// high-pitched speech, and tones above 8 kHz folded into the speech band.
// This drives the real worklet source.
import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const SRC = readFileSync(join(here, "../public/js/voice/mic-capture-worklet.js"), "utf8");

const OUT_RATE = 16000;
const BLOCK = 128;
const FRAME = 480;
const RATES = [16000, 22050, 24000, 32000, 44100, 48000, 88200, 96000];
/** Output samples skipped before measuring a tone: the filter filling up. */
const SETTLE = 200;

interface Posted { message: { type: string; pcm: ArrayBuffer }; transfer: unknown[] }
interface Processor {
  port: { onmessage: (e: { data: unknown }) => void; postMessage: (m: unknown, t: unknown[]) => void };
  process(inputs: Float32Array[][]): boolean;
  bufferFill: number;
}

function load(rate: number): { mic: Processor; posted: Posted[] } {
  const posted: Posted[] = [];
  const registered = new Map<string, new () => Processor>();
  class AudioWorkletProcessor {
    port = {
      onmessage: (_e: { data: unknown }) => {},
      postMessage: (message: Posted["message"], transfer: unknown[]) => { posted.push({ message, transfer }); },
    };
  }
  new Function("AudioWorkletProcessor", "registerProcessor", "sampleRate", SRC)(
    AudioWorkletProcessor,
    (name: string, c: new () => Processor) => { registered.set(name, c); },
    rate,
  );
  return { mic: new (registered.get("mic-capture")!)(), posted };
}

function tone(freq: number, rate: number, samples: number, amp = 0.5): Float32Array {
  return Float32Array.from({ length: samples }, (_, i) => amp * Math.sin((2 * Math.PI * freq * i) / rate));
}

function feed(mic: Processor, signal: Float32Array, block = BLOCK): void {
  for (let at = 0; at < signal.length; at += block) mic.process([[signal.subarray(at, at + block)]]);
}

/** Every emitted sample, frames joined, as -1..1. */
function heard(posted: Posted[]): number[] {
  return posted.flatMap((p) => Array.from(new Int16Array(p.message.pcm), (s) => s / 0x8000));
}

function capture(freq: number, rate: number, seconds: number): { pcm: number[]; produced: number; fed: number } {
  const { mic, posted } = load(rate);
  mic.port.onmessage({ data: { cmd: "start" } });
  const fed = Math.ceil((rate * seconds) / BLOCK) * BLOCK;
  feed(mic, tone(freq, rate, fed));
  const pcm = heard(posted);
  return { pcm, produced: pcm.length + mic.bufferFill, fed };
}

/** Frequency of a pure tone from its first and last rising zero crossings. */
function frequencyOf(pcm: number[]): number {
  let first = -1;
  let last = -1;
  let cycles = -1;
  for (let i = SETTLE; i < pcm.length; i++) {
    if (pcm[i - 1] >= 0 || pcm[i] < 0) continue;
    last = i - 1 + pcm[i - 1] / (pcm[i - 1] - pcm[i]);
    if (first < 0) first = last;
    cycles++;
  }
  return (cycles * OUT_RATE) / (last - first);
}

/** Peak amplitude a sine of this signal's power has. */
function amplitudeOf(pcm: number[]): number {
  const body = pcm.slice(SETTLE);
  return Math.sqrt((2 * body.reduce((sum, s) => sum + s * s, 0)) / body.length);
}

const dB = (ratio: number): number => 20 * Math.log10(ratio);

describe.each(RATES)("microphone worklet on a %i Hz device", (rate) => {
  it("sends 16000 samples per second of input, within one sample", () => {
    const { produced, fed } = capture(440, rate, 5);
    expect(Math.abs(produced - (fed * OUT_RATE) / rate)).toBeLessThanOrEqual(1);
  });

  it.each([440, 1000])("keeps a %i Hz tone's pitch, level and shape", (freq) => {
    const { pcm } = capture(freq, rate, 3);
    expect(Math.abs(frequencyOf(pcm) / freq - 1)).toBeLessThan(0.01);
    expect(Math.abs(dB(amplitudeOf(pcm) / 0.5))).toBeLessThan(1);
    // A click, or a sample dropped or repeated where two blocks meet, is a
    // jump the tone itself cannot make, or a bend it cannot make.
    const w = (2 * Math.PI * freq) / OUT_RATE;
    let jump = 0;
    let bend = 0;
    for (let i = SETTLE; i < pcm.length; i++) {
      jump = Math.max(jump, Math.abs(pcm[i] - pcm[i - 1]));
      bend = Math.max(bend, Math.abs(pcm[i] - 2 * Math.cos(w) * pcm[i - 1] + pcm[i - 2]));
    }
    expect(jump).toBeLessThan(0.5 * w * 1.02);
    expect(bend).toBeLessThan(0.002);
  });
});

describe("microphone worklet", () => {
  it("does not drift over ten minutes at 44.1 kHz", () => {
    const { produced, fed } = capture(440, 44100, 600);
    expect(Math.abs(produced - (fed * OUT_RATE) / 44100)).toBeLessThanOrEqual(1);
  }, 60_000);

  it("gives the same audio however the input is cut into blocks", () => {
    const signal = tone(1000, 44100, 44100);
    const cut = (block: number): number[] => {
      const { mic, posted } = load(44100);
      mic.port.onmessage({ data: { cmd: "start" } });
      feed(mic, signal, block);
      return heard(posted);
    };
    expect(cut(BLOCK)).toEqual(cut(signal.length));
  });

  it.each([[10000, 44100], [10000, 48000], [15000, 48000], [9000, 96000], [30000, 96000]])(
    "takes a %i Hz tone at %i Hz in down by at least 40 dB instead of folding it into speech",
    (freq, rate) => {
      expect(dB(amplitudeOf(capture(freq, rate, 2).pcm) / 0.5)).toBeLessThan(-40);
    },
  );

  it("raises an 8 kHz device's audio to 16 kHz", () => {
    const { pcm, produced, fed } = capture(1000, 8000, 3);
    expect(Math.abs(produced - fed * 2)).toBeLessThanOrEqual(1);
    expect(Math.abs(frequencyOf(pcm) / 1000 - 1)).toBeLessThan(0.01);
    expect(Math.abs(dB(amplitudeOf(pcm) / 0.5))).toBeLessThan(1);
  });

  it("passes a 16 kHz device's samples through unchanged", () => {
    const { mic, posted } = load(16000);
    mic.port.onmessage({ data: { cmd: "start" } });
    const signal = tone(1000, 16000, FRAME);
    feed(mic, signal);
    const want = Int16Array.from(signal, (v) => (v < 0 ? v * 0x8000 : v * 0x7fff));
    expect(new Int16Array(posted[0].message.pcm)).toEqual(want);
  });

  it("clips a too-loud input instead of wrapping it", () => {
    const { mic, posted } = load(48000);
    mic.port.onmessage({ data: { cmd: "start" } });
    feed(mic, new Float32Array(4800).fill(1.5));
    expect(heard(posted).slice(SETTLE).every((s) => s === 0x7fff / 0x8000)).toBe(true);
  });

  it("posts 480-sample frames, each its own transferred buffer", () => {
    const { mic, posted } = load(44100);
    mic.port.onmessage({ data: { cmd: "start" } });
    feed(mic, tone(440, 44100, 44100));
    expect(posted.length).toBe(33);
    for (const { message, transfer } of posted) {
      expect(Object.keys(message).sort()).toEqual(["pcm", "type"]);
      expect(message.type).toBe("pcm");
      expect(message.pcm).toBeInstanceOf(ArrayBuffer);
      expect(message.pcm.byteLength).toBe(FRAME * 2);
      expect(transfer).toEqual([message.pcm]);
    }
    expect(new Set(posted.map((p) => p.message.pcm)).size).toBe(posted.length);
  });

  it("sends only between start and stop, and stays alive throughout", () => {
    const { mic, posted } = load(48000);
    const second = tone(440, 48000, 48000);
    feed(mic, second);
    expect(posted.length).toBe(0);
    mic.port.onmessage({ data: { cmd: "start" } });
    feed(mic, second);
    const sent = posted.length;
    expect(sent).toBe(33);
    mic.port.onmessage({ data: { cmd: "stop" } });
    feed(mic, second);
    expect(posted.length).toBe(sent);
    expect(mic.process([[second.subarray(0, BLOCK)]])).toBe(true);
    mic.port.onmessage({ data: { cmd: "start" } });
    expect(mic.process([])).toBe(true);
    expect(mic.process([[]])).toBe(true);
    feed(mic, second);
    expect(posted.length).toBeGreaterThan(sent);
  });
});

// The server lets a browser keep any `?v=` URL for a year without asking again
// (src/server/static-assets.ts), so an edited worklet reaches an install that
// has the old one only under a new version. These read the source text: they
// check what the pages ask for, not what a browser's cache does.
const RELEASED = {
  version: "vb3",
  sha256: "4f429f3a594c8936e3080b540ef4adbb8302fa44789aefb4bd631dcced4eedfc",
};
const CALLERS = ["chat-dictate-startpaths.js", "chat-voice-mic.js", "drive-orb/voice.js"];

describe("microphone worklet version", () => {
  it.each(CALLERS)("public/js/%s loads the released version", (caller) => {
    const source = readFileSync(join(here, "../public/js", caller), "utf8");
    const versions = [...source.matchAll(/mic-capture-worklet\.js(?:\?v=([\w-]+))?['"`]/g)].map((m) => m[1]);
    expect(versions, `every load of mic-capture-worklet.js in public/js/${caller} must ask for ?v=${RELEASED.version}`)
      .toEqual([RELEASED.version]);
  });

  it("changes whenever the worklet does", () => {
    const sha256 = createHash("sha256").update(SRC.replaceAll("\r\n", "\n")).digest("hex");
    expect(sha256, `mic-capture-worklet.js changed: give it a new ?v= (now ${RELEASED.version}) in ${CALLERS.join(", ")}, `
      + "then set RELEASED here to that version and the new hash. Without a new version, installs keep the old worklet from their cache.")
      .toBe(RELEASED.sha256);
  });
});
