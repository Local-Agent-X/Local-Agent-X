/**
 * Reading what is on screen as controls, not pixels: a window's buttons,
 * fields, links and text with where they are, and the text selected in the
 * focused control (Windows' UI Automation, ui-automation-win.ts).
 *
 * The reads run in one worker thread kept for the server's life, so a large
 * window that takes a while to answer never stalls the server's own thread.
 * A read that takes longer than READ_TIMEOUT_MS is given up and the worker
 * replaced. Windows only: elsewhere every read answers null, and the caller
 * says so.
 */
import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";
import type { UiTab, UiWindowRead } from "./ui-automation-win.js";
import type { UiAutomationRequest, UiAutomationResponse } from "./ui-automation-worker.js";

export type { UiControl, UiTab, UiWindowRead } from "./ui-automation-win.js";

export const READ_TIMEOUT_MS = 5000;

const IS_TS_RUNTIME = import.meta.url.endsWith(".ts");

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout };
type Outgoing = UiAutomationRequest extends infer R ? (R extends { id: number } ? Omit<R, "id"> : never) : never;

let worker: Worker | null = null;
let nextId = 1;
const pending = new Map<number, Pending>();

function failAll(message: string): void {
  for (const [id, p] of pending) { clearTimeout(p.timer); p.reject(new Error(message)); pending.delete(id); }
}

function spawn(): Worker {
  const url = new URL(IS_TS_RUNTIME ? "./ui-automation-worker.ts" : "./ui-automation-worker.js", import.meta.url);
  const w = new Worker(fileURLToPath(url), { execArgv: IS_TS_RUNTIME ? ["--import", "tsx"] : undefined });
  w.unref(); // an idle reader never keeps the process alive
  w.on("message", (res: UiAutomationResponse) => {
    const p = pending.get(res.id);
    if (!p) return;
    pending.delete(res.id);
    clearTimeout(p.timer);
    if (res.ok) p.resolve(res.result); else p.reject(new Error(res.message));
  });
  w.on("error", (e) => { if (worker === w) worker = null; failAll(e.message); });
  w.on("exit", () => { if (worker === w) worker = null; failAll("the UI Automation reader stopped"); });
  return w;
}

function ask(req: Outgoing): Promise<unknown> {
  worker ??= spawn();
  const w = worker;
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`the window took longer than ${READ_TIMEOUT_MS / 1000} s to list its controls`));
      // A read stuck in a window that won't answer: start over with a fresh reader.
      if (worker === w) worker = null;
      void w.terminate();
    }, READ_TIMEOUT_MS);
    pending.set(id, { resolve, reject, timer });
    w.postMessage({ ...req, id });
  });
}

/** The visible controls of a window (`windowId` from listDesktopWindows; the
 *  front window when omitted), or null where they can't be read. */
export async function readControls(windowId?: string, max?: number, platform: NodeJS.Platform = process.platform): Promise<UiWindowRead | null> {
  if (platform !== "win32") return null;
  return (await ask({ op: "controls", windowId, max })) as UiWindowRead | null;
}

/** The text selected in the focused control: "" when none, null where it
 *  can't be read. */
export async function readSelection(maxChars: number, platform: NodeJS.Platform = process.platform): Promise<string | null> {
  if (platform !== "win32") return null;
  return (await ask({ op: "selection", maxChars })) as string | null;
}

/** A window's tabs in strip order, or null where they can't be read. */
export async function readTabs(windowId: string, platform: NodeJS.Platform = process.platform): Promise<UiTab[] | null> {
  if (platform !== "win32") return null;
  return (await ask({ op: "tabs", windowId })) as UiTab[] | null;
}

/** Bring a window's tab forward by its place in readTabs' list. */
export async function selectTab(windowId: string, index: number, platform: NodeJS.Platform = process.platform): Promise<boolean> {
  if (platform !== "win32") return false;
  return (await ask({ op: "selectTab", windowId, index })) === true;
}
