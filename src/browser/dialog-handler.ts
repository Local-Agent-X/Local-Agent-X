/**
 * Native browser dialogs (alert/confirm/prompt/beforeunload) live outside the
 * DOM — Playwright surfaces them as a `dialog` event. If nobody handles the
 * event, the page hangs forever. We register a passive handler that captures
 * the dialog text, queues it, and waits for the agent to call dialog_accept
 * or dialog_dismiss on the next turn. Never auto-accept silently — agents
 * should be aware they're acknowledging a confirmation.
 *
 * While one is open the page runs nothing and answers nothing: a read of it
 * would wait until the dialog is gone. Whoever reads or presses the page asks
 * here first, and stops waiting when one opens (`dialogOpened`).
 */
import type { Dialog, Page } from "playwright";
import { guardDialogAccept } from "./press-guard.js";

export interface CapturedDialog {
  type: "alert" | "confirm" | "prompt" | "beforeunload";
  message: string;
  defaultValue: string;
}

interface DialogQueue {
  pending: { dialog: Dialog; info: CapturedDialog }[];
  installed: boolean;
  /** Those waiting to hear of the next one. */
  waiting: Set<() => void>;
}

const queues = new WeakMap<Page, DialogQueue>();

export function installDialogHandler(page: Page): void {
  let q = queues.get(page);
  if (q?.installed) return;
  q = { pending: [], installed: true, waiting: new Set() };
  queues.set(page, q);

  page.on("dialog", (dialog) => {
    const queue = queues.get(page);
    if (!queue) {
      // Page was closed but handler still firing — auto-dismiss to unblock.
      dialog.dismiss().catch(() => {});
      return;
    }
    queue.pending.push({
      dialog,
      info: {
        type: dialog.type() as CapturedDialog["type"],
        message: dialog.message(),
        defaultValue: dialog.defaultValue(),
      },
    });
    for (const tell of queue.waiting) tell();
  });

  page.on("close", () => {
    const queue = queues.get(page);
    if (!queue) return;
    for (const p of queue.pending) {
      p.dialog.dismiss().catch(() => {});
    }
    queues.delete(page);
  });
}

export function pendingDialogs(page: Page): CapturedDialog[] {
  return (queues.get(page)?.pending ?? []).map((p) => p.info);
}

/** Resolves as soon as the page has a dialog open, now or later. `stop` when
 *  it no longer matters. */
export function dialogOpened(page: Page): { opened: Promise<void>; stop: () => void } {
  const q = queues.get(page);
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

export async function handleNextDialog(
  page: Page,
  action: "accept" | "dismiss",
  promptText?: string
): Promise<string> {
  const q = queues.get(page);
  if (!q || q.pending.length === 0) {
    return "No native dialog pending.";
  }
  if (action === "accept") guardDialogAccept(page, q.pending[0].info);
  const next = q.pending.shift()!;
  try {
    if (action === "accept") {
      await next.dialog.accept(promptText ?? next.info.defaultValue);
      return `Accepted ${next.info.type} dialog: "${next.info.message.slice(0, 80)}"`;
    }
    await next.dialog.dismiss();
    return `Dismissed ${next.info.type} dialog: "${next.info.message.slice(0, 80)}"`;
  } catch (e) {
    return `Failed to ${action} dialog: ${(e as Error).message}`;
  }
}
