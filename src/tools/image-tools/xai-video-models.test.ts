// What each xAI video model takes, and the request body a call becomes: the
// limits xAI's docs state per model are refused here before anything is sent,
// resolution is never judged on this side, and a model the table does not
// know is sent as given.
import { describe, expect, it } from "vitest";
import {
  DEFAULT_XAI_VIDEO_MODEL, XAI_VIDEO_MODELS, xaiVideoBody, xaiVideoModelId, type XaiVideoRequest,
} from "./xai-video-models.js";

const BASE = "grok-imagine-video";
const V15 = "grok-imagine-video-1.5";
const LITE = "grok-imagine-video-1.5-lite";

const request = (over: Partial<XaiVideoRequest> = {}): XaiVideoRequest =>
  ({ model: BASE, prompt: "a fox running", seconds: 8, referenceImages: [], ...over });
const refs = (n: number): string[] => Array.from({ length: n }, (_, i) => `https://pics.example/${i}.png`);

function bodyOf(req: XaiVideoRequest): Record<string, unknown> {
  const built = xaiVideoBody(req);
  if ("error" in built) throw new Error(`expected a body, got: ${built.error}`);
  return built.body;
}
function errorOf(req: XaiVideoRequest): string {
  const built = xaiVideoBody(req);
  if (!("error" in built)) throw new Error("expected an error, got a body");
  return built.error;
}

describe("the model a call names", () => {
  it("is the one every call used before, when none is named", () => {
    expect(DEFAULT_XAI_VIDEO_MODEL).toBe(BASE);
    for (const absent of [undefined, null, "", "   ", 5]) expect(xaiVideoModelId(absent)).toBe(BASE);
  });

  it("takes the full ids, and '1.5' and '1.5-lite' as their short names", () => {
    expect(Object.keys(XAI_VIDEO_MODELS)).toEqual([BASE, V15, LITE]);
    for (const id of Object.keys(XAI_VIDEO_MODELS)) expect(xaiVideoModelId(id)).toBe(id);
    expect(xaiVideoModelId("1.5")).toBe(V15);
    expect(xaiVideoModelId(" 1.5-Lite ")).toBe(LITE);
  });

  it("sends an id it does not know as given, for xAI to judge", () => {
    expect(xaiVideoModelId("grok-imagine-video-2")).toBe("grok-imagine-video-2");
    expect(bodyOf(request({ model: "grok-imagine-video-2", referenceImages: refs(20), lastFrame: "https://pics.example/end.png" })))
      .toMatchObject({ model: "grok-imagine-video-2", last_frame: { url: "https://pics.example/end.png" } });
  });
});

describe("the request body", () => {
  it("of a call with none of the options is the model, prompt and duration, as before", () => {
    expect(bodyOf(request())).toEqual({ model: BASE, prompt: "a fox running", duration: 8 });
  });

  it("carries reference images as { url } entries", () => {
    expect(bodyOf(request({ referenceImages: refs(2) }))).toEqual({
      model: BASE, prompt: "a fox running", duration: 8,
      reference_images: [{ url: "https://pics.example/0.png" }, { url: "https://pics.example/1.png" }],
    });
  });

  it("carries resolution, aspect ratio, the first frame as `image` and the last as `last_frame`", () => {
    expect(bodyOf(request({
      model: V15, resolution: "1080p", aspectRatio: "9:16", seconds: 6,
      firstFrame: "data:image/png;base64,AAAA", lastFrame: "https://pics.example/end.png", referenceImages: refs(1),
    }))).toEqual({
      model: V15, prompt: "a fox running", duration: 6, resolution: "1080p", aspect_ratio: "9:16",
      image: { url: "data:image/png;base64,AAAA" },
      last_frame: { url: "https://pics.example/end.png" },
      reference_images: [{ url: "https://pics.example/0.png" }],
    });
  });

  it("never judges a resolution: every model sends what was asked, with or without images", () => {
    for (const model of Object.keys(XAI_VIDEO_MODELS)) {
      for (const resolution of ["480p", "720p", "1080p", "4k"]) {
        expect(bodyOf(request({ model, resolution })).resolution).toBe(resolution);
        expect(bodyOf(request({ model, resolution, firstFrame: "https://pics.example/a.png" })).resolution).toBe(resolution);
      }
    }
    expect(bodyOf(request({ model: V15, resolution: "1080p", referenceImages: refs(3) })).resolution).toBe("1080p");
  });
});

