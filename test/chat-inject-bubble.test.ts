// @vitest-environment happy-dom
//
// A message sent while the agent works is drawn inside the reply where the
// agent read it. A photo sent with it used to be dropped; the bubble now shows
// it beside the words. Drives the REAL source files.
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const src = (f: string) => readFileSync(join(here, "../public/js/" + f), "utf8");

type Bubble = (b: Record<string, unknown>) => HTMLElement;

function load(): Bubble {
  (globalThis as Record<string, unknown>).AUTH_TOKEN = "tok";
  return new Function(src("shared-escape.js") + "\n" + src("chat-helpers.js") + "\nreturn buildInjectBubble;")() as Bubble;
}

describe("the inline bubble of a mid-turn message", () => {
  it("shows the photo sent with it, then the words", () => {
    const el = load()({
      type: "inject", injectId: "inj-1", text: "what breed?", queueState: "queued",
      attachments: [{ name: "cat <1>.png", isImage: true, url: "/uploads/cat.png" }],
    });
    expect(el.className).toBe("inline-inject queued");
    expect(el.dataset.injectId).toBe("inj-1");
    const img = el.querySelector(".inline-inject-bubble img") as HTMLImageElement;
    expect(img.getAttribute("src")).toBe("/uploads/cat.png?token=tok");
    expect(img.getAttribute("alt")).toBe("cat <1>.png");
    expect(el.querySelector(".inline-inject-bubble")!.textContent).toBe("what breed?");
  });

  it("is only the words, escaped as text, when nothing was attached", () => {
    const el = load()({ type: "inject", injectId: "inj-2", text: "<b>bold?</b>", queueState: "consumed" });
    expect(el.className).toBe("inline-inject");
    const bubble = el.querySelector(".inline-inject-bubble")!;
    expect(bubble.querySelector("b")).toBeNull();
    expect(bubble.textContent).toBe("<b>bold?</b>");
  });
});
