/**
 * Browser tool gate pipeline — everything that decides whether an action may
 * run, and whether its result may leave.
 *
 * Order is load-bearing and is the caller's contract (index.ts):
 *   1. runPreDispatchGates  — Agent X's own interface (own-interface-gate.ts),
 *       then download-release approval OR sensitive-page decision
 *   2. humanVerificationBlock — challenge on screen blocks advancing actions
 *   2b. askByName (money-press-gate.ts) — a press named as an order or a
 *       payment, or one the app cannot read where a card is taken, waits on
 *       the user's yes
 *   2c. a personal agent's rules (agent-gates.ts) — a site taken away from it,
 *       and a send / post / delete / submit it asks for
 *   3. dispatch, under runWithPressesJudged (money-press-gate.ts): what is
 *       about to be pressed is judged on the page: a payment step waits, and
 *       a control that is no longer the one meant is not pressed
 *   4. applyProgressGuard   — no-page-change stall stop
 * Nothing here reorders those steps; index.ts calls them in sequence.
 */

import type { ServerEvent, ToolResult } from "../../types.js";
import type { BrowserBackend } from "../../browser/index.js";
import type { BrowserObservation } from "../../browser/observation-types.js";
import { err, blocked, declined, needsUser } from "../result-helpers.js";
import { profileAsk, strongestConsent } from "../../tool-execution/standing-asks.js";
import type { AskRecord } from "../../tool-execution/owner-yes.js";
import { recordProgress, resetProgress } from "../../browser/progress-tracker.js";
import { sensitivePageActionDecision } from "../../browser/guards.js";
import { getApprovalManager } from "../../approval-manager.js";
import { HUMAN_VERIFICATION_MESSAGE, HUMAN_VERIFICATION_RECOVERY, requiresHumanVerification } from "../../browser/human-verification.js";
import { RESET_ACTIONS, TRACKED_ACTIONS, READ_ONLY_ACTIONS, HUMAN_VERIFICATION_BLOCKED_ACTIONS } from "./action-tables.js";
import { decisionRequiresPrompt, getRiskDecision, workOfArgs } from "../../approval-decision.js";
import type { SensitivePageCategory } from "../../browser/sensitive-pages.js";
import type { ToolRisk } from "../../autonomy/risk.js";
import { answeredInInbox, rememberWaiting, siteNameOf, type StatedPayment } from "./money-ask.js";
import { bindYes, clicksOneControl, controlOfCall, pressesByKey, type PressReads } from "./pressed-control.js";
import { ownInterfaceBlock } from "./own-interface-gate.js";
import { pressTargetOf } from "./press-target.js";
import type { PageLook } from "./unread-button.js";
import { amongAlike } from "../../browser/single-press.js";
import { createLogger } from "../../logger.js";
import { commandGrantOf, toolCallIdOf, unattendedCall, userGrantOf } from "../../tool-execution/internal-args.js";

const gateLog = createLogger("browser.gates");
/** What a card of the browser's own asks: a download let out, a page's contents shown. */
const CARD: readonly AskRecord[] = [{ kind: "tool-card" }];

/**
 * What a high-risk action on this page class really risks, in the vocabulary
 * the autonomy profile already speaks. NOT the browser tool's own tier: that
 * is "network-read", which every profile allows, and clicking Delete in an
 * admin console is not a read. Mapped this way, Safe still asks everywhere,
 * Power runs the cloud-console click it already trusts the agent to make and
 * still asks before a bank or a password manager.
 */
function sensitivePageRisk(category: SensitivePageCategory | undefined): ToolRisk {
  switch (category) {
    case "financial account": return "money";
    case "password manager":
    case "account recovery":
    case "private key management": return "secrets";
    default: return "network-write"; // administration panel, cloud metadata
  }
}

/**
 * Outcome of the pre-dispatch gates. `halt` is a terminal ToolResult the tool
 * returns as-is; `proceed` carries the ask-level secret-read grant URL (or
 * null) that scopes the dispatch tail's read grant, and what the user already
 * answered for the money gate (money-press-gate.ts).
 */
