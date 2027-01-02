/**
 * Approval Manager — pause-and-wait gate for tool calls that need user
 * consent. Thin adapter on top of src/autonomy/profiles.ts:
 *
 *   getToolDecision(tool) =
 *     decide(getProfile(loadProfileName()), classifyToolRisk(tool))
 *
 * Callers branch on the four-valued Decision instead of a boolean:
 *   - "allow"               → run, no prompt
 *   - "allow-with-rollback" → run, but first snapshot what can be undone
 *                             (tool-execution/capture-rollback.ts phase →
 *                             autonomy/rollback.ts; restore via the
 *                             settings/system rollback route)
 *   - "ask"                 → emit approval_requested, wait for user
 *   - "deny"                → block without prompting
 *
 * Session-scoped "always allow" cache prevents re-prompting for the same
 * (tool, argsFingerprint) within one session. The fingerprint is derived from
 * what each argument means (computeArgsFingerprint: directory for a declared
 * path, canonical command for shell, host for an egress url, the exact value
 * otherwise) so a grant doesn't cover unrelated calls. Grants live in memory
 * only: they lapse with the session and with the process.
 *
 * The decision/fingerprint/destructive logic lives in ./approval-decision.ts
 * and the typed action-preview factories in ./approval-preview.ts; both are
 * re-exported here so the original import path is unchanged.
 */

import { createHash } from "node:crypto";
import type { ActionPreview, ServerEvent } from "./types.js";
import { cacheKey, exactKey, DECLINE_SUPPRESS_MS } from "./approval-decision.js";
import { commandAnswer, commandGrantId } from "./autonomy/agent-in-command.js";
import type { CallContext } from "./tool-execution/context.js";
import { ensureDurableBridge, reconcileRecoveredAsk, recordDurableRequest, recordDurableResolve } from "./approval-durable-record.js";
import { CallGrants } from "./approval-call-grants.js";
import { readAskRecords, strongestConsent } from "./tool-execution/standing-asks.js";
import { askRecords, isFloor, yesCovers, yesForCall, yesTo, type AskRecord, type OwnerYes } from "./tool-execution/owner-yes.js";
import { cardWords } from "./tool-execution/card-words.js";
import { createLogger } from "./logger.js";

export {
  getToolDecision,
  getCallDecision,
  getRiskDecision,
  decisionRequiresPrompt,
  decisionDenies,
  applyIrreversibleFloor,
  computeArgsFingerprint,
  isDestructiveCommand,
  destructiveOperationReason,
} from "./approval-decision.js";

export {
  previewFileEdit,
  previewShellCommand,
  previewNetworkWrite,
  previewMoney,
} from "./approval-preview.js";

/** One ask window — long enough to read + decide. Exported so the durable
 *  substrate (control-api-approvals.ts expiry hygiene) shares the SAME budget
 *  instead of forking a second constant that drifts. */
export const APPROVAL_TIMEOUT_MS = 5 * 60_000;

const logger = createLogger("approval-manager");

// Re-exported so existing importers of the approval surface keep one address.
import { beginApprovalWait } from "./approval-wait.js";
import { withoutHidden } from "./hidden-on-cards.js";
import { withoutInternalArgs } from "./tool-execution/internal-args.js";
import { peerAsker } from "./tool-execution/who-asked.js";
import { peerAskedSentence } from "./inbox/producers.js";

/**
 * The card's words as the owner reads them. A card raised for work a peer
 * this machine serves asked for (another Agent X, an app on this computer)
 * opens by naming the peer in the app's words, whichever gate raised it, so
 * every card says so and its copy to the phone (inbox/live-approval.ts) too.
 */
function wordsOf(opts: { sessionId: string; opId?: string; context: string; action?: string; asks: readonly AskRecord[] }) {
  const asker = peerAsker({ sessionId: opts.sessionId, operationId: opts.opId });
  return cardWords({ asks: opts.asks, context: opts.context, action: opts.action, ...(asker ? { asker: peerAskedSentence(asker) } : {}) });
}

/** One question: the call, the page it acts on, and everything its card says and
 *  asks for. A no is to that. The same arguments can come to mean something
 *  else (a file rewritten since, a ref on another page), and nobody has
 *  answered that yet. */
