/**
 * The UI Automation worker thread: reads a window's controls or the selected
 * text off the server's own thread (ui-automation.ts spawns it, once, and
 * keeps it). One request at a time, answered by id.
 */
import { parentPort } from "node:worker_threads";

// Run from source (tsx, vitest) this file is .ts and Node cannot resolve a
// ".js" name for its sibling; built, both are .js.
const IS_TS_RUNTIME = import.meta.url.endsWith(".ts");
const { readSelectedText, readWindowControls, readWindowTabs, selectWindowTab } = (await import(
  IS_TS_RUNTIME ? "./ui-automation-win.ts" : "./ui-automation-win.js"
)) as typeof import("./ui-automation-win.js");

export type UiAutomationRequest =
  | { id: number; op: "controls"; windowId?: string; max?: number }
  | { id: number; op: "selection"; maxChars: number }
  | { id: number; op: "tabs"; windowId: string }
  | { id: number; op: "selectTab"; windowId: string; index: number }
  // The Mac's helper only (mac-accessibility-helper.ts): Windows lists and
  // focuses windows in the server itself (desktop-windows-win.ts).
  | { id: number; op: "windows" }
  | { id: number; op: "focus"; windowId: string }
  | { id: number; op: "processAtPoint"; x: number; y: number }
  | { id: number; op: "focusedProcess" };

export type UiAutomationResponse = { id: number; ok: true; result: unknown } | { id: number; ok: false; message: string };

parentPort?.on("message", (req: UiAutomationRequest) => {
  let res: UiAutomationResponse;
  try {
    const result =
      req.op === "controls" ? readWindowControls(req.windowId, req.max)
      : req.op === "selection" ? readSelectedText(req.maxChars)
      : req.op === "tabs" ? readWindowTabs(req.windowId)
      : req.op === "selectTab" ? selectWindowTab(req.windowId, req.index)
      : null;
    res = { id: req.id, ok: true, result };
  } catch (e) {
    res = { id: req.id, ok: false, message: (e as Error).message };
  }
  parentPort?.postMessage(res);
});