export type PreDispatchOutcome =
  | { kind: "halt"; result: ToolResult }
  | {
      kind: "proceed"; grantedReadUrl: string | null;
      /** The financial site the user said yes to acting on, for this call. */
      yesOnSite: string | null;
      /** That yes was to the control and the payment there were then (money-press-gate.ts). */
      yesIsBound?: boolean;
      /** Why the press this call makes is one about money, when the question is
       *  left to its own card: a personal agent's, which says how much, who is
       *  paid and what for, so there is one card and not two. */
      moneyPress?: string;
    };

/**
 * The pre-dispatch approval gates. `args` is mutated in place on the
 * release_download path (`_downloadApproval`), exactly as before.
 *
 * A card needs a person. When none is watching (an unattended run, or no
 * event sink at all) the gate returns its refusal marked `needsUser`, and the
 * dispatch pipeline parks the call in the user's inbox (deferred-call.ts);
 * their Approve re-runs the call with `_userGrant`, which stands in for the
 * card here. Nothing is asked into a sink nobody answers.
 */
export async function runPreDispatchGates(
  action: string,
  args: Record<string, unknown>,
  manager: BrowserBackend,
  sessionId: string,
  onEvent: ((e: { type: string; [k: string]: unknown }) => void) | undefined,
  /** What the page says of a payment, for a personal agent's card. */
  stated?: StatedPayment,
  /** What the call presses, for a yes on a financial page, which is to that press
   *  and that payment. `payment` reads the latter where no card says it. */
  pressed?: { look: PageLook; reads: PressReads; payment: StatedPayment },
): Promise<PreDispatchOutcome> {
  const halt = (result: ToolResult): PreDispatchOutcome => ({ kind: "halt", result });
  const ownInterface = ownInterfaceBlock(action, manager.getCurrentUrl());
  if (ownInterface) return halt(ownInterface);
  const nobodyToAsk = !onEvent || unattendedCall(args);
  // Agent in Command's yes answers a card about an action, never one about
  // money: those take the user's own (agent-in-command.ts).
  const grantedFor = (asks: readonly AskRecord[]): boolean => userGrantOf(args, asks) !== undefined || (strongestConsent(asks) === "action" && commandGrantOf(args) !== undefined);
  // Set when an ask-level secret-read approval unlocked this page's
  // stub; the dispatch tail then runs inside runWithSensitiveReadGrant
  // so the unlock is visible to exactly this call's async chain
  // (handlers, backends, post-dispatch backstop) and to no one else.
  let grantedReadUrl: string | null = null;
  let yesOnSite: string | null = null, yesIsBound = false;
  if (action === "release_download") {
    const id = String(args.download_id || "");
    if (!id) return halt(err("'download_id' is required. Use action='downloads' first."));
    let approvalBinding: ReturnType<BrowserBackend["getDownloadApproval"]>;
    try { approvalBinding = manager.getDownloadApproval(id); }
    catch (error) { return halt(blocked(`BLOCKED: ${(error as Error).message}`, { layer: "browser-download", browserStatus: "not-releasable", recovery: "List the downloads (action='downloads') and release one whose status is quarantined." })); }
    if (!grantedFor(CARD)) {
      if (nobodyToAsk) return halt(needsUser(blocked(
        "BLOCKED: quarantined downloads can only be released from an interactive session with explicit user approval.",
        { layer: "browser-download", browserStatus: "approval-required", recovery: "This run cannot ask the user. Tell them which download is waiting in quarantine; they can approve releasing it when they next chat with you." },
      ), `Release quarantined browser download ${id} into workspace/downloads.`, CARD));
      const outcome = await getApprovalManager().requestApprovalDetailed({
        toolName: "browser.release_download",
        toolCallId: toolCallIdOf(args) ?? `browser-release-${id}`,
        sessionId,
        context: "Release a quarantined browser download into workspace/downloads. The file remains unavailable to agent tools until approved.",
        args: { action: "release_download", ...approvalBinding },
        alwaysAsk: true,
        asks: CARD,
        emit: onEvent as (event: ServerEvent) => void,
      });
      if (!outcome.approved) return halt(declined(
        "Download release was not approved; the file remains quarantined.",
        { layer: "browser-download", browserStatus: "quarantined", downloadId: id },
      ));
    }
    args._downloadApproval = approvalBinding;
  } else {
    const pageUrl = manager.getCurrentUrl();
    const pageDecision = sensitivePageActionDecision(pageUrl, action);
    if (pageDecision.disposition === "blocked") return halt(blocked(
      `BLOCKED: ${pageDecision.reason}`,
      { layer: "browser-sensitive-page", browserStatus: "blocked", category: pageDecision.category, recovery: "This action is off limits on this page by the user's browser secrecy setting. Tell the user what you needed to do here so they can do it, and continue with the rest of the request." },
    ));
    if (pageDecision.disposition === "approval-required") {
      // ONE disposition, TWO concerns. `unlocksRead` means the approval would
      // reveal a credential/banking page's CONTENTS to the model — that ladder
      // is the browserSecrecy setting's own (sensitive-pages.ts), and the user
      // set it to "ask", so it keeps asking. Everything else here is a
      // high-risk ACTION on a sensitive page, which is what the autonomy
      // profile governs for every other tool. That branch used to prompt
      // unconditionally, so a profile set to never ask still raised a card on
      // every cloud-console click and the user had no way to turn it off (live
      // 2026-09-16). The "blocked" disposition above is untouched either way —
      // a hard boundary, not a preference.
      if (!pageDecision.unlocksRead && !decisionRequiresPrompt(getRiskDecision(sensitivePageRisk(pageDecision.category), sessionId, workOfArgs(args)))) {
        gateLog.info(`sensitive-page ${action} on ${pageDecision.category} ran without a prompt — the autonomy profile allows browser actions`);
        return { kind: "proceed", grantedReadUrl: null, yesOnSite: null };
      }
      // A press, a typed amount or a chosen account on a bank's or a payment
      // company's page is about money, so in command it still asks.
      const asks = pageDecision.unlocksRead ? CARD : [profileAsk(sensitivePageRisk(pageDecision.category))];
      const paying = stated !== undefined && strongestConsent(asks) === "money";
      if (paying && (clicksOneControl(action, args) || pressesByKey(action, args))) return { kind: "proceed", grantedReadUrl: null, yesOnSite: null, moneyPress: `it is on a ${pageDecision.category} page` };
      const binds = pressed !== undefined && strongestConsent(asks) === "money" && pressTargetOf(action, args) !== null;
      const reader = paying ? stated : binds ? pressed.payment : undefined;
      const now = await reader?.read("");
      const control = binds ? await controlOfCall(action, args, pressed.look, pressed.reads) ?? (pressesByKey(action, args) ? await pressed.reads.focus?.() ?? null : null) : null;
      const yes = binds ? await bindYes(action, args, pressed.look, pressed.reads, true, { url: pageUrl, label: control?.name ?? "" }) : undefined;
      const payment = now?.says ? ` ${now.says}` : "";
      // The item in the inbox named a page, and what it says of a payment.
      const asking = { args, sessionId }, named = JSON.stringify([pageDecision.page, now?.exactly ?? "", control && [control.name, control.wholeName, amongAlike(control)]]);
      const another = userGrantOf(args, asks) !== undefined && !answeredInInbox("page", asking, asks, named);
      if (another || !grantedFor(asks)) {
        if (nobodyToAsk) rememberWaiting("page", asking, named);
        if (nobodyToAsk) return halt(needsUser(blocked(
          `BLOCKED: ${pageDecision.reason} Explicit approval is unavailable in this run.`,
          { layer: "browser-sensitive-page", browserStatus: "approval-required", category: pageDecision.category, recovery: "This run cannot ask the user. Tell them what you need to do on this page; they can do it, or approve it when they next chat with you." },
        ), `${pageDecision.reason}${payment} (${action} on ${pageDecision.page})`, asks));
        const outcome = await getApprovalManager().requestApprovalDetailed({
          toolName: "browser.sensitive_page_action",
          toolCallId: toolCallIdOf(args) ?? `browser-sensitive-${sessionId}`,
          sessionId,
          context: `${pageDecision.reason}${payment} Approve only if you expect this action. ${paying ? "Other page contents" : "Page contents"} and form values are intentionally omitted.`,
          args: { action, category: pageDecision.category, page: pageDecision.page },
          alwaysAsk: true,
          asks,
          emit: onEvent as (event: ServerEvent) => void,
        });
        if (!outcome.approved) return halt(declined(
          `Sensitive-page ${action} was not approved; no browser action was performed.`,
          { layer: "browser-sensitive-page", browserStatus: "declined", category: pageDecision.category },
        ));
      }
      if (now) reader?.agree("", now);
      yes?.();
      yesIsBound = yes !== undefined;
      // Ask-level secret READ approved: the dispatch tail below runs
      // inside the read-grant async context for exactly this page
      // URL, covering the post-dispatch stub backstop too — approved
      // content is not clobbered on the way out.
      if (pageDecision.unlocksRead) grantedReadUrl = pageUrl;
      if (strongestConsent(asks) === "money") yesOnSite = siteNameOf(pageUrl);
    }
  }
  return { kind: "proceed", grantedReadUrl, yesOnSite, yesIsBound };
}

