// @vitest-environment happy-dom
//
// Outside the desktop app (a browser tab, the phone) a picture in the chat
// still opens in the viewer, but the page draws no menu of its own: the
// browser's menu already copies and saves a picture, and no browser can show a
// file in the desktop's file manager, so that is never offered and never asked
// of the server.
import { beforeAll, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const read = (f: string) => readFileSync(join(here, "../public/js/" + f), "utf8");

const apiJson = vi.fn(async (): Promise<unknown> => ({ available: true }));
let page: { fileLocationReady: Promise<boolean>; canOpenFileLocation: () => boolean };

beforeAll(() => {
  document.body.innerHTML = '<div id="messages"><img class="inline-chat-img" src="/images/cat.png?token=tok"></div>';
  const files = ["file-location.js", "context-menu.js", "image-viewer.js", "chat-image-menu.js"];
  page = new Function("apiJson", "apiPost", `${files.map(read).join("\n")}\nreturn { fileLocationReady, canOpenFileLocation };`)(apiJson, vi.fn());
});

describe("a picture in the chat, in a browser", () => {
  it("opens in the viewer", () => {
    document.querySelector("img")!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(document.getElementById("img-preview-overlay")!.style.display).toBe("flex");
  });

  it("keeps the browser's own right-click menu", () => {
    const e = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    document.querySelector("#messages img")!.dispatchEvent(e);
    expect(e.defaultPrevented).toBe(false);
    expect(document.querySelector(".link-menu")).toBeNull();
  });

  it("is never offered a file location, and never asks the server for one", async () => {
    expect(await page.fileLocationReady).toBe(false);
    expect(page.canOpenFileLocation()).toBe(false);
    expect(apiJson).not.toHaveBeenCalled();
  });
});
