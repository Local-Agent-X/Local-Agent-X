// @vitest-environment happy-dom
//
// A picture in the chat, in the desktop app (2026-12-25, the owner's words:
// "Clicking a pic in chat just opens it in a new window ... make it closer to
// full screen. We should be able to right click photo in chat to copy or open
// file location").
//
// A generated picture's preview was a link that opened a small window of its
// own. Every chat picture now opens in the viewer inside the app, and a
// right-click offers Copy image, Open file location and (the owner, the same
// day: "lets also add a copy file location") Copy file location. Drives the
// REAL source files, in the order public/app.html loads them.
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const read = (f: string) => readFileSync(join(here, "../public/js/" + f), "utf8");

interface Page {
  attachMediaPreview: (card: Element, tool: string, result: string, media?: unknown, metadata?: Record<string, unknown>) => void;
  renderChatCards: (cards: Array<Record<string, unknown>>) => HTMLElement;
  openLightbox: (src: string) => void;
  fitImageSize: (w: number, h: number, roomW: number, roomH: number) => { width: number; height: number } | null;
  servedFileRef: (src: string, origin: string) => string | null;
  fileLocationReady: Promise<boolean>;
}

const ORIGIN = "http://127.0.0.1:7007";
const copyImageAt = vi.fn();
const apiPost = vi.fn(async (_path: string, _body: unknown): Promise<unknown> => ({ ok: true }));
const apiJson = vi.fn(async (_path: string): Promise<unknown> => ({ available: true }));
const toast = vi.fn();
const windowOpen = vi.fn();
const writeText = vi.fn(async (_text: string): Promise<void> => undefined);
let page: Page;

beforeAll(async () => {
  (window as unknown as { happyDOM: { setURL: (url: string) => void } }).happyDOM.setURL(ORIGIN + "/");
  (window as unknown as { desktop: unknown }).desktop = { isDesktop: true, copyImageAt };
  window.open = windowOpen as unknown as typeof window.open;
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  const files = ["file-location.js", "context-menu.js", "image-viewer.js", "chat-tool-cards.js", "chat-cards.js", "chat-image-menu.js"];
  const esc = (s: unknown) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
  page = new Function(
    "apiJson", "apiPost", "showControlErrorToast", "AUTH_TOKEN", "esc",
    `${files.map(read).join("\n")}\nreturn { attachMediaPreview, renderChatCards, openLightbox, fitImageSize, servedFileRef, fileLocationReady };`,
  )(apiJson, apiPost, toast, "tok", esc) as Page;
  await page.fileLocationReady;
});

beforeEach(() => {
  // A test that clicks a link leaves the window at the link's address.
  (window as unknown as { happyDOM: { setURL: (url: string) => void } }).happyDOM.setURL(ORIGIN + "/");
  document.body.innerHTML = '<div id="messages"><div class="msg assistant"><div class="msg-body"><div class="tool-card"></div></div></div></div>';
  for (const fn of [copyImageAt, apiPost, toast, windowOpen, writeText]) fn.mockClear();
});

const body = () => document.querySelector(".msg-body")!;
const viewer = () => document.getElementById("img-preview-overlay");
const isOpen = () => viewer()?.style.display === "flex";
// The picture in the viewer: its path here for one this app serves, else its address.
const viewed = () => {
  const src = viewer()?.querySelector("img")?.getAttribute("src");
  if (!src) return undefined;
  const url = new URL(src, ORIGIN);
  return url.origin === ORIGIN ? url.pathname + url.search : url.href;
};
const click = (el: Element | null) => el!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
const rightClick = (el: Element | null, at = { clientX: 300, clientY: 200 }) => {
  const e = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, ...at });
  el!.dispatchEvent(e);
  return e;
};
const menuLabels = () => Array.from(document.querySelectorAll(".link-menu-item")).map((i) => i.textContent);
const pick = (label: string) => click(Array.from(document.querySelectorAll(".link-menu-item")).find((i) => i.textContent === label) ?? null);

