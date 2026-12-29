// Approvals: a call an unattended run (cron / delegated / api) could not make
// without the user's yes. The run does not pause: the gate parks the call here
// (src/tool-execution/deferred-call.ts) and finishes what it can without it.
// The item waits, with no expiry, until the user answers. Approve runs that
// exact call once, then, through the normal pipeline (the caller supplies the
// runner: src/tool-execution/approved-call.ts behind src/routes/inbox.ts) and
// reports the outcome as a new item; Decline runs nothing and closes it.
//
// What the user approves is what the body shows, so the body names the job,
// the tool, the arguments that say what it does to whom, and why it needed
// them; the call that runs is the stored record, never anything a client sent.

import { createHash } from "node:crypto";
import { withoutEvidence } from "../memory/evidence-args.js";
import { currentProcessIncarnation } from "../persistence/process-incarnation.js";
import { withoutHidden } from "../hidden-on-cards.js";
import { redactString } from "../ops/redactor.js";
import { inboxStore, postToInbox } from "./index.js";
import { clip, peerAskedSentence } from "./producers.js";
import { boundAgentLabel } from "../session/agent-binding.js";
import { readAskRecords } from "../tool-execution/standing-asks.js";
import { floorLinesOf } from "../tool-execution/owner-yes.js";
import { shownText } from "../tool-execution/card-words.js";
import type { DeferredCallRecord, InboxAction, InboxItem, InboxLink, InboxResolution, StoredInboxItem } from "./types.js";

export const APPROVAL_ACTIONS: InboxAction[] = [{ id: "approve", label: "Approve" }, { id: "decline", label: "Decline" }];

const ARG_CHARS = 300;
/** The most of why a call waits that its item shows. */
export const REASON_CHARS = 600;
const RESULT_LINES = 8;
const RESULT_CHARS = 600;

// The arguments that say what a call does and to whom, in reading order.
const NAMED_ARGS: ReadonlyArray<readonly [string, string]> = [
  ["command", "Command"], ["path", "Path"], ["paths", "Paths"], ["url", "URL"],
  ["to", "To"], ["cc", "Cc"], ["bcc", "Bcc"], ["recipients", "Recipients"], ["chat_id", "Chat"],
];

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function argText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map((v) => (typeof v === "string" ? v : stableJson(v))).join(", ");
  return stableJson(value);
}

// The text a message or post carries, shown as the person will read it, line
// breaks kept: printed as code it reads "Hey babe,\n\nJust wanted…".
const MESSAGE_ARGS: ReadonlyArray<readonly [string, string]> = [["body", "Message"], ["text", "Message"], ["message", "Message"]];
const MESSAGE_CHARS = 1500;

function messageLines(label: string, value: string): string[] {
  const text = redactString(value.replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim()).redacted;
  return ["", `${label}:`, text.length > MESSAGE_CHARS ? `${text.slice(0, MESSAGE_CHARS - 1)}…` : text, ""];
}

/** An argument on one line: redacted, then clipped, since a secret the clip cut
 *  short would no longer match its pattern. */
function argLine(value: unknown): string {
  return clip(redactString(clip(argText(value), Infinity)).redacted, ARG_CHARS);
}

/** One line per argument a person needs to see, the subject, the message as
 *  it will read, then the rest; redacted, clipped. */
export function describeDeferredArgs(args: Record<string, unknown>): string[] {
  const message = MESSAGE_ARGS.find(([key]) => typeof args[key] === "string");
  const named = new Set([...NAMED_ARGS.map(([key]) => key), "subject", ...(message ? [message[0]] : [])]);
  const lines = NAMED_ARGS.filter(([key]) => args[key] !== undefined).map(([key, label]) => `${label}: ${argLine(args[key])}`);
  if (typeof args.subject === "string") lines.push(`Subject: ${argLine(args.subject)}`);
  if (message) lines.push(...messageLines(message[1], args[message[0]] as string));
  const rest = Object.fromEntries(Object.entries(args).filter(([key]) => !named.has(key)));
  if (Object.keys(rest).length > 0) lines.push(`Other arguments: ${argLine(rest)}`);
  return lines;
}

/** One item per job and exact call: a job, scheduled or a personal agent's,
 *  parks the same call on every run, so its key is the job, not the run. A
 *  memory save quoting other words is the same call. */
