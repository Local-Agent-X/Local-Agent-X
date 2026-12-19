// The desktop's windows on each OS: Windows from user32, the Mac from its
// Accessibility reader, nothing elsewhere; a reader that fails is "can't
// list", never a thrown tool call.
import { beforeEach, describe, expect, it, vi } from "vitest";

const os = vi.hoisted(() => ({ mac: null as Array<{ id: string; title: string; minimized: boolean }> | null, macFails: false, raised: [] as string[] }));
vi.mock("./desktop-windows-win.js", () => ({
  listDesktopWindows: () => [{ id: "1", title: "clock - Word", minimized: false, handle: {} }],
  focusDesktopWindow: async () => true,
}));
vi.mock("./ui-automation.js", () => ({
  readMacWindows: async () => { if (os.macFails) throw new Error("the Accessibility reader stopped"); return os.mac; },
  raiseMacWindow: async (id: string) => { if (os.macFails) throw new Error("stopped"); os.raised.push(id); return true; },
}));

const { bringWindowForward, openWindows } = await import("./desktop-windows.js");

beforeEach(() => { os.mac = null; os.macFails = false; os.raised = []; });

describe("open windows on each OS", () => {
  it("Windows lists from user32", async () => {
    expect((await openWindows("win32"))?.map((w) => w.title)).toEqual(["clock - Word"]);
  });

  it("the Mac lists from its Accessibility reader, and raises by id", async () => {
    os.mac = [{ id: "501:0:Notes", title: "Notes", minimized: true }];
    const windows = await openWindows("darwin");
    expect(windows).toEqual([{ id: "501:0:Notes", title: "Notes", minimized: true, handle: undefined }]);
    expect(await bringWindowForward(windows![0], "darwin")).toBe(true);
    expect(os.raised).toEqual(["501:0:Notes"]);
  });

  it("a Mac without the Accessibility grant, or a reader that stopped, can't list; nothing throws", async () => {
    expect(await openWindows("darwin")).toBeNull();
    os.macFails = true;
    expect(await openWindows("darwin")).toBeNull();
    expect(await bringWindowForward({ id: "x", title: "x", minimized: false, handle: undefined }, "darwin")).toBe(false);
  });

  it("other systems can't list", async () => {
    expect(await openWindows("linux")).toBeNull();
  });
});