function generatedPicture(): HTMLImageElement {
  page.attachMediaPreview(document.querySelector(".tool-card")!, "generate_image", "Saved. View: /images/f176f896-couple.jpg");
  return body().querySelector<HTMLImageElement>(".tool-media-preview img")!;
}
function replyPicture(src: string, inLink = false): HTMLImageElement {
  const img = document.createElement("img");
  img.className = "inline-chat-img";
  img.setAttribute("src", src);
  const host = inLink ? body().appendChild(Object.assign(document.createElement("a"), { href: "https://example.com/" })) : body();
  return host.appendChild(img);
}

describe("clicking a picture in the chat", () => {
  it("opens a generated picture in the viewer inside the app, not in a window of its own", () => {
    const img = generatedPicture();
    expect(img.closest("a")).toBeNull();
    click(img);
    expect(isOpen()).toBe(true);
    expect(viewed()).toBe("/images/f176f896-couple.jpg?token=tok");
    expect(windowOpen).not.toHaveBeenCalled();
  });

  it("opens a picture in a reply and a photo the user sent, by the same listener", () => {
    click(replyPicture("https://example.com/chart.png"));
    expect(viewed()).toBe("https://example.com/chart.png");
    body().insertAdjacentHTML("beforeend", '<div class="msg-attachments"><img src="/uploads/photo.png?token=tok"></div>');
    click(body().querySelector(".msg-attachments img"));
    expect(viewed()).toBe("/uploads/photo.png?token=tok");
  });

  it("leaves a picture inside a link to the link", () => {
    click(replyPicture("https://example.com/a.png", true));
    expect(viewer()).toBeNull();
  });

  it("closes on its close button and on a click outside the picture, never on the picture itself", () => {
    click(generatedPicture());
    click(viewer()!.querySelector("img"));
    expect(isOpen()).toBe(true);
    click(viewer()!.querySelector(".image-viewer-close"));
    expect(isOpen()).toBe(false);
    page.openLightbox("/images/f176f896-couple.jpg");
    click(viewer());
    expect(isOpen()).toBe(false);
  });
});

// The pictures of products and places are cards (show_card): the server saves
// the picture and the card shows that copy, cropped. The owner asked about
// exactly these ("amazon products or places to eat", 2026-12-25).
describe("the picture of a card", () => {
  const cardPicture = (): HTMLImageElement => {
    const strip = page.renderChatCards([{ title: "Thai Basil", image: "/images/cards/0a1b2c3d4e5f.jpg", links: [{ label: "Directions", url: "https://example.com/thai" }] }]);
    body().appendChild(strip);
    return strip.querySelector<HTMLImageElement>(".chat-card-image img")!;
  };

  it("opens whole in the viewer", () => {
    click(cardPicture());
    expect(isOpen()).toBe(true);
    expect(viewed()).toBe("/images/cards/0a1b2c3d4e5f.jpg?token=tok");
    expect(windowOpen).not.toHaveBeenCalled();
  });

  it("has the chat pictures' menu, and its file is named by the address under images/cards", () => {
    rightClick(cardPicture());
    expect(menuLabels()).toEqual(["Copy image", "Open file location", "Copy file location"]);
    pick("Open file location");
    expect(apiPost).toHaveBeenLastCalledWith("/api/artifacts/reveal", { ref: "/images/cards/0a1b2c3d4e5f.jpg", session: "" });
  });

  it("leaves the card's links to open their pages", () => {
    cardPicture();
    const link = body().querySelector(".chat-card-link")!;
    expect(rightClick(link).defaultPrevented).toBe(false);
    click(link);
    expect(isOpen()).toBe(false);
  });
});

