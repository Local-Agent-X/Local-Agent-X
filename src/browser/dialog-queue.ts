/**
 * The native dialogs open on external Chrome's pages, and whoever waits for one.
 *
 * While one is open the page runs nothing and answers nothing: a read of it
 * would wait until the dialog is gone. Whoever reads or presses the page asks
 * here first, and stops waiting when one opens (`unlessDialog`). dialog-handler.ts
 * fills this and answers the dialogs; this imports nothing of the browser, since
 * the money check reads pages through it and the answers go through that check.
 */
import type { Dialog, Page } from "playwright";

export interface CapturedDialog {
  type: "alert" | "confirm" | "prompt" | "beforeunload";
  message: string;
  defaultValue: string;
}

export interface DialogQueue {
  pending: { dialog: Dialog; info: CapturedDialog }[];
  installed: boolean;
  /** Those waiting to hear of the next one. */
  waiting: Set<() => void>;
}

export const dialogQueues = new WeakMap<Page, DialogQueue>();

export function pendingDialogs(page: Page): CapturedDialog[] {
  return (dialogQueues.get(page)?.pending ?? []).map((p) => p.info);
}

/** Resolves as soon as the page has a dialog open, now or later. `stop` when
 *  it no longer matters. */
export function dialogOpened(page: Page): { opened: Promise<void>; stop: () => void } {
  const q = dialogQueues.get(page);
  if (q && q.pending.length > 0) return { opened: Promise.resolve(), stop: () => {} };
  let tell: () => void = () => {};
  const opened = new Promise<void>((resolve) => { tell = resolve; });
  q?.waiting.add(tell);
  return { opened, stop: () => { q?.waiting.delete(tell); } };
}

/** Do something the page takes part in, but not wait for it once a dialog
 *  holds the page: then the answer is `held`. */
export async function unlessDialog<T, H>(page: Page, work: () => Promise<T>, held: H): Promise<T | H> {
  if (pendingDialogs(page).length > 0) return held;
  const dialog = dialogOpened(page);
  const doing = (async () => work())();
  doing.catch(() => { /* still running when the dialog ended the wait */ });
  try { return await Promise.race([doing, dialog.opened.then(() => held)]); } finally { dialog.stop(); }
}
