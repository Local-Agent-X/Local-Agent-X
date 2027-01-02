/**
 * The Mac's Accessibility reader, in a process of its own (ui-automation.ts
 * forks it, once, and keeps it). A native call that goes wrong ends this
 * process, not the server; the host answers that read as unreadable and
 * starts a fresh one next time. One request at a time, answered by id.
 */
import type { UiAutomationRequest, UiAutomationResponse } from "./ui-automation-worker.js";

// Run from source (tsx, vitest) this file is .ts and Node cannot resolve a
// ".js" name for its sibling; built, both are .js.
const IS_TS_RUNTIME = import.meta.url.endsWith(".ts");
const mac = (await import(IS_TS_RUNTIME ? "./mac-accessibility.ts" : "./mac-accessibility.js")) as typeof import("./mac-accessibility.js");
const owners = (await import(IS_TS_RUNTIME ? "./mac-window-process.ts" : "./mac-window-process.js")) as typeof import("./mac-window-process.js");

async function answer(req: UiAutomationRequest): Promise<unknown> {
  switch (req.op) {
    case "controls": return mac.readMacControls(req.windowId, req.max);
    case "selection": return mac.readMacSelection(req.maxChars);
    case "tabs": return mac.readMacTabs(req.windowId);
    case "selectTab": return mac.selectMacTab(req.windowId, req.index);
    case "windows": return mac.listMacWindows();
    case "focus": return mac.focusMacWindow(req.windowId);
    case "processAtPoint": return owners.macProcessAtPoint(req.x, req.y);
    case "focusedProcess": return owners.macFocusedProcess();
  }
}

process.on("message", (req: UiAutomationRequest) => {
  void answer(req).then(
    (result): UiAutomationResponse => ({ id: req.id, ok: true, result }),
    (e): UiAutomationResponse => ({ id: req.id, ok: false, message: (e as Error).message }),
  ).then((res) => process.send?.(res));
});
// The server went away: so does its reader.
process.on("disconnect", () => process.exit(0));