// What the agent looked at (view_image, a screenshot): the owner, 2026-12-30,
// "when the agent takes screen shots we see a small picture in chat that we can
// click on and make big", and of several, "every picture gets its own".
describe("the pictures the agent looked at", () => {
  const A = "shown-" + "a".repeat(32) + ".png";
  const B = "shown-" + "b".repeat(32) + ".jpg";
  const C = "shown-" + "c".repeat(32) + ".png";
  // One stretch of calls, as chat-tool-cards.js builds it, holding `cards` calls.
  const group = (cards = 1): HTMLElement => {
    const g = document.createElement("div");
    g.className = "activity-group";
    g.innerHTML = '<div class="activity-group-header"></div><div class="activity-latest"></div><div class="activity-group-body">' + '<div class="tool-card"></div>'.repeat(cards) + "</div>";
    return body().appendChild(g);
  };
  const look = (card: Element, pictures: unknown) => page.attachMediaPreview(card, "view_image", "Image loaded", undefined, { pictures });
  const thumbs = (root: Element = body()) => Array.from(root.querySelectorAll<HTMLImageElement>(".shown-pictures img"));
  const paths = (root?: Element) => thumbs(root).map((img) => img.getAttribute("src"));
  const counter = () => viewer()?.querySelector(".image-viewer-count")?.textContent;
  const arrows = () => Array.from(viewer()!.querySelectorAll<HTMLButtonElement>(".image-viewer-step"));
  const key = (k: string) => document.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));

  it("are small pictures on the group's own line, one for each, shown while the group is closed", () => {
    const g = group(2);
    const [first, second] = Array.from(g.querySelectorAll(".tool-card"));
    look(first, [A]);
    look(second, [B, C]);
    expect(paths()).toEqual([`/uploads/${A}?token=tok`, `/uploads/${B}?token=tok`, `/uploads/${C}?token=tok`]);
    const strip = g.querySelector(".shown-pictures")!;
    expect(strip.parentElement).toBe(g);
    expect(strip.previousElementSibling).toBe(g.querySelector(".activity-group-header"));
    expect(g.querySelector(".activity-group-body .shown-pictures")).toBeNull();
  });

  it("are drawn once however often the reply is drawn again, and once for a picture looked at twice", () => {
    const g = group(2);
    const [first, second] = Array.from(g.querySelectorAll(".tool-card"));
    for (let pass = 0; pass < 3; pass++) { look(first, [A]); look(second, [A, B]); }
    expect(paths()).toEqual([`/uploads/${A}?token=tok`, `/uploads/${B}?token=tok`]);
  });

  it("draw nothing for a name that is not a kept picture's, whatever a tool put in its metadata", () => {
    const g = group();
    look(g.querySelector(".tool-card")!, ["../config.json", "https://example.com/x.png", "shown-short.png", 7, null, { name: A }]);
    look(g.querySelector(".tool-card")!, "not a list");
    expect(thumbs()).toEqual([]);
    expect(g.querySelector(".shown-pictures")).toBeNull();
  });

  it("leave no broken frame for a copy that is gone", () => {
    const g = group();
    look(g.querySelector(".tool-card")!, [A, B]);
    thumbs()[0].dispatchEvent(new Event("error"));
    expect(paths()).toEqual([`/uploads/${B}?token=tok`]);
  });

  it("open large on a click, with every picture of the reply to step through", () => {
    look(group().querySelector(".tool-card")!, [A]);
    look(group().querySelector(".tool-card")!, [B, C]);
    click(thumbs()[1]);
    expect(isOpen()).toBe(true);
    expect(viewed()).toBe(`/uploads/${B}?token=tok`);
    expect(counter()).toBe("2 of 3");
    click(arrows()[1]);
    expect([viewed(), counter()]).toEqual([`/uploads/${C}?token=tok`, "3 of 3"]);
    expect(arrows()[1].disabled).toBe(true);
    click(arrows()[0]);
    click(arrows()[0]);
    expect([viewed(), counter()]).toEqual([`/uploads/${A}?token=tok`, "1 of 3"]);
    expect(arrows()[0].disabled).toBe(true);
  });

  it("step with the left and right arrow keys, stopping at each end", () => {
    look(group().querySelector(".tool-card")!, [A, B]);
    click(thumbs()[0]);
    key("ArrowLeft");
    expect(counter()).toBe("1 of 2");
    key("ArrowRight");
    key("ArrowRight");
    expect([viewed(), counter()]).toEqual([`/uploads/${B}?token=tok`, "2 of 2"]);
  });

  it("show no arrows for a single picture, nor for a picture of another kind", () => {
    look(group().querySelector(".tool-card")!, [A]);
    click(thumbs()[0]);
    expect(isOpen()).toBe(true);
    expect(viewer()!.querySelector(".image-viewer-steps")).toBeNull();
    click(generatedPicture());
    expect(viewer()!.querySelector(".image-viewer-steps")).toBeNull();
    key("ArrowRight");
    expect(viewed()).toBe("/images/f176f896-couple.jpg?token=tok");
  });

  it("have the chat pictures' menu, naming the kept copy", () => {
    look(group().querySelector(".tool-card")!, [A]);
    rightClick(thumbs()[0]);
    expect(menuLabels()).toEqual(["Copy image", "Open file location", "Copy file location"]);
    pick("Open file location");
    expect(apiPost).toHaveBeenLastCalledWith("/api/artifacts/reveal", { ref: `/uploads/${A}`, session: "" });
  });

  it("sit after the call's card when the call is in no group", () => {
    look(document.querySelector(".tool-card")!, [A]);
    expect(body().querySelector(":scope > .shown-pictures img")).not.toBeNull();
  });
});