function approvalKey(call: DeferredCallRecord): string {
  const fingerprint = createHash("sha256").update(`${call.toolName}\n${stableJson(withoutEvidence(call.toolName, call.args))}`).digest("hex").slice(0, 16);
  const scope = call.cronJobId ? `cron:${call.cronJobId}` : call.agentJob ? `agent-job:${call.agentJob}` : call.opId ?? call.sessionId ?? call.callContext;
  return `approval:${scope}:${fingerprint}`;
}

function linkOf(call: DeferredCallRecord): InboxLink {
  return { ...(call.sessionId ? { sessionId: call.sessionId } : {}), ...(call.opId ? { opId: call.opId } : {}) };
}

/** What Approve does, in the item's last line: it runs the call once, now,
 *  and for a vault-secret send also remembers each key at its site (the gate
 *  keeps the pair on the user's yes, secret-destination-gate.ts). The item
 *  carries which it is (`grant`); every other approval keeps the plain line. */
function approveSentence(call: DeferredCallRecord): string {
  const pairs = call.grant?.kind === "secret-destination" ? call.grant.pairs : [];
  if (pairs.length === 0) return "Approve runs this exact call once, now. Decline skips it.";
  const remembered = pairs.map((p) => `${p.name} may go to ${p.destination}`).join(", and that ");
  return `Approve runs this exact call once, now, and remembers that ${remembered} (Settings → Secrets lists it). Decline skips it and remembers nothing.`;
}

/** The session whose pasted passwords the item must not show (hidden-on-cards.ts). */
const hiddenIn = (call: DeferredCallRecord): string => call.sessionId || "default";

/** What the user approves, as the item shows it: whose request it is when a
 *  peer asked, the fixed sentence of each floor reason (first, so no length of
 *  argument or reason cuts one off), the tool, the arguments that say what it does to whom, why it
 *  needed them, and what Approve does. */
function approvalBody(parked: DeferredCallRecord, edited: boolean, notYet?: string): string {
  // Before anything is clipped: a clip could leave a piece nothing would find.
  const call = withoutHidden(hiddenIn(parked), parked);
  const floors = floorLinesOf(readAskRecords(call.asks) ?? []);
  return shownText([
    ...(call.askedBy ? [peerAskedSentence(call.askedBy), ""] : []),
    ...(floors.length > 0 ? [...floors, ""] : []),
    ...(notYet ? [`You approved this and it has not run yet. ${notYet}`, ""] : []),
    `Tool: ${call.toolName}`,
    ...describeDeferredArgs(withoutEvidence(call.toolName, call.args)),
    ...(call.fileText ? [call.fileText] : []),
    ...(edited ? ["", "You changed this draft. Approve runs it as it reads now."] : []),
    "",
    `Why it needs you: ${redactString(clip(call.reason, REASON_CHARS)).redacted}`,
    "",
    approveSentence(call),
  ].join("\n"));
}

/** Park a call for the user's yes. Returns the item, or null when the inbox
 *  could not record it (the gate then refuses as it did before parking).
 *  `notYet`: they said yes, and it could not run just then; it goes back
 *  saying when to try again, without ringing the phone they may have in hand. */
export function inboxApprovalRequest(parked: DeferredCallRecord, notYet?: string): InboxItem | null {
  // Kept without it, since the result item names the run too, after a restart as well.
  const call = { ...parked, jobLabel: withoutHidden(hiddenIn(parked), parked.jobLabel) };
  // A personal agent's draft leads with the agent and the job it came from
  // ("Steve · Email"), the name every screen shows; any other run is named by
  // what it was doing.
  const agent = boundAgentLabel(call.sessionId);
  const who = agent ? [agent.name, agent.job].filter(Boolean).join(" · ") : call.jobLabel;
  return postToInbox({
    kind: "approval",
    title: `${who} wants to run ${call.toolName}`,
    body: approvalBody(call, false, notYet),
    needsYou: true,
    ...(notYet ? { quiet: true } : {}),
    key: approvalKey(call),
    link: linkOf(call),
    actions: APPROVAL_ACTIONS,
    deferredCall: call,
  });
}

export interface ApprovedCallOutcome {
  /** The tool result's status (ok, error, blocked, declined, timeout, running). */
  status: string;
  /** The result text as the user reads it: no status header, no model guidance. */
  text: string;
  /** The item the call waits in now: it asked for more than this one showed. */
  waitsIn?: string;
  /** It was refused for want of a person and waits nowhere: why it asks. */
  stillAsks?: string;
  /** It did not run for a reason that is over soon, and when to try again. */
  tryLater?: string;
}