function questionOf(call: string, opts: { asks: readonly AskRecord[]; preview?: ActionPreview; offer?: string }, words: { context: string; spoken?: string }): string {
  const said = JSON.stringify([words.context, words.spoken, opts.preview, opts.offer, askRecords(opts.asks)]);
  return `${call}::${createHash("sha256").update(said).digest("hex")}`;
}

/** The whole call, by what the model asked for: a preview of its arguments is
 *  cut short, and two calls can share the part that is kept. */
export function callDigestOf(toolName: string, args: Record<string, unknown>): string {
  return createHash("sha256").update(`${toolName}\n${JSON.stringify(withoutInternalArgs(args))}`).digest("hex");
}

/**
 * WHY a denial carries a reason: `requestApproval` resolves false on three
 * different paths, and they demand different model behavior —
 *   declined   — the user clicked Deny (or a recent decline is being
 *                re-applied by suppression). A human said no to THIS call.
 *   timeout    — nobody answered before the deadline (or the session tore
 *                down with the card still pending), including a suppressed
 *                re-issue of a call that recently timed out. Absent human ≠
 *                human said no — the model must not report "declined by user".
 *   superseded — the user replied in chat instead of clicking
 *                (denyPendingForSession). The model should read the message;
 *                it may legitimately re-raise the request afterwards.
 *                Superseded NEVER seeds the suppression map — a fresh card
 *                after re-reading the reply is the designed flow.
 *   refused-in-command — Agent in Command refuses this card without asking
 *                (a secret going out: autonomy/agent-in-command.ts).
 *                Nobody was asked.
 */
export type ApprovalDenyReason = "declined" | "timeout" | "superseded" | "refused-in-command";

export interface ApprovalOutcome {
  approved: boolean;
  /** The person's yes, with what they were shown: it covers every reason the
   *  question was asked with. Absent when Agent in Command answered. */
  yes?: OwnerYes;
  /** Unique canonical approval resolution. Consumers may bind one-shot work to it. */
  grantId?: string;
  /** Set on every approved:false resolution. */
  reason?: ApprovalDenyReason;
  /** The person had the card's whole text in front of them: what it says a yes
   *  covers beyond this call was said to them. Absent for a shorter question
   *  (a spoken one) and for a yes read back or remembered. */
  shownWhole?: boolean;
  /** The user approved with the card's offer ticked (requestApprovalDetailed `offer`). */
  offerTaken?: boolean;
}

const approvedBy = (given: OwnerYes, call: string): ApprovalOutcome => ({ approved: true, yes: yesForCall(given, call), grantId: given.id });

interface PendingApproval {
  resolve: (outcome: ApprovalOutcome) => void;
  timer: ReturnType<typeof setTimeout>;
  sessionId: string;
  toolName: string;
  args: Record<string, unknown>;
  alwaysAsk: boolean;
  /** The card's sentence (approval-card-text.ts), for a copy of the card
   *  sent elsewhere (the inbox item the phone is alerted with). */
  context: string;
  /** The one-line question, when a floor reason stands (card-words.ts). */
  spoken?: string;
  /** What the card asks for, and the tool call it is for. */
  asks: readonly AskRecord[];
  toolCallId: string;
  /** What a no to this card is a no to (questionOf). */
  question: string;
  /** The card's typed preview (a shell card's command lives only here). */
  preview?: ActionPreview;
  /** Canonical op this card blocks, when the caller is op-scoped. Keys the
   *  durable pendingApproval column + canonical events. */
  opId?: string;
  /** The card's offer, when it made one. */
  offer?: string;
  emit: (event: ServerEvent) => void;
}

