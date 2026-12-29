/**
 * BrowserBackend — the tool-facing browser contract.
 *
 * The `browser` tool (src/tools/browser-tools/*) drives a browser purely
 * through this surface: navigation, interaction, page reads, dialogs,
 * downloads, and lifecycle. The tool-layer security (sensitive-page guards,
 * download approval, egress taint, wedge/mutex) sits ABOVE this interface and
 * is therefore backend-agnostic — it survives a backend swap.
 *
 * Two concrete backends implement it:
 *   - ElectronInAppBackend (src/browser/in-app-backend.ts) — an embedded
 *     WebContentsView the user co-drives, one per (session, profile). THE
 *     DEFAULT.
 *   - BrowserManager (src/browser/manager.ts) — external Chrome over CDP /
 *     Playwright. The fallback when there is no desktop window to mount a view
 *     in, or when the mode explicitly selects external Chrome. See
 *     resolveBrowserRoute() in instance.ts for the matrix.
 *
 * Deliberately EXCLUDES the Playwright-leaking members BrowserManager also
 * carries (`getPage`, `setPeerPages`, `listOwnedPages`, `setIdleHandler`,
 * `exportRegistry`/`importRegistry`): those hand out `Page` objects or manage
 * CDP-specific session plumbing that an in-app view has no equivalent for.
 *
 * Also excludes the secret tools' page access: a secret must never take these
 * value-echoing, LLM-facing paths. That contract is SecretBrowserOps
 * (secret-ops.ts), which both backends implement.
 */

import type { DurableRef } from "./observation-types.js";
import type { PressHow } from "./payment-page-script.js";
import type { ControlFacts } from "./control-facts.js";
import type { BrowserObservation } from "./observation.js";
import type { DownloadApprovalBinding, ReleasedDownload } from "./downloads.js";
import type { BrowserEngine } from "./launcher.js";
import type { ScreenshotResult } from "./page-ops.js";
import type { RelayedInput } from "./relayed-input.js";
import type { KeyPress, PressLook } from "./key-press.js";
import type { SelectorAnswer } from "./selector-control.js";

/** Keeps ref-resolution failures distinct from successful action text. */
export interface InteractionResult { ok: boolean; text: string; }

/** Options accepted by BrowserBackend.scroll. */
export interface ScrollOptions {
  direction?: "up" | "down" | "top" | "bottom";
  refId?: number;
  amount?: number;
}

/** A control sought by the words a click by text would find it by, or the one a key
 *  would press: what has the focus, or the button of its form. */
export type ControlSought = { text: string; refs?: readonly DurableRef[] } | { focus: PressHow };

export interface BrowserBackend {
  // ── Identity / state ──
  getCurrentUrl(): string;
  isActive(): boolean;

  // ── Navigation / observation ──
  navigate(url: string, engine?: BrowserEngine): Promise<string>;
  newTab(url: string): Promise<string>;
  snapshot(): Promise<string>;
  observe(): Promise<BrowserObservation>;
  fingerprint(): Promise<string>;

  // ── Interaction ──
  click(selector: string): Promise<string>;
  /** The control `click(selector)` would press, read without pressing it, with
   *  the engine that click resolves the selector by (selector-control.ts). */
  controlAt(selector: string): Promise<SelectorAnswer>;
  /** The control `clickByText(text)` would press, read by the same search; null
   *  when it finds none or the page cannot say. */
  controlAt(what: ControlSought): Promise<ControlFacts | null>;
  clickByRef(ref: number): Promise<InteractionResult>;
  /** `refs`: the list as the agent has it, for a name the page writes otherwise. */
  clickByText(text: string, refs?: readonly DurableRef[]): Promise<InteractionResult>;
  fill(selector: string, value: string): Promise<string>;
  fillByRef(ref: number, value: string): Promise<InteractionResult>;
  select(selector: string, value: string): Promise<string>;
  selectByRef(ref: number, value: string): Promise<InteractionResult>;
  /** Hand local files to the file chooser a ref names — the `<input
   *  type=file>` itself (hidden or not) or the control whose click opens the
   *  picker — the way Playwright's setInputFiles does; no OS dialog opens.
   *  `files` are absolute paths the tool layer has already confined and
   *  scanned (tools/browser-tools/upload.ts): a backend only delivers them. */
  uploadByRef(ref: number, files: string[]): Promise<InteractionResult>;
  scroll(opts: ScrollOptions): Promise<string>;
  /** Press a key (with modifiers), hold it `holdMs`, let it go: the browser
   *  tool's `press` (key-press.ts). A key that writes text is refused while a
   *  credential field has focus. `look` reads the page for the answer, and is
   *  not waited for when the press left the page unreadable (single-press.ts). */
  pressKey(press: KeyPress, look?: PressLook): Promise<string>;
  /** A person's tap, drag, hold or typing relayed from another screen (the
   *  phone, for a human check handed to the user:
   *  tools/browser-tools/human-check-handoff.ts); see relayed-input.ts. Never
   *  a model action: the browser tool has no way to call it. */
  relayInput(input: RelayedInput): Promise<void>;

  // ── Page reads / tabs ──
  extractText(selector?: string, find?: string): Promise<string>;
  /** Text report + inline downscaled JPEG for the `_image` vision envelope
   *  (see page-ops.ts ScreenshotResult). */
  screenshot(): Promise<ScreenshotResult>;
  /** Run a fixed script of ours in the page. */
  /** `apart`: beside the page's own scripts, which can change nothing it is read with. */
  evaluate(script: string, apart?: boolean): Promise<string>;
  /** Run a script the model wrote: it can read the page and change nothing
   *  (inspect-script.ts). Throws InspectionRefused when it would. */
  inspect(script: string): Promise<string>;
  getInfo(): Promise<string>;
  listTabs(): Promise<string>;
  switchTab(index: number): Promise<string>;
  /** Close ONE tab by its index in the `tabs` listing — never the whole
   *  session. Backends refuse what ownership forbids (user tabs, the in-app
   *  first tab, the CDP last tab) with a message pointing at `close`. */
  closeTab(index: number): Promise<string>;

  // ── Perception (console / network capture) ──
  /** Recent console output of the active tab (bounded ring, newest last).
   *  In-app backend only; the CDP backend reports not-supported. */
  readConsole(): Promise<string>;
  /** Recent network request outcomes (status or error per line) plus the
   *  in-flight count for the active tab's partition. In-app backend only. */
  readNetwork(): Promise<string>;
  /** The JSON/text body a data endpoint (surfaced by readNetwork's replay
   *  candidates) returned for `url`, bounded + content-type-allowlisted.
   *  In-app backend only; the CDP backend reports not-supported. */
  readResponse(url: string): Promise<string>;

  // ── Dialogs ──
  dialogAccept(promptText?: string): Promise<string>;
  dialogDismiss(): Promise<string>;

  // ── Downloads ──
  getDownloads(): string;
  getDownloadApproval(id: string): DownloadApprovalBinding;
  /** What to tell the model, and where the file was put. */
  releaseDownload(id: string, approved: DownloadApprovalBinding): Promise<ReleasedDownload>;

  // ── Lifecycle ──
  close(): Promise<void>;
}
