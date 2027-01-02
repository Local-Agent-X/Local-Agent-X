// The real calls, on a real Windows desktop: the signatures are right and an
// answer names a process. A locked or headless session has no window to name.
import { describe, expect, it } from "vitest";
import { focusedProcess, processAtPoint } from "./window-process-win.js";

describe("whose window, asked of the system", () => {
  it.runIf(process.platform === "win32")("names a process and its program, or nothing", () => {
    for (const win of [processAtPoint(200, 200), focusedProcess()]) {
      if (win === null) continue;
      expect(win.pid).toBeGreaterThan(0);
      expect(win.program === "" || /^[A-Z]:\\.+\.exe$/i.test(win.program), win.program).toBe(true);
    }
  });

  it.runIf(process.platform !== "win32")("says nothing off Windows", () => {
    expect(processAtPoint(200, 200)).toBeNull();
    expect(focusedProcess()).toBeNull();
  });
});