class ApprovalManager {
  private pending = new Map<string, PendingApproval>();
  // session → the yes remembered for each scope of call (cacheKey)
  private sessionAutoApprove = new Map<string, Map<string, OwnerYes>>();
  // exactKey → the in-flight approval promise, so a duplicate identical call
  // (e.g. the model emitting delete_file(x) twice in one parallel turn) shares
  // ONE card instead of stacking a second.
  private inflight = new Map<string, { question: string; answer: Promise<ApprovalOutcome> }>();
  // questionOf → last decline/timeout, WITH the reason it happened. A re-issue
  // of the same question is auto-denied without a new card until the entry is
  // cleared (next user turn) or ages past DECLINE_SUPPRESS_MS — and the
  // short-circuit replays the STORED reason, so a re-issue after a timeout
  // reports "timeout", never a fabricated "declined by user". Entries are
  // written SYNCHRONOUSLY at each resolve site (not in a promise .then):
  // a microtask write could land after clearSession's sweep and leak a
  // 60s suppression into a successor session sharing the key (the
  // sessionId||"default" fallback makes that collision real).
  // Seeded ONLY by: Deny click ("declined") and the card timeout
  // ("timeout"); the suppression short-circuit replays stored entries but
  // never writes. denyPendingForSession ("superseded") and clearSession
  // teardown deliberately never seed it.
  private suppressed = new Map<string, { ts: number; reason: ApprovalDenyReason }>();
  readonly callGrants = new CallGrants(); // the user's yes to one exact call, given from the inbox
  private nextId = 1;

  /**
   * Durable settle bookkeeping for op-scoped cards: clears the op's
   * pendingApproval column and appends the approval_resolved canonical event
   * (approval-durable-record.ts — best-effort, warns instead of throwing, so
   * durable bookkeeping never blocks settling the card's promise). No-op for
   * non-op cards. The bridge was awaited before an op-scoped card could be
   * registered, so the sync call is safe here.
   */
  private recordDurableResolve(p: PendingApproval, id: string, approved: boolean, reason?: ApprovalDenyReason): void {
    if (!p.opId) return;
    recordDurableResolve(p.opId, id, p.toolName, approved, reason);
  }

  private gcSuppressed(now: number): void {
    for (const [k, v] of this.suppressed) {
      if (now - v.ts > DECLINE_SUPPRESS_MS) this.suppressed.delete(k);
    }
  }

  /**
   * Request approval. Returns a promise that resolves to true (approved) or false (denied/timeout).
   * If session has already auto-approved this tool, resolves immediately.
   * Boolean adapter over `requestApprovalDetailed` — kept because most call
   * sites (plan-tools, pre-dispatch) only need the yes/no; callers that must
   * distinguish WHY a request failed (user decline vs timeout vs superseded)
   * use the detailed variant.
   */
  async requestApproval(opts: Parameters<ApprovalManager["requestApprovalDetailed"]>[0]): Promise<boolean> {
    return (await this.requestApprovalDetailed(opts)).approved;
  }