describe("how large the viewer shows a picture", () => {
  it("fills the room it has, keeping the picture's shape", () => {
    expect(page.fitImageSize(1080, 1350, 1852, 870)).toEqual({ width: 696, height: 870 });
    expect(page.fitImageSize(4000, 1000, 1852, 870)).toEqual({ width: 1852, height: 463 });
  });

  it("enlarges a small picture, but no more than twice", () => {
    expect(page.fitImageSize(800, 600, 1852, 870)).toEqual({ width: 1160, height: 870 });
    expect(page.fitImageSize(200, 100, 1852, 870)).toEqual({ width: 400, height: 200 });
  });

  it("waits for a size it does not know yet", () => {
    expect(page.fitImageSize(0, 0, 1852, 870)).toBeNull();
    expect(page.fitImageSize(1080, 1350, 0, 0)).toBeNull();
  });

  it("sizes the picture to the window once it has loaded, and again when the window changes", () => {
    page.openLightbox("/images/f176f896-couple.jpg");
    const img = viewer()!.querySelector("img")!;
    const room = { width: 1900, height: 918 };
    Object.defineProperty(viewer(), "clientWidth", { configurable: true, get: () => room.width });
    Object.defineProperty(viewer(), "clientHeight", { configurable: true, get: () => room.height });
    Object.defineProperty(img, "naturalWidth", { value: 1080 });
    Object.defineProperty(img, "naturalHeight", { value: 1350 });
    img.dispatchEvent(new Event("load"));
    expect([img.style.width, img.style.height]).toEqual(["696px", "870px"]);
    room.height = 518;
    window.dispatchEvent(new Event("resize"));
    expect([img.style.width, img.style.height]).toEqual(["376px", "470px"]);
  });
});