describe("per-model limits from xAI's docs", () => {
  it("reference images: 7 on grok-imagine-video, 14 on 1.5, none on 1.5-lite", () => {
    expect(bodyOf(request({ referenceImages: refs(7) })).reference_images).toHaveLength(7);
    expect(errorOf(request({ referenceImages: refs(8) })))
      .toBe("xAI's video docs: grok-imagine-video takes up to 7 reference images (got 8); grok-imagine-video-1.5 takes up to 14.");
    expect(bodyOf(request({ model: V15, referenceImages: refs(14) })).reference_images).toHaveLength(14);
    expect(errorOf(request({ model: V15, referenceImages: refs(15) })))
      .toBe("xAI's video docs: grok-imagine-video-1.5 takes up to 14 reference images (got 15).");
    expect(errorOf(request({ model: LITE, referenceImages: refs(1) })))
      .toBe("xAI's video docs: grok-imagine-video-1.5-lite takes no reference images (got 1); grok-imagine-video takes up to 7, grok-imagine-video-1.5 takes up to 14.");
  });

  it("a clip with reference images is at most 10s on grok-imagine-video and 15s on 1.5, and the result is told", () => {
    expect(xaiVideoBody(request({ seconds: 15, referenceImages: refs(1) }))).toMatchObject({
      seconds: 10, body: { duration: 10 }, durationNote: "asked for 15s; grok-imagine-video makes at most 10s with reference images",
    });
    expect(xaiVideoBody(request({ model: V15, seconds: 15, referenceImages: refs(1) }))).toMatchObject({ seconds: 15, body: { duration: 15 } });
  });

  it("a clip without them is 1-15s on every model, and a length inside that is left alone", () => {
    for (const model of Object.keys(XAI_VIDEO_MODELS)) {
      expect(xaiVideoBody(request({ model, seconds: 15 }))).toMatchObject({ seconds: 15, durationNote: undefined });
      expect(xaiVideoBody(request({ model, seconds: 1 }))).toMatchObject({ seconds: 1, durationNote: undefined });
      expect(xaiVideoBody(request({ model, seconds: 40 }))).toMatchObject({ seconds: 15, durationNote: "asked for 40s; xAI makes 1-15s" });
      expect(xaiVideoBody(request({ model, seconds: 6.9, firstFrame: "https://pics.example/a.png" }))).toMatchObject({ seconds: 6, body: { duration: 6 } });
    }
  });
});

describe("combinations a model does not take", () => {
  it("a last frame is only for 1.5", () => {
    const lastFrame = "https://pics.example/end.png";
    expect(bodyOf(request({ model: V15, lastFrame })).last_frame).toEqual({ url: lastFrame });
    for (const model of [BASE, LITE]) {
      expect(errorOf(request({ model, lastFrame }))).toBe(`xAI's video docs: ${model} cannot pin a last frame; grok-imagine-video-1.5 can.`);
    }
  });

  it("a first frame together with reference images is only for 1.5", () => {
    const firstFrame = "https://pics.example/start.png";
    expect(bodyOf(request({ model: V15, firstFrame, referenceImages: refs(2) }))).toMatchObject({ image: { url: firstFrame } });
    expect(errorOf(request({ firstFrame, referenceImages: refs(2) })))
      .toBe("xAI's video docs: grok-imagine-video cannot take a first frame together with reference images; grok-imagine-video-1.5 can, or pass only one of the two.");
  });

  it("a first frame alone is image-to-video on every model", () => {
    for (const model of Object.keys(XAI_VIDEO_MODELS)) {
      expect(bodyOf(request({ model, firstFrame: "https://pics.example/start.png" })))
        .toEqual({ model, prompt: "a fox running", duration: 8, image: { url: "https://pics.example/start.png" } });
    }
  });
});
