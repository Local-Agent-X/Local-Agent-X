// @vitest-environment happy-dom
//
// "Artifacts on the right also has no way to open file locations, we need
// that" (the owner, 2026-12-25). Every row whose file is on this computer
// carries a button that shows the file in its folder: a workspace file, the
// served copy of a picture, a file outside the workspace. A link has no file
// and gets none; nor does a row whose file has gone. Outside the desktop app,
// where nothing could show a folder, no row carries the button.
//
// "lets also add a copy file location" (the owner, the same day): the same
// rows carry a second button that copies the file's full path. It needs no
// desktop app, so a browser tab on this computer has it too.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const read = (f: string) => readFileSync(join(process.cwd(), "public/js", f), "utf8");
const esc = (s: unknown) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");

const row = (type: string, name: string, ref: string, onDisk?: boolean) => ({ type, name, ref, sessionId: "chat-a", sessionTitle: "Chat A", ts: 1, ...(onDisk ? { onDisk } : {}) });
const ROWS = [
  row("image", "couple-covered.jpg", "photo-private/couple-covered.jpg", true),
  row("image", "30d48b47-couple-covered.jpg", "/images/30d48b47-couple-covered.jpg", true),
  row("file", "notes.txt", "C:\\Users\\me\\notes.txt", true),
  row("video", "clip.mp4", "/videos/clip.mp4", true),
  row("file", "gone.md", "workspace/gone.md"),
  row("link", "example.com/page", "https://example.com/page"),
];

const apiPost = vi.fn(async (_path: string, _body: unknown): Promise<unknown> => ({ ok: true }));
const openFileLink = vi.fn();
const windowOpen = vi.fn();
const writeText = vi.fn(async (_text: string): Promise<void> => undefined);
const toast = vi.fn();

interface Panel {
  switchSidePanelTab: (tab: string) => void;
  revealArtifact: (filter: string, idx: number) => void;
  copyArtifactPath: (filter: string, idx: number, button: HTMLElement) => Promise<boolean>;
  fileLocationReady: Promise<boolean>;
}
let page: Panel;

async function load(opts: { desktop: boolean; available: boolean; clipboard?: boolean }): Promise<void> {
  Object.defineProperty(navigator, "clipboard", { value: opts.clipboard === false ? undefined : { writeText }, configurable: true });
  document.body.innerHTML = '<div id="artifacts-tab-body"><div id="artifacts-scope"></div><div id="artifacts-filters"></div><div id="artifacts-list"></div></div>';
  (window as unknown as { desktop?: unknown }).desktop = opts.desktop ? { isDesktop: true } : undefined;
  window.open = windowOpen as unknown as typeof window.open;
  const apiJson = vi.fn(async (url: string): Promise<unknown> => (url === "/api/artifacts/reveal" ? { available: opts.available } : { artifacts: ROWS }));
  page = new Function(
    "apiJson", "apiPost", "esc", "openFileLink", "showControlErrorToast",
    'var activeChat = { id: "chat-a" };\n' + read("file-location.js") + "\n" + read("chat-artifacts.js")
      + "\nreturn { switchSidePanelTab, revealArtifact, copyArtifactPath, fileLocationReady };",
  )(apiJson, apiPost, esc, openFileLink, toast) as Panel;
  await page.fileLocationReady;
  page.switchSidePanelTab("artifacts");
  await new Promise((r) => setTimeout(r, 0));
}

const rows = () => Array.from(document.querySelectorAll(".artifact-row"));
const withButton = (cls = ".artifact-reveal") => rows().filter((r) => r.querySelector(cls)).map((r) => r.querySelector(".artifact-name")!.textContent);
const ON_DISK = ["couple-covered.jpg", "30d48b47-couple-covered.jpg", "notes.txt", "clip.mp4"];

beforeEach(() => {
  for (const fn of [apiPost, openFileLink, windowOpen, writeText, toast]) fn.mockClear();
  apiPost.mockImplementation(async () => ({ ok: true }));
});

