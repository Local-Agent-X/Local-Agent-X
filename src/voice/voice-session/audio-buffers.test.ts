import { expect, it } from "vitest";
import { createAudioBuffers } from "./audio-buffers.js";

const frame = (value: number) => new Int16Array(320).fill(value); // 20 ms
const levels = (pcm: Int16Array) => [...new Set(pcm)];

it("an utterance opens with the audio just before it", () => {
  const b = createAudioBuffers();
  b.pushPreroll(frame(1));
  b.begin();
  b.append(frame(2));
  expect(levels(b.drain())).toEqual([1, 2]);
});

it("an utterance starting right after another holds none of the audio the other delivered", () => {
  const b = createAudioBuffers();
  b.pushPreroll(frame(1));
  b.begin();
  b.append(frame(2));
  b.drain();
  b.pushPreroll(frame(3));
  b.begin();
  b.append(frame(4));
  expect(levels(b.drain())).toEqual([3, 4]);
});