/**
 * Blocks advancing actions while a human-verification challenge is on screen.
 * Returns the block result, or null when dispatch may proceed. The agent never
 * solves the challenge, so a user's grant changes nothing here; in an
 * unattended run the block is marked for the inbox so the person learns the
 * job is stuck on it, and their Approve retries the action once they have
 * completed the check in the job's browser.
 */
export async function humanVerificationBlock(
  action: string,
  manager: BrowserBackend,
  args: Record<string, unknown> = {},
  look: () => Promise<BrowserObservation> = () => manager.observe(),
): Promise<ToolResult | null> {
  if (HUMAN_VERIFICATION_BLOCKED_ACTIONS.has(action)) {
    const observation = await look();
    if (requiresHumanVerification(observation)) {
      const result = blocked(HUMAN_VERIFICATION_MESSAGE, {
        layer: "browser-human-verification",
        browserStatus: "human-verification-required",
        recovery: HUMAN_VERIFICATION_RECOVERY,
      });
      return unattendedCall(args)
        ? needsUser(result, "A CAPTCHA or anti-bot check is on screen in the job's browser, and only a person can complete it. Complete it there first; Approve then retries this action.", { kind: "human-check" })
        : result;
    }
  }
  return null;
}

/**
 * After an advancing action, fingerprint the page and trip a no-progress stop
 * if the session has spun without moving the page. The isError result feeds the
 * circuit breaker (run-sandboxed records isError as a failure), so an agent that
 * ignores the warning and keeps hammering gets a hard cooldown.
 */
