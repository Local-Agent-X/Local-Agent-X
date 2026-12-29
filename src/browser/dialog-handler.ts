/**
 * Native browser dialogs (alert/confirm/prompt/beforeunload) live outside the
 * DOM — Playwright surfaces them as a `dialog` event. If nobody handles the
 * event, the page hangs forever. We register a passive handler that captures
 * the dialog text, queues it, and waits for the agent to call dialog_accept
 * or dialog_dismiss on the next turn. Never auto-accept silently — agents
 * should be aware they're acknowledging a confirmation.
 *
 * Which dialogs are open, and the wait that ends when one opens, are dialog-queue.ts's.
 */
import type { Page } from "playwright";
import { dialogQueues as queues, type CapturedDialog } from "./dialog-queue.js";
import { guardDialogAccept } from "./press-guard.js";

export { dialogOpened, pendingDialogs, unlessDialog, type CapturedDialog } from "./dialog-queue.js";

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