  /**
   * Request approval and learn WHY it was denied (see ApprovalDenyReason).
   */
  async requestApprovalDetailed(opts: {
    toolName: string;
    toolCallId: string;
    sessionId: string;
    context: string;
    args: Record<string, unknown>;
    /** Optional structured preview for the UI to render a typed approval
     *  card (diff, command box, money receipt). Falls back to `argsPreview`
     *  JSON when omitted. */
    preview?: ActionPreview;
    /** Force a prompt every time: skip the session auto-approve cache on both
     *  read and write. Used for irreversible/destructive operations. */
    alwaysAsk?: boolean;
    /** Canonical op id when the tool call runs on the canonical path. Enables
     *  the durable pendingApproval column + approval_requested/resolved
     *  canonical events. Optional: non-op callers keep in-process-only cards. */
    opId?: string;
    /** A choice beside Approve, shown as the card's checkbox with this label
     *  in place of "Always for this session". Approved with it ticked, the
     *  outcome says `offerTaken`; the asker decides what taking it does. */
    offer?: string;
    /** Why the owner is asked, every reason of it. A yes, from wherever it
     *  comes, approves only when it was given to all of these; one that was
     *  given to fewer asks again. A floor among them is never remembered, and
     *  their consent is what Agent in Command answers the card by. */
    asks: readonly AskRecord[];
    /** What the call does and to what, in a line without the reasons, for a
     *  surface that cannot hold the whole context (card-words.ts). */
    action?: string;
    /** The page the call acts on, when its arguments don't name one: "click
     *  ref 12" is another call on another page. */
    page?: string;
    /** Where the call came from, when the asker knows: says whose work the
     *  card is for, beside the session and op. */
    callContext?: CallContext;
    emit: (event: ServerEvent) => void;
  }): Promise<ApprovalOutcome> {
    const granted = this.callGrants.take(opts.sessionId, opts.toolName, opts.args, opts.toolCallId, opts.asks);
    if (granted) return approvedBy(granted, opts.toolCallId);
    const alwaysAsk = !!opts.alwaysAsk || opts.asks.some((ask) => isFloor(ask.kind));
    const command = commandAnswer(strongestConsent(opts.asks), { sessionId: opts.sessionId, operationId: opts.opId, callContext: opts.callContext });
    if (command === "run") return { approved: true, grantId: commandGrantId() };
    if (command === "refuse") return { approved: false, reason: "refused-in-command" };
    // Session-scoped auto-approval short-circuit. Key is composite
    // (toolName, argsFingerprint) so a prior grant for one binary/host/dir
    // does not cover unrelated calls under the same tool. Destructive ops
    // (alwaysAsk) never short-circuit.
    if (!alwaysAsk) {
      const kept = this.sessionAutoApprove.get(opts.sessionId)?.get(cacheKey(opts.toolName, opts.args));
      if (kept && yesCovers(kept, opts.asks, undefined)) return approvedBy(kept, opts.toolCallId);
    }

    // Decline suppression, per question (questionOf), and in-flight
    // coalescing, keyed on EXACT args. Stops
    // the runaway where a declined/timed-out destructive call (delete_file)
    // gets re-issued every model round, spawning a fresh card each time and
    // keeping the turn alive (so "STREAMING" never clears). A re-issue of an
    // identical, recently-declined question is auto-declined silently; an
    // identical call already awaiting a decision rides the same card, unless
    // that card did not say what this one would: then it asks for itself.
    const ekey = `${exactKey(opts.sessionId, opts.toolName, opts.args)}::${opts.page ?? ""}`;
    // No surface shows or says a password the user pasted (hidden-on-cards.ts):
    // it is taken out before the card's words are made, the spoken ones too.
    const shown = withoutHidden(opts.sessionId, { args: withoutInternalArgs(opts.args), context: opts.context, action: opts.action, preview: opts.preview });
    const { preview } = shown;
    const { context, spoken } = wordsOf({ ...opts, context: shown.context, action: shown.action });
    const sessionQuestion = questionOf(ekey, { asks: opts.asks, preview, offer: opts.offer }, { context, spoken });
    const now = Date.now();
    this.gcSuppressed(now);
    const hit = this.suppressed.get(sessionQuestion);
    if (hit !== undefined && now - hit.ts < DECLINE_SUPPRESS_MS) {
      // Replay the STORED reason: a re-issue after a Deny click is still a
      // human "no", but a re-issue after a timeout is still "nobody answered".
      return { approved: false, reason: hit.reason };
    }
    for (let existing = this.inflight.get(ekey); existing; existing = this.inflight.get(ekey)) {
      const shared = await existing.answer;
      // A click on Deny is a no to what that card said. Nobody answering, or a
      // reply in chat instead, holds for the whole turn.
      if (!shared.approved && (existing.question === sessionQuestion || shared.reason !== "declined")) return shared;
      // After a leak a yes is to one call: the same one made twice asks twice.
      if (shared.yes && !opts.asks.some((ask) => ask.kind === "leak-restriction") && yesCovers(shared.yes, opts.asks, undefined)) return { ...shared, yes: yesForCall(shared.yes, opts.toolCallId) };
    }

    const id = `apr-${this.nextId++}-${Date.now()}`;
    // The card shows what the model asked for; the dispatcher's own `_` keys
    // (session, tool-call id, call context) are not part of it.
    const argsPreview = JSON.stringify(shown.args).slice(0, 500);
    const callDigest = callDigestOf(opts.toolName, opts.args);
    // Load the durable bridge BEFORE registering the card: every settle path
    // (approve/deny/timeout/superseded/teardown) is synchronous, and this
    // await lets them record durably without one. Best-effort: a failed load
    // resolves (never rejects) and the ask proceeds without a durable shadow.
    // Then reconcile against a crash-surviving pendingApproval column
    // (approval-durable-record.ts reconcileRecoveredAsk): a decision the user
    // recorded post-restart for THIS exact ask is applied immediately — no
    // new card — and a plain matching survivor lends the re-ask its original
    // window instead of restarting the 5-min budget from zero.
    let carriedRequestedAt: number | null = null;
    if (opts.opId) {
      await ensureDurableBridge();
      const rec = reconcileRecoveredAsk(
        opts.opId, opts.toolName, callDigest, (id) => this.pending.has(id), APPROVAL_TIMEOUT_MS,
      );
      if (rec.recordedDecision) {
        const { approved, card } = rec.recordedDecision;
        const answered = questionOf(ekey, { asks: readAskRecords(card.asks) ?? [], preview: card.preview, offer: opts.offer }, { context: card.context ?? "", spoken });
        if (!approved && answered === sessionQuestion) return { approved: false, reason: "declined" };
        const recorded = yesTo({ id: card.approvalId, call: opts.toolCallId, asks: readAskRecords(card.asks) ?? [] }, card.context ?? "");
        if (approved && yesCovers(recorded, opts.asks, opts.toolCallId)) return approvedBy(recorded, opts.toolCallId);
      }
      carriedRequestedAt = rec.carriedRequestedAt;
    }
    const requestedAt = carriedRequestedAt ?? Date.now();

    const promise = new Promise<ApprovalOutcome>((resolve) => {
      const timer = setTimeout(() => {
        this.leaveUnanswered(id);
        // Honest window: a carried-over ask times out when the ORIGINAL
        // window ends, not a fresh 5 minutes after the re-ask.
      }, Math.max(1, requestedAt + APPROVAL_TIMEOUT_MS - Date.now()));

      this.pending.set(id, { resolve, timer, sessionId: opts.sessionId, toolName: opts.toolName, toolCallId: opts.toolCallId, args: opts.args, alwaysAsk, asks: opts.asks, question: sessionQuestion, context, ...(spoken !== undefined ? { spoken } : {}), preview, opId: opts.opId, ...(opts.offer ? { offer: opts.offer } : {}), emit: opts.emit });

      opts.emit({
        type: "approval_requested",
        approvalId: id,
        toolName: opts.toolName,
        toolCallId: opts.toolCallId,
        context,
        ...(spoken !== undefined ? { spoken } : {}),
        argsPreview,
        preview,
        // The absolute instant this ask auto-denies — the SAME arithmetic the
        // timer above is armed on, carried window included. Without it a
        // renderer has to date the ask from its own first paint, which is not
        // arrival (a non-viewed session is never painted, and the live repaint
        // sits inside a requestAnimationFrame the browser pauses while the
        // window is hidden), and the clock then overstates the window by
        // however long that paint was deferred.
        expiresAt: requestedAt + APPROVAL_TIMEOUT_MS,
        // An alwaysAsk card is never remembered for the session (resolve()
        // ignores rememberForSession for it), so the UI must not offer to.
        rememberable: !alwaysAsk,
        ...(opts.offer ? { offer: opts.offer } : {}),
      });

      notifyListeners(askedListeners, id);

      // Durable shadow for op-scoped asks: pendingApproval signal column +
      // approval_requested canonical event. Best-effort (warns, never throws)
      // — a durable-record failure must never take down the live card.
      if (opts.opId) {
        recordDurableRequest(opts.opId, {
          approvalId: id,
          toolName: opts.toolName,
          toolCallId: opts.toolCallId,
          argsPreview,
          context,
          ...(preview ? { preview } : {}),
          asks: askRecords(opts.asks),
          callDigest,
          requestedAt,
        });
      }
    });

    this.inflight.set(ekey, { question: sessionQuestion, answer: promise });
    // Suppression is written synchronously at each resolve site; this hook
    // only releases the coalescing slot.
    void promise.then(() => this.inflight.delete(ekey));
    // Bank the wait against the CALL currently executing (approval-wait.ts),
    // so the runner's tool timeout excludes it — from the moment the card goes
    // up, not from when it is answered: the deadline lands mid-decision.
    // Accumulated (not overwritten): one call can ask more than once.
    const endWait = beginApprovalWait();
    return promise.then((outcome) => { endWait(); return outcome; }, (error) => { endWait(); throw error; });
  }