describe("right-click on a picture in the chat", () => {
  it("offers Copy image, Open file location and Copy file location for a picture this app serves", () => {
    const e = rightClick(generatedPicture());
    expect(e.defaultPrevented).toBe(true);
    expect(menuLabels()).toEqual(["Copy image", "Open file location", "Copy file location"]);
  });

  it("copies the picture under the pointer, not its address", () => {
    rightClick(generatedPicture(), { clientX: 412, clientY: 233 });
    pick("Copy image");
    expect(copyImageAt).toHaveBeenCalledWith(412, 233);
    expect(document.querySelector(".link-menu")).toBeNull();
  });

  it("asks the server to show the file, naming it by the address it was served from and never a path or the token", () => {
    rightClick(generatedPicture());
    pick("Open file location");
    expect(apiPost).toHaveBeenCalledWith("/api/artifacts/reveal", { ref: "/images/f176f896-couple.jpg", session: "" });
  });

  it("offers a location for a workspace picture and a sent photo too", () => {
    rightClick(replyPicture("/files/photo-private/couple%20one.jpg?ft=cap"));
    pick("Open file location");
    expect(apiPost).toHaveBeenLastCalledWith("/api/artifacts/reveal", { ref: "/files/photo-private/couple%20one.jpg", session: "" });
    body().insertAdjacentHTML("beforeend", '<div class="msg-attachments"><img src="/uploads/photo.png?token=tok"></div>');
    rightClick(body().querySelector(".msg-attachments img"));
    pick("Open file location");
    expect(apiPost).toHaveBeenLastCalledWith("/api/artifacts/reveal", { ref: "/uploads/photo.png", session: "" });
  });

  it("offers only Copy image for a picture with no file here: another site's, or one not sent yet", () => {
    rightClick(replyPicture("https://example.com/chart.png"));
    expect(menuLabels()).toEqual(["Copy image"]);
    rightClick(replyPicture("data:image/png;base64,iVBORw0KGgo="));
    expect(menuLabels()).toEqual(["Copy image"]);
  });

  it("copies the file's full path, which the server answers for the address the picture was served from", async () => {
    apiPost.mockResolvedValueOnce({ path: "C:\\Users\\me\\workspace\\images\\f176f896-couple.jpg" });
    rightClick(generatedPicture());
    pick("Copy file location");
    await new Promise((r) => setTimeout(r, 0));
    expect(apiPost).toHaveBeenCalledWith("/api/artifacts/path", { ref: "/images/f176f896-couple.jpg", session: "" });
    expect(writeText.mock.calls).toEqual([["C:\\Users\\me\\workspace\\images\\f176f896-couple.jpg"]]);
    expect(toast).not.toHaveBeenCalled();
  });

  it("says why when the path could not be copied, and copies nothing in its place", async () => {
    apiPost.mockResolvedValueOnce({ error: "That file is no longer on this computer." });
    rightClick(generatedPicture());
    pick("Copy file location");
    await new Promise((r) => setTimeout(r, 0));
    expect(writeText).not.toHaveBeenCalled();
    expect(toast).toHaveBeenLastCalledWith("Couldn't copy the location of f176f896-couple.jpg: That file is no longer on this computer.");
    apiPost.mockResolvedValueOnce({ path: "C:\\x.jpg" });
    writeText.mockRejectedValueOnce(new Error("NotAllowedError"));
    rightClick(generatedPicture());
    pick("Copy file location");
    await new Promise((r) => setTimeout(r, 0));
    expect(toast).toHaveBeenLastCalledWith("Couldn't copy the location of f176f896-couple.jpg: this window was not allowed to copy");
  });

  it("offers no Copy file location where this window may not write to the clipboard", () => {
    Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
    try {
      rightClick(generatedPicture());
      expect(menuLabels()).toEqual(["Copy image", "Open file location"]);
    } finally {
      Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    }
  });

  it("says why when the file's location could not be opened", async () => {
    apiPost.mockResolvedValueOnce({ error: "That file is no longer on this computer." });
    rightClick(generatedPicture());
    pick("Open file location");
    await new Promise((r) => setTimeout(r, 0));
    expect(toast).toHaveBeenCalledWith("Couldn't open the location of f176f896-couple.jpg: That file is no longer on this computer.");
  });

  it("offers the same on the picture open in the viewer, and Escape closes the menu before the viewer", () => {
    click(generatedPicture());
    rightClick(viewer()!.querySelector("img"));
    expect(menuLabels()).toEqual(["Copy image", "Open file location", "Copy file location"]);
    const pageEscape = vi.fn();
    document.addEventListener("keydown", pageEscape);
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    document.removeEventListener("keydown", pageEscape);
    expect(document.querySelector(".link-menu")).toBeNull();
    expect(pageEscape).not.toHaveBeenCalled();
    expect(isOpen()).toBe(true);
  });

  it("leaves a picture inside a link, and everything that is not a picture, alone", () => {
    expect(rightClick(replyPicture("https://example.com/a.png", true)).defaultPrevented).toBe(false);
    expect(rightClick(body()).defaultPrevented).toBe(false);
    expect(document.querySelector(".link-menu")).toBeNull();
  });
});

describe("the address a picture's file is named by", () => {
  it("is the path this app served it from, without the token or signature", () => {
    expect(page.servedFileRef("/images/a.png?token=tok", ORIGIN)).toBe("/images/a.png");
    expect(page.servedFileRef(ORIGIN + "/uploads/b.png?sig=abc", ORIGIN)).toBe("/uploads/b.png");
    expect(page.servedFileRef("/videos/c.mp4", ORIGIN)).toBe("/videos/c.mp4");
    expect(page.servedFileRef("/files/a/b%20c.png?ft=cap", ORIGIN)).toBe("/files/a/b%20c.png");
  });

  it("is nothing for a picture this app does not serve", () => {
    for (const src of ["https://example.com/images/a.png", "http://127.0.0.1:9999/images/a.png", "data:image/png;base64,AAAA", "/apps/todo/logo.png", "/images/", "#", ""]) {
      expect(page.servedFileRef(src, ORIGIN)).toBeNull();
    }
  });
});
