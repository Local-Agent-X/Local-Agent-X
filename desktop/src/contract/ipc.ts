// GENERATED from src/desktop-contract/ipc.ts by scripts/check-desktop-contract.mjs --sync. Do not edit.
// The native-capability messages on the server↔Electron-main IPC channel
// (process.send over the 'ipc' stdio fd). Requests carry an `id` the reply
// echoes; the one-way pushes carry none. The browser-view family is in
// browser-bridge.ts. Both sides type their senders and handlers from here,
// so a renamed message or a renamed field fails to compile on both.

// ── Server → main ─────────

/** Move a path to the OS Trash / Recycle Bin with Put Back / Restore. */
export interface TrashItemRequest { type: "lax:trash-item"; id: number; path: string }
/** Show a file in its folder (Explorer / Finder / the file manager), selected.
 *  The path is one the server resolved for a file it listed itself (a chat's
 *  picture, an artifact): the page names a file by its address, never a path. */
export interface RevealFileRequest { type: "lax:reveal-file"; id: number; path: string }
/** Load a built app in a hidden window and report runtime evidence. */
export interface ProbeAppRequest { type: "lax:probe-app"; id: number; url: string; timeoutMs?: number; wantScreenshot?: boolean }
/** Capture the screen in main, which holds the macOS Screen Recording grant. */
export interface CaptureScreenRequest {
  type: "lax:capture-screen"; id: number;
  monitor?: number; region?: { x: number; y: number; width: number; height: number };
  /** The monitor's rectangle on the server's desktop: when given, main
   *  captures the display at exactly this rectangle, or fails. */
  bounds?: { x: number; y: number; width: number; height: number };
  format?: "png" | "jpg"; quality?: number; scale?: number;
  /** Take the frame from the live screen stream (screen-watch), starting it
   *  if needed: a few hundredths of a second where a fresh capture takes ~0.3 s. */
  live?: boolean;
}
/** Restart the server child (picks up new src/dist); no reply. */
export interface RestartServerRequest { type: "lax:restart-server" }
/** Relaunch the whole app (picks up desktop/ changes too); no reply. */
export interface RelaunchAppRequest { type: "lax:relaunch-app" }
/** One Android device frame for the renderer's canvas; no reply. */
export interface AndroidFrameMessage { type: "lax:android-frame"; viewId: string; pngBase64: string }
/** Where the agent's workspace is (the server's workspaceRoot(), absolute),
 *  sent once at boot: main opens a workspace file the user clicks from there,
 *  not from a guess of its own; no reply. */
export interface WorkspaceRootMessage { type: "lax:workspace-root"; path: string }
/** The agent started (true) or stopped (false) driving the real mouse and
 *  keyboard: main shows or takes down the glow around every screen; no reply. */
export interface ComputerControlMessage { type: "lax:computer-control"; active: boolean }

/** A rectangle on the server's desktop, in desktop pixels. */
export interface DesktopRect { x: number; y: number; width: number; height: number }
/** What a screen watch waits for: an area changing from how it looked when
 *  the watch began, or the screen holding still for `stillMs`. */
export type ScreenWatchUntil = "changes" | "still";
/** Watch the display at `bounds` live and report when `until` happens. Main
 *  answers with an armed event once it holds its first frame, then a fired
 *  (or failed) event; it watches until fired or told to stop. */
export interface ScreenWatchStartMessage {
  type: "lax:screen-watch"; id: number;
  bounds: DesktopRect;
  /** The part of that display to watch; the whole display when absent. */
  area?: DesktopRect;
  until: ScreenWatchUntil;
  /** For "still": how long the screen must hold still. */
  stillMs?: number;
}
/** Stop a watch; no reply. */
export interface ScreenWatchStopMessage { type: "lax:screen-watch-stop"; id: number }

export type ServerToMainMessage =
  | TrashItemRequest | RevealFileRequest | ProbeAppRequest | CaptureScreenRequest
  | RestartServerRequest | RelaunchAppRequest | AndroidFrameMessage | WorkspaceRootMessage | ComputerControlMessage
  | ScreenWatchStartMessage | ScreenWatchStopMessage;

export const SERVER_TO_MAIN_TYPES = [
  "lax:trash-item", "lax:reveal-file", "lax:probe-app", "lax:capture-screen", "lax:restart-server", "lax:relaunch-app", "lax:android-frame",
  "lax:workspace-root", "lax:computer-control", "lax:screen-watch", "lax:screen-watch-stop",
] as const satisfies readonly ServerToMainMessage["type"][];

// ── Main → server ─────────

export interface TrashItemReply { type: "lax:trash-item-result"; id: number; ok: boolean }
/** `ok` false: no such file any more. */
export interface RevealFileReply { type: "lax:reveal-file-result"; id: number; ok: boolean }

/** One runtime finding from the probe window. `kind` maps onto the
 *  render-verify PreviewRuntimeError kinds: console | resource | error | blank. */
export interface ProbeAppError { kind: string; message: string; source?: string; line?: number }
export interface ProbeAppReply {
  type: "lax:probe-app-result"; id: number; ok: boolean;
  /** did-finish-load fired before the deadline. */
  booted: boolean;
  errors: ProbeAppError[];
  /** PNG; present only when requested and under main's size cap. */
  screenshotB64?: string;
  error?: string;
}

export interface CaptureScreenReply {
  type: "lax:capture-screen-result"; id: number; ok: boolean;
  imageB64?: string; format?: "png" | "jpg"; width?: number; height?: number; error?: string;
}

/** The desktop PANIC hotkey: abort every run and disarm computer control; no reply. */
export interface PanicAbortMessage { type: "lax:panic-abort" }

/** A chat's approval card is still unanswered and the whole machine has had
 *  no keyboard or mouse input for a while: copy the card to the inbox so the
 *  phone is alerted (src/inbox/live-approval.ts); no reply. */
export interface ApprovalAwayMessage { type: "lax:approval-away"; approvalId: string }

/** A watch's progress: armed (first frame held), fired (`until` happened,
 *  `atMs` after it was armed), or failed (`error`: no stream, no display). */
export interface ScreenWatchEventMessage {
  type: "lax:screen-watch-event"; id: number;
  state: "armed" | "fired" | "failed";
  atMs?: number; error?: string;
}

export type MainToServerMessage =
  | TrashItemReply | RevealFileReply | ProbeAppReply | CaptureScreenReply | PanicAbortMessage | ApprovalAwayMessage | ScreenWatchEventMessage;

export const MAIN_TO_SERVER_TYPES = [
  "lax:trash-item-result", "lax:reveal-file-result", "lax:probe-app-result", "lax:capture-screen-result", "lax:panic-abort", "lax:approval-away",
  "lax:screen-watch-event",
] as const satisfies readonly MainToServerMessage["type"][];

export function isServerToMainMessage(msg: unknown): msg is ServerToMainMessage {
  return hasType(msg) && (SERVER_TO_MAIN_TYPES as readonly string[]).includes(msg.type);
}

export function isMainToServerMessage(msg: unknown): msg is MainToServerMessage {
  return hasType(msg) && (MAIN_TO_SERVER_TYPES as readonly string[]).includes(msg.type);
}

function hasType(msg: unknown): msg is { type: string } {
  return !!msg && typeof msg === "object" && typeof (msg as { type?: unknown }).type === "string";
}