const OUTCOME_PHRASE: Record<string, string> = {
  ok: "ran", running: "started", blocked: "was blocked", declined: "was declined", timeout: "timed out",
};

/** The key of the item that says how an approved call went. */
export const resultKey = (itemId: string): string => `approval-result:${itemId}`;

export function postApprovedResult(item: StoredInboxItem, title: string, detail: string, failed: boolean): InboxItem | null {
  const call = item.deferredCall as DeferredCallRecord;
  return postToInbox({
    kind: "job",
    title,
    body: `${call.jobLabel} wanted ${call.toolName}; you approved it.\n\n${redactString(detail).redacted}`,
    needsYou: failed,
    key: resultKey(item.id),
    link: linkOf(call),
  });
}

export type InboxActResult =
  | { ok: true; resolution: InboxResolution; outcome?: string; resultId?: string; error?: string; /** The call did not run: `resultId` asks for the rest. */ waits?: true }
  | { ok: false; refused: "missing" | "not-approval" | "answered" | "changed" | "not-shown" };

/** Why an answer was refused, as the user reads it (the HTTP route's error
 *  body, the phone's error frame). */
export const INBOX_REFUSAL_TEXT: Record<Extract<InboxActResult, { ok: false }>["refused"], string> = {
  missing: "No such inbox item",
  "not-approval": "That item is not waiting for an approval",
  answered: "That approval was already answered",
  changed: "What this asks has changed since you opened it, so your answer was not used. Read the new one and answer that.",
  "not-shown": "This copy leaves out a reason you are being asked, so Approve can't count here. Answer the card in the chat; it is still waiting.",
};

export function declineInboxItem(id: string): InboxActResult {
  const claim = inboxStore().claimApproval(id, "declined");
  return claim.kind === "claimed" ? { ok: true, resolution: "declined" } : { ok: false, refused: claim.kind };
}

export interface ApproveDeps {
  /** Whether a tool by this name can still be dispatched. */
  hasTool: (name: string) => boolean;
  /** Dispatch the stored call once, through every gate, under the user's yes
   *  to `shown`, the item as they read it. */
  run: (call: DeferredCallRecord, itemId: string, shown: string) => Promise<ApprovedCallOutcome>;
  /** Called once the item is answered, before anything runs. */
  onAnswered?: () => void;
}

/**
 * Approve: claim the item (the store's claim is the only guard against a
 * double click, so the call runs at most once), then run it and report.
 */
export async function approveInboxItem(id: string, deps: ApproveDeps): Promise<InboxActResult> {
  const store = inboxStore();
  const pending = store.get(id)?.deferredCall;
  const runnable = pending ? deps.hasTool(pending.toolName) : false;
  const claim = runnable ? store.claimApproval(id, "approved", currentProcessIncarnation()) : store.claimApproval(id, "failed");
  if (claim.kind !== "claimed") return { ok: false, refused: claim.kind };
  deps.onAnswered?.();
  const call = claim.item.deferredCall;
  if (!call) return { ok: false, refused: "not-approval" };
  if (!runnable) {
    const error = `There is no tool named "${call.toolName}" any more (it was renamed or removed), so nothing ran.`;
    const posted = postApprovedResult(claim.item, `Your approved ${call.toolName} call could not run`, error, true);
    return { ok: true, resolution: "failed", error, ...(posted ? { resultId: posted.id } : {}) };
  }
  const answer = await runApproved(claim.item, call, deps);
  // Only now: one that never got here is reported at the next start.
  store.finishedRunning(id);
  return answer;
}

async function runApproved(item: StoredInboxItem, call: DeferredCallRecord, deps: ApproveDeps): Promise<InboxActResult> {
  let outcome: ApprovedCallOutcome;
  try {
    outcome = await deps.run(call, item.id, item.body);
  } catch (e) {
    outcome = { status: "error", text: `The call could not be dispatched: ${(e as Error).message}` };
  }
  // An item never closes on a call that neither ran nor waits: whatever still
  // needs a yes is put to the person again.
  const again = outcome.waitsIn
    ?? (outcome.stillAsks !== undefined ? inboxApprovalRequest({ ...call, reason: outcome.stillAsks })?.id
      : outcome.tryLater !== undefined ? inboxApprovalRequest(call, outcome.tryLater)?.id : undefined);
  if (again) return { ok: true, resolution: "approved", outcome: outcome.status, resultId: again, waits: true };
  const detail = outcome.text.split("\n").slice(0, RESULT_LINES).join("\n").slice(0, RESULT_CHARS).trim() || "(no output)";
  const ran = outcome.status === "ok" || outcome.status === "running";
  const posted = postApprovedResult(item, `Your approved ${call.toolName} call ${OUTCOME_PHRASE[outcome.status] ?? "failed"}`, detail, !ran);
  return { ok: true, resolution: "approved", outcome: outcome.status, ...(posted ? { resultId: posted.id } : {}) };
}

