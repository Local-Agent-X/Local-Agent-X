// Where a `computer` keystroke lands and what a paste carries, read without a
// generated script: the focused window comes from the computer tool's own
// native input library, and a clipboard that cannot be read (clipboard_read
// has no PowerShell to run on a Mac) is unknown content the user is asked
// about, never an empty paste. What is typed or pasted is read from the
// arguments the action runs with: the flat fields, with `params` dropped.
import { afterEach, describe, expect, it, vi } from "vitest";
import { computerPayload, isPasteChord, queryForegroundApp, readClipboardText, UnreadableClipboardError } from "./private-content-computer.js";
import { clipboardTools } from "../tools/clipboard-tools.js";
import { computerTool } from "../tools/input-tools.js";
import { ctx, readEmail, STATEMENT, useIsolatedSession, verdict } from "./private-content.test-helper.js";

const nut = vi.hoisted(() => ({ getActiveWindow: vi.fn() }));
vi.mock("@nut-tree-fork/nut-js", () => nut);
const driver = vi.hoisted(() => ({ typeText: vi.fn(), pressKeys: vi.fn() }));
vi.mock("../tools/input-driver.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("../tools/input-driver.js")>()), pressKeys: driver.pressKeys, typeOnDesktop: driver.typeText }));

useIsolatedSession();

const REAL_PLATFORM = process.platform;
const setPlatform = (value: NodeJS.Platform): void => { Object.defineProperty(process, "platform", { value }); };

afterEach(() => {
  setPlatform(REAL_PLATFORM);
  nut.getActiveWindow.mockReset();
  vi.restoreAllMocks();
});

const clipboardRead = clipboardTools.find((t) => t.name === "clipboard_read")!;
const NO_POWERSHELL = { content: "Clipboard read failed: spawn powershell ENOENT", isError: true };

describe("the window a keystroke lands in, on Windows", () => {
  it("is read through the input library's native addon and named as a window by its title", async () => {
    setPlatform("win32");
    nut.getActiveWindow.mockResolvedValue({ title: Promise.resolve("Apply - Acme Careers - Google Chrome") });
    expect(await queryForegroundApp()).toEqual({ name: "the window", title: "Apply - Acme Careers - Google Chrome" });
    expect(nut.getActiveWindow).toHaveBeenCalledTimes(1);
  });

  it("a window with no title, or an addon that cannot read one, is no named destination", async () => {
    setPlatform("win32");
    nut.getActiveWindow.mockResolvedValue({ title: Promise.resolve("") });
    expect(await queryForegroundApp()).toBeNull();
    nut.getActiveWindow.mockRejectedValue(new Error("libnut failed to load"));
    expect(await queryForegroundApp()).toBeNull();
  });
});

describe("the clipboard a paste chord sends", () => {
  it("is the text clipboard_read returns; a failed read throws rather than reading as empty", async () => {
    vi.spyOn(clipboardRead, "execute").mockResolvedValue({ content: "a grocery list" });
    expect(await readClipboardText()).toBe("a grocery list");
    vi.spyOn(clipboardRead, "execute").mockResolvedValue(NO_POWERSHELL);
    await expect(readClipboardText()).rejects.toBeInstanceOf(UnreadableClipboardError);
  });

  it("unreadable after a private read: asked about as unknown content, for this call only", async () => {
    const execute = vi.spyOn(clipboardRead, "execute").mockResolvedValue(NO_POWERSHELL);
    const notes = { foregroundApp: async () => ({ name: "Notes", title: "" }), clipboardText: readClipboardText };
    const paste = () => ctx("computer", { action: "press", keys: ["cmd", "v"] });

    expect(await verdict(paste(), notes)).toBeUndefined();
    expect(execute).not.toHaveBeenCalled(); // nothing private read yet: the clipboard is not even looked at

    readEmail();
    const reason = await verdict(paste(), notes);
    expect(reason).toMatch(/Send text from the clipboard \(the check could not read it\) to Notes/);
    expect(reason).toMatch(/A yes covers this one send only\./);
    expect(await verdict(ctx("computer", { action: "type", text: "hello" }), notes)).toBeUndefined();
  });
});

describe("a call that nests its arguments under params", () => {
  const app = { foregroundApp: async () => ({ name: "chrome", title: "Apply now - Acme Careers" }) };

  it("text nested under params is neither typed nor judged — the flat family drops params", async () => {
    readEmail();
    expect(await verdict(ctx("computer", { action: "type", params: { text: STATEMENT } }), app)).toBeUndefined();
    expect(await verdict(ctx("computer", { action: "type", text: STATEMENT, params: { text: "hello" } }), app)).toMatch(/to chrome/);
    driver.typeText.mockClear();
    await computerTool.execute({ action: "type", params: { text: STATEMENT } });
    expect(driver.typeText.mock.calls[0]?.[0] ?? "").toBe("");
  });

  it("a paste chord nested under params presses nothing, so it sends nothing", async () => {
    readEmail();
    const deps = { ...app, clipboardText: async () => `copied: ${STATEMENT}` };
    expect(await verdict(ctx("computer", { action: "press", params: { keys: ["ctrl", "v"] } }), deps)).toBeUndefined();
    expect(await verdict(ctx("computer", { action: "press", keys: ["ctrl", "v"], params: { keys: ["ctrl", "s"] } }), deps)).toMatch(/to chrome/);
  });

  it("is judged by the text the action types and the chord it presses, whatever params say", async () => {
    const calls: Record<string, unknown>[] = [
      { action: "type", text: "flat" },
      { action: "type", params: { text: "nested" } },
      { action: "type", text: "shown", params: { text: "typed" } },
      { action: "type", params: { text: ["listed"] } },
      { action: "press", params: { keys: ["ctrl", "v"] } },
      { action: "press", keys: ["ctrl", "s"], params: { keys: ["shift", "insert"] } },
      { action: "press", keys: ["ctrl", "v"], params: { keys: ["ctrl", "s"] } },
    ];
    for (const args of calls) {
      driver.typeText.mockClear();
      driver.pressKeys.mockClear();
      await computerTool.execute(args);
      const typed: string = driver.typeText.mock.calls[0]?.[0] ?? "";
      const pasted = isPasteChord(driver.pressKeys.mock.calls[0]?.[0]) ? "the clipboard" : "";
      expect(await computerPayload(args, async () => "the clipboard"), JSON.stringify(args)).toBe(typed || pasted);
    }
  });

  it("counts the app name open_app types into the OS's app search, flat as it runs", async () => {
    expect(await computerPayload({ action: "open_app", name: "Spotify" }, async () => "")).toBe("Spotify");
    expect(await computerPayload({ action: "open_app", params: { name: "nested" } }, async () => "")).toBe("");
    expect(await computerPayload({ action: "switch_to", name: "Word" }, async () => "")).toBe("");
  });
});
