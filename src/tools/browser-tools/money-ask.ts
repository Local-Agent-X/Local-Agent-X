/**
 * The one card for a browser press that spends money, and what stands in for
 * it when nobody is there: the call left in the owner's inbox as a money
 * draft. Shared by the order button (purchase-guard.ts) and every other
 * payment press (money-press-gate.ts), so both ask the same way: each time,
 * whatever the profile, in command too.
 */
import type { ServerEvent, ToolResult } from "../../types.js";
import { getApprovalManager } from "../../approval-manager.js";
import { blocked, declined, needsUser } from "../result-helpers.js";
import { toolCallIdOf, unattendedCall } from "../../tool-execution/internal-args.js";
import type { AskRecord } from "../../tool-execution/owner-yes.js";

export interface MoneyAsker {
  args: Record<string, unknown>;
  sessionId: string;
  onEvent: ((e: { type: string; [k: string]: unknown }) => void) | undefined;
}

export interface MoneyQuestion {
  toolName: string;
  /** What the yes has to answer: money, and anything else that stands. */
  asks: readonly AskRecord[];
  /** What is asked, in the owner's words. */
  ask: string;
  /** "Approve only if …". */
  onlyIf: string;
  /** What the card lists. */
  card: Record<string, unknown>;
  /** Why the call waits, for a run that can't ask. */
  waits: string;
  /** What such a run should tell the owner. */
  ready: string;
  declined: string;
}

/** The site a card names, for the person reading it. */
export function siteNameOf(url: string): string {
  try { return new URL(url).hostname.replace(/^www\./, "") || "this site"; } catch { return "this site"; }
}

/** Null when the owner said yes; else the result to hand back. */
export async function askForMoney({ args, sessionId, onEvent }: MoneyAsker, q: MoneyQuestion): Promise<ToolResult | null> {
  if (!onEvent || unattendedCall(args)) {
    return needsUser(blocked(`BLOCKED: ${q.waits}`, {
      layer: "browser-purchase", browserStatus: "approval-required", recovery: `This run cannot ask the user. ${q.ready}`,
    }), q.ask, q.asks);
  }
  const outcome = await getApprovalManager().requestApprovalDetailed({
    toolName: q.toolName,
    toolCallId: toolCallIdOf(args) ?? `${q.toolName}-${sessionId}`,
    sessionId,
    context: `${q.ask} ${q.onlyIf}`,
    args: q.card,
    alwaysAsk: true,
    // Money: Agent in Command still asks (Peter, 2026-12-06).
    asks: q.asks,
    action: q.ask,
    emit: onEvent as (event: ServerEvent) => void,
  });
  return outcome.approved ? null : declined(
    `${q.declined} Do not press it another way. Ask them what they want.`,
    { layer: "browser-purchase", browserStatus: "declined" },
  );
}