export async function applyProgressGuard(
  action: string,
  manager: BrowserBackend,
  sessionId: string,
  result: ToolResult,
): Promise<ToolResult> {
  // Co-drive preemption: the human took the wheel, so the action never ran —
  // an unchanged page here is NOT the agent spinning. Reset instead of
  // recording, so a preempted stretch can't false-trip the breaker.
  if (result.metadata?.userActive === true) {
    resetProgress(sessionId);
    return result;
  }
  if (RESET_ACTIONS.has(action)) {
    resetProgress(sessionId);
    return result;
  }
  if (!TRACKED_ACTIONS.has(action) || result.isError) return result;
  // Defense in depth: a read-only action never represents "trying to move the
  // page", so its result — often the agent's own re-perceive recovery move —
  // must never be replaced by the stall error. TRACKED_ACTIONS already excludes
  // reads; this makes the invariant explicit and regression-proof.
  if (READ_ONLY_ACTIONS.has(action)) return result;
  // Cap the fingerprint read: a hung page-eval here must not ride the outer
  // tool timeout and report a completed action as a timeout. Timing out yields
  // "" — recordProgress treats that as "unknown" (neither progress nor stall).
  let fpTimer: ReturnType<typeof setTimeout> | undefined;
  const fingerprint = await Promise.race([
    manager.fingerprint(),
    new Promise<string>((resolve) => { fpTimer = setTimeout(() => resolve(""), 2000); }),
  ]);
  clearTimeout(fpTimer);
  const { stalled, unchanged } = recordProgress(sessionId, fingerprint);
  if (!stalled) return result;
  return err(
    `No page change after ${unchanged} consecutive browser actions — the page is not responding to what you're doing. ` +
    `Stop repeating the same action. Try a different approach: a different ref/selector, scroll to reveal off-screen ` +
    `elements, navigate elsewhere, or stop and ask the user. Repeating will open the circuit breaker.`,
  );
}
