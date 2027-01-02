// The Mac's reader runs in a process of its own (ui-automation.ts forks
// mac-accessibility-helper.ts). Off a Mac the frameworks don't load, so the
// real helper, forked here on any OS, answers every read as unreadable:
// this proves the fork, the message round trip and the null answer, not the
// Accessibility calls themselves, which only a Mac can run.
import { describe, expect, it } from "vitest";
import { readControls, readMacFocusedProcess, readMacProcessAtPoint, readMacWindows, readSelection, readTabs } from "./ui-automation.js";

describe.runIf(process.platform !== "darwin")("the Mac's reader, off a Mac", () => {
  it("answers each read as unreadable, from its own process", async () => {
    expect(await readMacWindows("darwin")).toBeNull();
    expect(await readControls(undefined, 10, "darwin")).toBeNull();
    expect(await readSelection(100, "darwin")).toBeNull();
    expect(await readTabs("501:0:x", "darwin")).toBeNull();
    expect(await readMacProcessAtPoint(10, 10, "darwin")).toBeNull();
    expect(await readMacFocusedProcess("darwin")).toBeNull();
  }, 30_000);
});