  /**
   * A new USER MESSAGE arrived while cards were pending — the user chose to
   * answer in words instead of clicking, so every pending card for the
   * session resolves as DENIED and the model reads the message. Deliberately
   * never seeds the suppression map: after reading the reply the model may
   * re-raise the same request and must get a fresh card. (It also CLEARS any
   * existing suppression for the key, preserving the pre-reason behavior
   * where a words-answer reset the gate.)
   * Returns how many cards were denied.
   */
  denyPendingForSession(sessionId: string): number {
    let denied = 0;
    for (const [id, p] of this.pending) {
      if (p.sessionId !== sessionId) continue;
      clearTimeout(p.timer);
      this.pending.delete(id);
      this.suppressed.delete(p.question);
      this.recordDurableResolve(p, id, false, "superseded");
      try {
        // reason:"superseded" — the UI renders this as "dismissed by your
        // reply", NOT as a Deny; the user never said no to this call.
        p.emit({ type: "approval_resolved", approvalId: id, toolName: p.toolName, approved: false, reason: "superseded" });
      } catch { /* a dead emitter must not block the resolution */ }
      p.resolve({ approved: false, reason: "superseded" });
      notifySettled(id);
      denied++;
    }
    return denied;
  }

  /** The one card waiting in `sessionId`, or null when none or several are:
   *  a spoken "yes" in Handler mode answers a card only when it can mean one. */
  soleCardForSession(sessionId: string): string | null {
    const ids = [...this.pending].filter(([, p]) => p.sessionId === sessionId).map(([id]) => id);
    return ids.length === 1 ? ids[0] : null;
  }