describe("the Artifacts panel's Open file location", () => {
  it("is on every row whose file is on this computer, and on no link or missing file", async () => {
    await load({ desktop: true, available: true });
    expect(rows()).toHaveLength(ROWS.length);
    expect(withButton()).toEqual(ON_DISK);
  });

  it("shows the row's file, named by its row and chat, without opening the row", async () => {
    await load({ desktop: true, available: true });
    const buttons = Array.from(document.querySelectorAll<HTMLElement>(".artifact-reveal"));
    expect(buttons[0].getAttribute("aria-label")).toBe("Open file location of couple-covered.jpg");
    // happy-dom does not run an inline handler: run each button's own, as a click does.
    const stopped = buttons.slice(0, 3).map((button) => {
      const event = { stopPropagation: vi.fn() };
      new Function("event", "revealArtifact", button.getAttribute("onclick")!)(event, page.revealArtifact);
      return event.stopPropagation.mock.calls.length;
    });
    expect(stopped).toEqual([1, 1, 1]);
    expect(apiPost.mock.calls).toEqual([
      ["/api/artifacts/reveal", { ref: "photo-private/couple-covered.jpg", session: "chat-a" }],
      ["/api/artifacts/reveal", { ref: "/images/30d48b47-couple-covered.jpg", session: "chat-a" }],
      ["/api/artifacts/reveal", { ref: "C:\\Users\\me\\notes.txt", session: "chat-a" }],
    ]);
    expect(openFileLink).not.toHaveBeenCalled();
    expect(windowOpen).not.toHaveBeenCalled();
  });

  it("is on no row in a browser tab or on a phone", async () => {
    await load({ desktop: false, available: true });
    expect(rows()).toHaveLength(ROWS.length);
    expect(withButton()).toEqual([]);
  });

  it("is on no row when the server has no desktop app to show a file with", async () => {
    await load({ desktop: true, available: false });
    expect(withButton()).toEqual([]);
  });
});

describe("the Artifacts panel's Copy file location", () => {
  it("is on every row whose file is on this computer, and on no link or missing file", async () => {
    await load({ desktop: true, available: true });
    expect(withButton(".artifact-copy-path")).toEqual(ON_DISK);
  });

  it("needs no desktop app: a browser tab has it, without the button that opens a folder", async () => {
    await load({ desktop: false, available: false });
    expect(withButton(".artifact-copy-path")).toEqual(ON_DISK);
    expect(withButton()).toEqual([]);
  });

  it("is on no row where this window may not write to the clipboard", async () => {
    await load({ desktop: true, available: true, clipboard: false });
    expect(withButton(".artifact-copy-path")).toEqual([]);
    expect(withButton()).toEqual(ON_DISK);
  });

  it("copies the path the server answers for the row, without opening the row, and shows that it did", async () => {
    await load({ desktop: true, available: true });
    apiPost.mockImplementation(async () => ({ path: "C:\\Users\\me\\workspace\\photo-private\\couple-covered.jpg" }));
    const button = document.querySelector<HTMLElement>(".artifact-copy-path")!;
    expect(button.getAttribute("aria-label")).toBe("Copy file location of couple-covered.jpg");
    // happy-dom does not run an inline handler: run the button's own, as a click does.
    const event = { stopPropagation: vi.fn() };
    let copied: Promise<boolean> | undefined;
    const run = (filter: string, idx: number, el: HTMLElement) => { copied = page.copyArtifactPath(filter, idx, el); };
    new Function("event", "copyArtifactPath", button.getAttribute("onclick")!).call(button, event, run);
    expect(await copied).toBe(true);
    expect(event.stopPropagation).toHaveBeenCalledTimes(1);
    expect(apiPost.mock.calls).toEqual([["/api/artifacts/path", { ref: "photo-private/couple-covered.jpg", session: "chat-a" }]]);
    expect(writeText.mock.calls).toEqual([["C:\\Users\\me\\workspace\\photo-private\\couple-covered.jpg"]]);
    expect(button.classList.contains("copied")).toBe(true);
    expect(button.title).toBe("Copied");
    expect(openFileLink).not.toHaveBeenCalled();
    expect(windowOpen).not.toHaveBeenCalled();
  });

  it("says why when the file has gone, copies nothing, and does not show a tick", async () => {
    await load({ desktop: true, available: true });
    apiPost.mockImplementation(async () => ({ error: "That file is no longer on this computer." }));
    const button = document.querySelector<HTMLElement>(".artifact-copy-path")!;
    expect(await page.copyArtifactPath("all", 0, button)).toBe(false);
    expect(writeText).not.toHaveBeenCalled();
    expect(button.classList.contains("copied")).toBe(false);
    expect(toast).toHaveBeenCalledWith("Couldn't copy the location of couple-covered.jpg: That file is no longer on this computer.");
  });
});
