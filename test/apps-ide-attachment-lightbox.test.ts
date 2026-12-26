// @vitest-environment happy-dom
//
// The app-builder chat sanitizes its message markup, which strips the inline
// click handler from every picture. A photo there showed a pointer cursor and
// never opened. Pictures open from the viewer's one listener (image-viewer.js).
// Drives the REAL source files, clicks included.
import { afterEach, beforeEach, describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const read = (f: string) => readFileSync(join(here, "../public/js/" + f), "utf8");

const PHOTO = "data:image/png;base64,iVBORw0KGgo=";

type Attachment = { name: string; size?: number; isImage: boolean; url?: string; dataUrl?: string };
interface Ide {
  ideAddMessage: (role: string, text: string, isPlaceholder?: boolean, attachments?: Attachment[]) => void;
  ideUpdateAssistantMsg: (content: string) => void;
  previewImage: (index: string, ctxKey?: string) => void;
}

// The scripts in the order public/app.html loads them, in one shared scope as
// the page's classic scripts have.
function loadPage(): Ide {
  const files = ["shared-escape.js", "shared-md.js", "image-viewer.js", "chat-helpers.js", "chat-uploads.js", "apps-ide-messaging.js", "apps-ide-ws.js"];
  return new Function(
    "fetch", "ChatStreamStore",
    `let AUTH_TOKEN = "tok";\n${files.map(read).join("\n")}\nreturn { ideAddMessage, ideUpdateAssistantMsg, previewImage };`,
  )(() => new Promise(() => {}), { subscribe: () => {}, get: () => undefined }) as Ide;
}

const list = () => document.getElementById("ide-chat-messages")!;
const opened = () => Array.from(document.querySelectorAll("#img-preview-overlay img")).map((i) => i.getAttribute("src"));
const click = (el: Element | null) => el!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));

let page: Ide;
beforeEach(() => {
  document.body.innerHTML = '<div id="chat-area"></div><textarea id="msg-input"></textarea><div id="ide-chat-messages"></div>';
  page = loadPage();
});
afterEach(() => { document.body.innerHTML = ""; });

describe("a picture in the app-builder chat", () => {
  it("opens in the lightbox when a sent photo is clicked", () => {
    page.ideAddMessage("user", "like this", false, [{ name: "cat.png", isImage: true, dataUrl: PHOTO }]);
    const img = list().querySelector(".msg-attachments img");
    expect(opened()).toEqual([]);
    click(img);
    expect(opened()).toEqual([PHOTO]);
  });

  it("opens an uploaded photo with the token its thumbnail loaded with", () => {
    page.ideAddMessage("user", "", false, [{ name: "cat.png", isImage: true, url: "/uploads/cat.png" }]);
    const img = list().querySelector<HTMLImageElement>(".msg-attachments img")!;
    expect(img.getAttribute("src")).toBe("/uploads/cat.png?token=tok");
    click(img);
    expect(opened()).toEqual([img.src]);
  });

  it("opens a picture in a reply, added whole or streamed", () => {
    page.ideAddMessage("assistant", `![whole](${PHOTO})`);
    click(list().querySelector("img[alt=whole]"));
    expect(opened()).toEqual([PHOTO]);

    const streamed = PHOTO.replace("iVBOR", "iVBOS");
    page.ideUpdateAssistantMsg(`![streamed](${streamed})`);
    click(list().querySelector("img[alt=streamed]"));
    expect(opened()).toEqual([streamed]);
  });

  it("shows a picture on the web as a link, which the page may not load as a picture", () => {
    page.ideAddMessage("assistant", "![on the web](https://example.com/a.png)");
    expect(list().querySelectorAll("img")).toHaveLength(0);
    expect(list().querySelector("a.web-picture")!.getAttribute("href")).toBe("https://example.com/a.png");
  });

  it("leaves a picture inside a link, and everything that is not a picture, alone", () => {
    page.ideAddMessage("assistant", `[![linked](${PHOTO})](https://example.com/)`);
    const linked = list().querySelector("a img[alt=linked]");
    expect(linked).not.toBeNull();
    click(linked);
    page.ideAddMessage("user", "words", false, [{ name: "notes.txt", size: 2048, isImage: false }]);
    click(list().querySelector(".att-badge"));
    click(list());
    expect(opened()).toEqual([]);
  });

  it("still keeps attachment markup behind the sanitizer", () => {
    page.ideAddMessage("user", "", false, [
      { name: '"><img src=x onerror=alert(1)>', isImage: true, dataUrl: PHOTO },
      { name: "bad.png", isImage: true, url: "javascript:alert(1)" },
      { name: "<b>notes</b>.txt", size: 2048, isImage: false },
    ]);
    const imgs = Array.from(list().querySelectorAll("img"));
    expect(imgs.map((i) => i.getAttribute("src"))).toEqual([PHOTO, "#"]);
    for (const el of Array.from(list().querySelectorAll("*"))) {
      expect(el.getAttributeNames().filter((n) => n.startsWith("on"))).toEqual([]);
    }
    expect(list().querySelector(".att-badge")!.textContent).toContain("<b>notes</b>.txt (2.0KB)");
  });
});

describe("the preview chip of a picture waiting to be sent", () => {
  const uploads = (key: string, files: Attachment[]) => {
    const contexts = (window as unknown as { __uploadContexts: Record<string, { getState: () => Attachment[] }> }).__uploadContexts;
    contexts[key] = { ...contexts.main, getState: () => files };
  };

  it("opens the picture in the same lightbox", () => {
    uploads("ide", [{ name: "notes.txt", isImage: false }, { name: "cat.png", isImage: true, dataUrl: PHOTO }]);
    page.previewImage("1", "ide");
    expect(opened()).toEqual([PHOTO]);
    expect(document.getElementById("img-preview-overlay")!.style.display).toBe("flex");
    click(document.getElementById("img-preview-overlay"));
    expect(document.getElementById("img-preview-overlay")!.style.display).toBe("none");
  });

  it("opens nothing for a file with no picture to show", () => {
    uploads("main", [{ name: "notes.txt", isImage: false }]);
    page.previewImage("0");
    page.previewImage("7");
    expect(document.getElementById("img-preview-overlay")).toBeNull();
  });
});