  /** Clear decline-suppression for a session. Called at each user-turn start
   *  so a deliberate re-request after the model gave up still prompts. */
  clearDeclines(sessionId: string): void {
    const prefix = `${sessionId}::`;
    for (const k of this.suppressed.keys()) {
      if (k.startsWith(prefix)) this.suppressed.delete(k);
    }
  }

  /** Would a yes to `shown` count for this card: does it say every reason only
   *  a person shown it can answer? True for a card already settled, which is
   *  the resolve's to report. */
  yesCounts(id: string, shown?: string): boolean {
    const p = this.pending.get(id);
    return !p || yesCovers(yesTo({ id, call: p.toolCallId, asks: p.asks }, shown ?? p.context), p.asks, p.toolCallId);
  }

  /** Called when user clicks Approve / Deny / Always allow in UI. On a card
   *  that made an offer, the checkbox is the offer: ticked, it is taken, and
   *  the call is not remembered for the session.
   *  `shown`: the text the person answered, for a surface that shows its own
   *  instead of the card's (an inbox copy, a spoken question). A yes to text
   *  that left out a floor reason is not one: the card keeps waiting. */
  resolveApproval(id: string, approved: boolean, rememberForSession = false, shown?: string): boolean {
    const p = this.pending.get(id);
    if (!p) return false;
    const given = yesTo({ id, call: p.toolCallId, asks: p.asks }, shown ?? p.context);
    if (approved && !this.yesCounts(id, shown)) {
      logger.warn(`[approval] a yes to ${id} (${p.toolName}) was not shown every reason; the card still waits`);
      return false;
    }
    clearTimeout(p.timer);
    this.pending.delete(id);
    const offerTaken = approved && rememberForSession && !!p.offer;

    // Destructive ops are never remembered — they must re-confirm every time.
    if (approved && rememberForSession && !p.alwaysAsk && !p.offer) {
      let auto = this.sessionAutoApprove.get(p.sessionId);
      if (!auto) { auto = new Map(); this.sessionAutoApprove.set(p.sessionId, auto); }
      auto.set(cacheKey(p.toolName, p.args), given);
    }

    // Tell every renderer the card is settled. Without this the stream store
    // only ever knew pending/timeout, so any re-render during the turn
    // resurrected an already-clicked card as a fresh actionable prompt.
    try {
      // Carry WHY on approved:false so the UI can distinguish a real Deny
      // click from a superseded/timeout settle; omitted on approve.
      p.emit({ type: "approval_resolved", approvalId: id, toolName: p.toolName, approved, ...(approved ? {} : { reason: "declined" as const }) });
    } catch { /* a dead emitter must not block the resolution */ }

    // A Deny click is the ONE path that means "the user said no to this call".
    // Suppression is written HERE, synchronously, so the stored reason can
    // never be a stale microtask racing a session sweep.
    this.recordDurableResolve(p, id, approved, approved ? undefined : "declined");
    if (approved) {
      this.suppressed.delete(p.question);
      p.resolve({ ...approvedBy(given, p.toolCallId), shownWhole: (shown ?? p.context).includes(p.context), ...(offerTaken ? { offerTaken: true } : {}) });
    } else {
      this.suppressed.set(p.question, { ts: Date.now(), reason: "declined" });
      p.resolve({ approved: false, reason: "declined" });
    }
    notifySettled(id);
    return true;
  }

