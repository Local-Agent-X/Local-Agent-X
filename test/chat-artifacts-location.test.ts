// @vitest-environment happy-dom
//
// "Artifacts on the right also has no way to open file locations, we need
// that" (the owner, 2026-12-25). Every row whose file is on this computer
// carries a button that shows the file in its folder: a workspace file, the
// served copy of a picture, a file outside the workspace. A link has no file
// and gets none; nor does a row whose file has gone. Outside the desktop app,
// where nothing could show a folder, no row carries the button.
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

interface Panel { switchSidePanelTab: (tab: string) => void; revealArtifact: (filter: string, idx: number) => void; fileLocationReady: Promise<boolean> }
let page: Panel;

async function load(opts: { desktop: boolean; available: boolean }): Promise<void> {
  document.body.innerHTML = '<div id="artifacts-tab-body"><div id="artifacts-scope"></div><div id="artifacts-filters"></div><div id="artifacts-list"></div></div>';
  (window as unknown as { desktop?: unknown }).desktop = opts.desktop ? { isDesktop: true } : undefined;
  window.open = windowOpen as unknown as typeof window.open;
  const apiJson = vi.fn(async (url: string): Promise<unknown> => (url === "/api/artifacts/reveal" ? { available: opts.available } : { artifacts: ROWS }));
  page = new Function(
    "apiJson", "apiPost", "esc", "openFileLink",
    'var activeChat = { id: "chat-a" };\n' + read("file-location.js") + "\n" + read("chat-artifacts.js")
      + "\nreturn { switchSidePanelTab, revealArtifact, fileLocationReady };",
  )(apiJson, apiPost, esc, openFileLink) as Panel;
  await page.fileLocationReady;
  page.switchSidePanelTab("artifacts");
  await new Promise((r) => setTimeout(r, 0));
}

const rows = () => Array.from(document.querySelectorAll(".artifact-row"));
const withButton = () => rows().filter((r) => r.querySelector(".artifact-reveal")).map((r) => r.querySelector(".artifact-name")!.textContent);

beforeEach(() => { apiPost.mockClear(); openFileLink.mockClear(); windowOpen.mockClear(); });

describe("the Artifacts panel's Open file location", () => {
  it("is on every row whose file is on this computer, and on no link or missing file", async () => {
    await load({ desktop: true, available: true });
    expect(rows()).toHaveLength(ROWS.length);
    expect(withButton()).toEqual(["couple-covered.jpg", "30d48b47-couple-covered.jpg", "notes.txt", "clip.mp4"]);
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
