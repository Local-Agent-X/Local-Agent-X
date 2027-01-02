/**
 * Reading what is on screen as controls, not pixels: a window's buttons,
 * fields, links and text with where they are, a browser window's tabs, and
 * the text selected in the focused control. Windows asks UI Automation
 * (ui-automation-win.ts); the Mac asks its Accessibility API
 * (mac-accessibility.ts), which also lists and focuses its windows.
 *
 * The reads run off the server's own thread, in one reader kept for the
 * server's life, so a large window that takes a while to answer never stalls
 * the server: a worker thread on Windows, and on the Mac a process of its
 * own, so a native call that goes wrong there ends that process and not the
 * server. A read that takes longer than READ_TIMEOUT_MS is given up and the
 * reader replaced. Elsewhere every read answers null, and the caller says so.
 */
import { Worker } from "node:worker_threads";
import { fork, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { UiTab, UiWindowRead } from "./ui-automation-win.js";
import type { UiAutomationRequest, UiAutomationResponse } from "./ui-automation-worker.js";
import type { MacWindow } from "./mac-accessibility.js";
import type { WindowProcess } from "./window-process-win.js";

export type { UiControl, UiTab, UiWindowRead } from "./ui-automation-win.js";
export type { MacWindow } from "./mac-accessibility.js";

export const READ_TIMEOUT_MS = 5000;

const IS_TS_RUNTIME = import.meta.url.endsWith(".ts");

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout };
type Outgoing = UiAutomationRequest extends infer R ? (R extends { id: number } ? Omit<R, "id"> : never) : never;

/** The reader, whichever kind this platform runs. */
interface Reader { send(req: UiAutomationRequest): void; stop(): void }

let reader: Reader | null = null;
let nextId = 1;
const pending = new Map<number, Pending>();

function failAll(message: string): void {
  for (const [id, p] of pending) { clearTimeout(p.timer); p.reject(new Error(message)); pending.delete(id); }
}

function onAnswer(res: UiAutomationResponse): void {
  const p = pending.get(res.id);
  if (!p) return;
  pending.delete(res.id);
  clearTimeout(p.timer);
  if (res.ok) p.resolve(res.result); else p.reject(new Error(res.message));
}

const sibling = (name: string): string => fileURLToPath(new URL(`./${name}${IS_TS_RUNTIME ? ".ts" : ".js"}`, import.meta.url));
const loader = IS_TS_RUNTIME ? ["--import", "tsx"] : [];

function spawnWorker(): Reader {
  const w = new Worker(sibling("ui-automation-worker"), { execArgv: IS_TS_RUNTIME ? loader : undefined });
  w.unref(); // an idle reader never keeps the process alive
  const self: Reader = { send: (req) => w.postMessage(req), stop: () => { void w.terminate(); } };
  w.on("message", onAnswer);
  w.on("error", (e) => { if (reader === self) reader = null; failAll(e.message); });
  w.on("exit", () => { if (reader === self) reader = null; failAll("the UI Automation reader stopped"); });
  return self;
}

function spawnHelper(): Reader {
  // The desktop app's pid tells the helper which window is the orb's own.
  const child: ChildProcess = fork(sibling("mac-accessibility-helper"), [], {
    execArgv: loader, stdio: ["ignore", "ignore", "ignore", "ipc"], env: { ...process.env, LAX_DESKTOP_PID: String(process.ppid) },
  });
  child.unref();
  (child.channel as { unref?: () => void } | undefined)?.unref?.();
  const self: Reader = { send: (req) => child.send(req), stop: () => { child.kill(); } };
  child.on("message", (res) => onAnswer(res as UiAutomationResponse));
  child.on("error", (e) => { if (reader === self) reader = null; failAll(e.message); });
  child.on("exit", () => { if (reader === self) reader = null; failAll("the Accessibility reader stopped"); });
  return self;
}

/** Ask the reader, started for `platform` when none runs (tests pass "darwin" to run the Mac's helper anywhere). */
function ask(req: Outgoing, platform: NodeJS.Platform): Promise<unknown> {
  reader ??= platform === "darwin" ? spawnHelper() : spawnWorker();
  const r = reader;
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`the window took longer than ${READ_TIMEOUT_MS / 1000} s to answer`));
      // A read stuck in a window that won't answer: start over with a fresh reader.
      if (reader === r) reader = null;
      r.stop();
    }, READ_TIMEOUT_MS);
    pending.set(id, { resolve, reject, timer });
    r.send({ ...req, id } as UiAutomationRequest);
  });
}

/** Whether this platform has a reader: Windows and the Mac. */
export function readsControls(platform: NodeJS.Platform = process.platform): boolean {
  return platform === "win32" || platform === "darwin";
}

/** The Mac's open windows, front app first; null where they can't be read. */
export async function readMacWindows(platform: NodeJS.Platform = process.platform): Promise<MacWindow[] | null> {
  if (platform !== "darwin") return null;
  return (await ask({ op: "windows" }, platform)) as MacWindow[] | null;
}

/** Bring a Mac window forward by its id; true once its app is in front. */
export async function raiseMacWindow(windowId: string, platform: NodeJS.Platform = process.platform): Promise<boolean> {
  if (platform !== "darwin") return false;
  return (await ask({ op: "focus", windowId }, platform)) === true;
}

/** The process whose window a click at this point would land on (own-windows.ts); null where the Mac can't say. */
export async function readMacProcessAtPoint(x: number, y: number, platform: NodeJS.Platform = process.platform): Promise<WindowProcess | null> {
  if (platform !== "darwin") return null;
  return (await ask({ op: "processAtPoint", x, y }, platform)) as WindowProcess | null;
}

/** The process that has the keyboard; null where the Mac can't say. */
export async function readMacFocusedProcess(platform: NodeJS.Platform = process.platform): Promise<WindowProcess | null> {
  if (platform !== "darwin") return null;
  return (await ask({ op: "focusedProcess" }, platform)) as WindowProcess | null;
}

/** The visible controls of a window (`windowId` from listDesktopWindows; the
 *  front window when omitted), or null where they can't be read. */
export async function readControls(windowId?: string, max?: number, platform: NodeJS.Platform = process.platform): Promise<UiWindowRead | null> {
  if (!readsControls(platform)) return null;
  return (await ask({ op: "controls", windowId, max }, platform)) as UiWindowRead | null;
}

/** The text selected in the focused control: "" when none, null where it
 *  can't be read. */
export async function readSelection(maxChars: number, platform: NodeJS.Platform = process.platform): Promise<string | null> {
  if (!readsControls(platform)) return null;
  return (await ask({ op: "selection", maxChars }, platform)) as string | null;
}

/** A window's tabs in strip order, or null where they can't be read. */
export async function readTabs(windowId: string, platform: NodeJS.Platform = process.platform): Promise<UiTab[] | null> {
  if (!readsControls(platform)) return null;
  return (await ask({ op: "tabs", windowId }, platform)) as UiTab[] | null;
}

/** Bring a window's tab forward by its place in readTabs' list. */
export async function selectTab(windowId: string, index: number, platform: NodeJS.Platform = process.platform): Promise<boolean> {
  if (!readsControls(platform)) return false;
  return (await ask({ op: "selectTab", windowId, index }, platform)) === true;
}
