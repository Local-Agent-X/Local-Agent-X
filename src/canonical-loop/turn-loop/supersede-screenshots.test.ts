import { describe, expect, it } from "vitest";
import type { CanonicalMessage } from "../contract-types.js";
import { SUPERSEDED_SCREENSHOT_NOTE, supersedeScreenshots } from "./supersede-screenshots.js";

let n = 0;
const img = { mime: "image/jpeg", b64: "QUJD" };
function call(name: string): { call: CanonicalMessage; id: string } {
  const id = `c${++n}`;
  return { id, call: { messageId: `m${n}a`, role: "assistant", content: { text: "", toolCalls: [{ id, name, arguments: "{}" }] } } as CanonicalMessage };
}
function result(id: string, text: string, withImage = true): CanonicalMessage {
  return { messageId: `m${id}r`, role: "tool_result", content: { toolCallId: id, text, ...(withImage ? { images: [img] } : {}) } } as CanonicalMessage;
}
function round(name: string, text: string, withImage = true): CanonicalMessage[] {
  const { id, call: c } = call(name);
  return [c, result(id, text, withImage)];
}
const imagesOf = (m: CanonicalMessage) => (m.content as { images?: unknown[] }).images;
const textOf = (m: CanonicalMessage) => (m.content as { text?: string }).text;

describe("supersedeScreenshots", () => {
  it("keeps only the newest desktop screenshot, across screen_capture and computer's look", () => {
    const view = [...round("screen_capture", "first"), ...round("computer", "Clicked."), ...round("computer", "Typed.")];
    const { messages, changed } = supersedeScreenshots(view);
    expect(changed).toBe(true);
    expect(imagesOf(messages[1])).toBeUndefined();
    expect(textOf(messages[1])).toBe(`first\n${SUPERSEDED_SCREENSHOT_NOTE}`);
    expect(imagesOf(messages[3])).toBeUndefined();
    expect(imagesOf(messages[5])).toHaveLength(1);
  });

  it("a browser screenshot never replaces a desktop one", () => {
    const view = [...round("screen_capture", "desktop"), ...round("browser", "page")];
    const { messages, changed } = supersedeScreenshots(view);
    expect(changed).toBe(false);
    expect(imagesOf(messages[1])).toHaveLength(1);
    expect(imagesOf(messages[3])).toHaveLength(1);
  });

  it("leaves a picture that is not a screenshot alone", () => {
    const view = [...round("generate_image", "a cat"), ...round("generate_image", "a dog")];
    const { messages, changed } = supersedeScreenshots(view);
    expect(changed).toBe(false);
    expect(messages).toBe(view);
  });

  it("a result without a picture does not count as the newest screenshot", () => {
    const view = [...round("screen_capture", "shot"), ...round("computer", "Clicked.", false)];
    const { messages, changed } = supersedeScreenshots(view);
    expect(changed).toBe(false);
    expect(imagesOf(messages[1])).toHaveLength(1);
  });

  it("does not change the stored rows", () => {
    const view = [...round("screen_capture", "a"), ...round("screen_capture", "b")];
    supersedeScreenshots(view);
    expect(imagesOf(view[1])).toHaveLength(1);
  });
});