// ── Changing a draft before approving it ──
//
// A personal agent's parked call is a draft: the user may change what it says
// before saying yes. Only what the call already carries can be changed, each
// argument keeping its kind (text stays text, a list of text stays one), so an
// edit cannot turn a draft into a different call. What runs is still the
// stored record: the edit replaces its arguments here, on the server, and
// every gate judges the edited call when it runs.

const kindOf = (value: unknown): string =>
  Array.isArray(value) ? `list of ${[...new Set(value.map(kindOf))].sort().join(" and ") || "nothing"}` : value === null ? "empty" : typeof value;

/** Why this edit is refused, or undefined. An emptied list keeps its kind. */
function editRefusal(original: Record<string, unknown>, edit: Record<string, unknown>): string | undefined {
  for (const [key, value] of Object.entries(edit)) {
    if (key.startsWith("_") || !(key in original)) return `"${key}" is not one of this draft's arguments`;
    const [was, now] = [kindOf(original[key]), kindOf(value)];
    const emptied = Array.isArray(value) && value.length === 0 && Array.isArray(original[key]);
    if (was !== now && !emptied) return `"${key}" is ${was} and must stay that`;
  }
  return undefined;
}

type OpenDraft = StoredInboxItem & { deferredCall: DeferredCallRecord };

export type DraftResult =
  | { ok: true; item: InboxItem; toolName: string; args: Record<string, unknown>; edited: boolean }
  | { ok: false; status: 400 | 404; error: string };

const NOT_A_DRAFT: DraftResult = { ok: false, status: 404, error: "That item is not an agent's draft waiting for you" };

function isOpenDraft(item: StoredInboxItem | undefined): item is OpenDraft {
  return !!item && item.kind === "approval" && !!item.deferredCall && !!item.from
    && item.needsYou && item.resolvedAt === undefined && item.dismissedAt === undefined;
}

function draftView(item: OpenDraft): DraftResult {
  const { key: _key, dismissedAt: _dismissed, deferredCall: call, editedFrom, replacedBy: _replaced, runningIn: _running, liveApprovalId: _live, appChatRequest: _app, ...view } = item;
  return { ok: true, item: view, toolName: call.toolName, args: call.args, edited: editedFrom !== undefined };
}

/** A personal agent's open draft, for the user to read and change: the tool
 *  and the arguments the call would run with. Never for any other parked
 *  call, and never for an agent (the route is the user's). */
export function draftOf(id: string): DraftResult {
  const item = inboxStore().get(id);
  return isOpenDraft(item) ? draftView(item) : NOT_A_DRAFT;
}

/** Change an open draft's arguments. The edited draft has an id of its own
 *  (store.ts), so an answer from a screen still showing the old words runs
 *  nothing. It is re-keyed to the edited call,
 *  so the same call parked again by a later run is a new draft, not this one.
 *  The arguments the run parked are kept beside it (`editedFrom`). */
export function editApprovalDraft(id: string, edit: unknown): DraftResult {
  if (!edit || typeof edit !== "object" || Array.isArray(edit)) return { ok: false, status: 400, error: "the edit is a set of arguments" };
  if (!isOpenDraft(inboxStore().get(id))) return NOT_A_DRAFT;
  let refusal: string | undefined;
  const changed = inboxStore().editDraft(id, (item) => {
    if (!item.from) return null;
    refusal = editRefusal(item.deferredCall.args, edit as Record<string, unknown>);
    if (refusal) return null;
    const { fileText, ...parked } = item.deferredCall;
    const args = { ...parked.args, ...(edit as Record<string, unknown>) };
    // Another file's text is read, and asked about, when the draft runs.
    const call: DeferredCallRecord = { ...parked, args, ...(fileText && args.body_file === parked.args.body_file ? { fileText } : {}) };
    return { call, body: approvalBody(call, true), key: approvalKey(call) };
  });
  if (refusal) return { ok: false, status: 400, error: refusal };
  return changed && isOpenDraft(changed) ? draftView(changed) : NOT_A_DRAFT;
}