  /** End a card nobody answered: its window closed, or the call or turn it was
   *  asked in went on without an answer. Not a no: a repeat of the call is told
   *  nobody answered. */
  leaveUnanswered(id: string): void {
    const p = this.pending.get(id);
    if (!p) return;
    clearTimeout(p.timer);
    this.pending.delete(id);
    this.suppressed.set(p.question, { ts: Date.now(), reason: "timeout" });
    this.recordDurableResolve(p, id, false, "timeout");
    try {
      p.emit({ type: "approval_timeout", approvalId: id, toolName: p.toolName, toolCallId: p.toolCallId });
    } catch { /* a dead emitter must not block the resolution */ }
    p.resolve({ approved: false, reason: "timeout" });
    notifySettled(id);
  }

  /** Clear auto-approvals for a session (e.g. session ended). */
  clearSession(sessionId: string): void {
    this.sessionAutoApprove.delete(sessionId);
    this.clearDeclines(sessionId);
    // Deny any still-pending approvals for this session. Teardown is
    // timeout-equivalent: the card was never answered — nobody said no.
    // Deliberately does NOT seed suppression: the session is gone, and a
    // leftover entry could shadow a successor session that lands on the
    // same exactKey (the sessionId||"default" fallback).
    for (const [id, p] of this.pending) {
      if (p.sessionId === sessionId) {
        clearTimeout(p.timer);
        this.recordDurableResolve(p, id, false, "timeout");
        p.resolve({ approved: false, reason: "timeout" });
        this.pending.delete(id);
        notifySettled(id);
      }
    }
  }

  /** The chats a card is waiting in. */
  waitingSessions(): string[] { return [...new Set([...this.pending.values()].map((p) => p.sessionId))]; }

  /** List pending approvals (for diagnostics / stale cleanup). */
  pendingCount(): number { return this.pending.size; }

  /** The work a pending card belongs to: the session that asks and, when its
   *  caller is op-scoped, the op. Undefined once it settled. */
  pendingCardWork(id: string): Pick<PendingApproval, "sessionId" | "opId"> | undefined {
    const p = this.pending.get(id);
    return p && { sessionId: p.sessionId, ...(p.opId ? { opId: p.opId } : {}) };
  }

  /** A pending card as the user reads it, its args without the dispatcher's
   *  `_` keys, or undefined once it settled. */
  pendingCard(id: string): Pick<PendingApproval, "sessionId" | "toolName" | "context" | "spoken" | "preview" | "args"> | undefined {
    const p = this.pending.get(id);
    return p ? { sessionId: p.sessionId, toolName: p.toolName, context: p.context, ...(p.spoken !== undefined ? { spoken: p.spoken } : {}), preview: p.preview, args: withoutHidden(p.sessionId, withoutInternalArgs(p.args)) } : undefined;
  }
}

// Who hears that a card settled, however it settled (an answer, the
// deadline, a chat reply, the session ending): the inbox closes the copy of
// the card it sent to the phone (inbox/live-approval.ts). A listener that
// throws never blocks the card.
const settledListeners = new Set<(approvalId: string) => void>();

export function onApprovalSettled(listener: (approvalId: string) => void): () => void {
  settledListeners.add(listener);
  return () => { settledListeners.delete(listener); };
}

/** Who hears that a card went up. One that an earlier yes answered never did. */
const askedListeners = new Set<(approvalId: string) => void>();

export function onApprovalAsked(listener: (approvalId: string) => void): () => void {
  askedListeners.add(listener);
  return () => { askedListeners.delete(listener); };
}

function notifyListeners(listeners: ReadonlySet<(approvalId: string) => void>, approvalId: string): void {
  for (const listener of listeners) {
    try { listener(approvalId); } catch (e) { logger.warn(`[approval] listener failed: ${(e as Error).message}`); }
  }
}

const notifySettled = (approvalId: string): void => notifyListeners(settledListeners, approvalId);

let instance: ApprovalManager | null = null;
export function getApprovalManager(): ApprovalManager {
  if (!instance) instance = new ApprovalManager();
  return instance;
}
