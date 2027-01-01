// The user inbox item model: what the app needs to tell the person using it.
//
// `InboxItem` is the view every client sees (bell, WS frames, phone). The
// stored record adds fields that never leave the server: the producer's
// dedupe key, the soft-dismiss stamp, and for a call an unattended run parked
// for the user's yes (kind "approval") the full call record that Approve
// runs. Keeping the call record server-side means a client can neither forge
// nor alter what runs.

import type { Role } from "../rbac.js";
import type { CallContext } from "../tool-execution/context.js";
import type { AskRecord } from "../tool-execution/owner-yes.js";
import type { PublishPlace } from "../publish-review/change-set-types.js";

/** "notice": a one-time notice worth keeping (a default the app changed under
 *  the user), posted by `src/user-notice.ts`. The bell's tab-local "app-error"
 *  items are never stored or sent, so they are not a kind here; the phone's
 *  contract (agentxos `inbox.ts`) carries exactly these. */
export const INBOX_KINDS = ["agent-message", "job", "update", "approval", "notice"] as const;
export type InboxKind = (typeof INBOX_KINDS)[number];

export interface InboxLink {
  sessionId?: string;
  opId?: string;
  /** "agent-message": the escalating agent's template id. "job": the
   *  spawned agent's run id (AgentRun.id). */
  agentId?: string;
  issueId?: string;
  /** "job": where the run's result opens — a built app's URL, a document it
   *  created (a /files/ path), a scheduled job's latest report page. The bell
   *  renders it as the item's Open link. */
  url?: string;
}

export interface InboxAction {
  id: string;
  label: string;
}

/** The personal agent an item is from (agents/personal.ts): a draft waiting
 *  for approval, a finished job, a note. Set by `postToInbox` from the session
 *  the item belongs to, never by a client. Every screen shows the name and
 *  icon, and the inbox can be filtered by `agentId`. */
export interface InboxFrom {
  agentId: string;
  name: string;
  icon?: string;
  /** The job the item is about, when it came from one job's run. */
  job?: string;
}

/** How the user rated an item they can rate (a mail-watch alert): "unrated"
 *  until they say whether it was worth telling them (agentxos `inbox.ts`). */
export type InboxFeedback = "unrated" | "useful" | "not-useful";

/** How the user answered an "approval" item. "failed": they said yes, but the
 *  call could no longer be run (its tool is gone). */
export type InboxResolution = "approved" | "declined" | "failed";

export interface InboxItem {
  id: string;
  kind: InboxKind;
  title: string;
  body: string;
  /** Epoch ms. */
  createdAt: number;
  /** Epoch ms of the last producer update to a deduped item. */
  updatedAt?: number;
  readAt?: number;
  resolvedAt?: number;
  resolution?: InboxResolution;
  /** Pinned until resolved or dismissed; never pruned by age or the cap. */
  needsYou: boolean;
  link?: InboxLink;
  actions?: InboxAction[];
  /** Present when the user can rate the item; its current rating. */
  feedback?: InboxFeedback;
  /** Present when the item is from one of the user's personal agents. */
  from?: InboxFrom;
}

/** What an Approve keeps beyond running the call once, so the item can say
 *  so. "secret-destination": the user's yes to a parked vault-secret send is
 *  remembered for each pair (secret-destination-gate.ts persists it), so the
 *  key may go to that site from then on. Absent: the call runs once, and
 *  nothing else changes. */
export type DeferredGrant = {
  kind: "secret-destination";
  pairs: Array<{ name: string; destination: string }>;
};

/** A tool call an unattended run parked because it needed a person: enough to
 *  run that exact call later, as the run would have, through the normal
 *  gates. `args` excludes the dispatcher's `_`-prefixed internal keys. */
export interface DeferredCallRecord {
  toolName: string;
  args: Record<string, unknown>;
  callContext: CallContext;
  reason: string;
  /** Every reason the call waits for a person, by kind. Absent on a draft saved
   *  before they were kept, or whose gate could not name them all: no change of
   *  settings closes that one (agents/freed-drafts.ts). */
  asks?: AskRecord[];
  /** What the file the call sends held when it was parked, as the person reads
   *  it (tools/http-body-file.ts heldBodyShown). */
  fileText?: string;
  /** What the run was, in words: the op's task or the cron job's name, or
   *  for a run a peer asked for, the peer (tool-execution/deferred-call.ts). */
  jobLabel: string;
  /** The peer this machine serves that asked for the run, by its label
   *  (tool-execution/who-asked.ts peerAsker): the item says so first. */
  askedBy?: string;
  /** The role the run dispatched as, so RBAC judges the approved call as the
   *  agent that made it, never as the user who said yes. */
  callerRole?: Role;
  /** The scheduled job, when the run was one: its deferrals dedupe across runs. */
  cronJobId?: string;
  /** The personal agent and the job of its the run was for: every run of the
   *  job has a session and an operation of its own. */
  agentJob?: string;
  /** The profile the run had of its own, not the user's general one, and whose
   *  job set it (tool-execution/approved-call.ts judges the call under it). */
  pin?: import("../autonomy/profile-store.js").ProfilePin;
  sessionId?: string;
  /** The folder the run's relative paths and shell anchored to when it parked
   *  the call (workspace/paths.ts session work root). The run has ended by the
   *  time the user answers and its root is gone, so the approved call is run
   *  with this one installed: "../notes.md" names the file the run meant. */
  workRoot?: string;
  opId?: string;
  runId?: string;
  /** What the Approve keeps beyond this one run, from the gate that parked it. */
  grant?: DeferredGrant;
}

/** One finding a publish shipped with, until its fix is out everywhere it went. */
export interface PublishFollowUpFinding {
  severity: string;
  location: string;
  problem: string;
  fix: string;
  /** Where the code with the problem went out and its fix has not. */
  out: PublishPlace[];
  /** The commit a review found it fixed in. */
  fixedAt?: string;
  closed?: true;
}

/** What a publish left to do (publish-follow-ups.ts). */
export interface PublishFollowUpRecord {
  repoRoot: string;
  /** What was published, in words. */
  summary: string;
  /** The commit the repository was at when it shipped; null when unknown. */
  foundAt: string | null;
  findings: PublishFollowUpFinding[];
}

export interface StoredInboxItem extends InboxItem {
  key?: string;
  dismissedAt?: number;
  deferredCall?: DeferredCallRecord;
  /** For a parked call the user changed before answering it (approvals.ts
   *  editApprovalDraft): the arguments the run parked. Kept once, never leaves
   *  the server, and tells the approval record the yes was to an edited draft. */
  editedFrom?: Record<string, unknown>;
  /** The item that took this one's place when what it asks changed (store.ts
   *  newVersion). An answer to this one is not an answer to that. */
  replacedBy?: string;
  /** While an approved call runs: the process running it (its incarnation,
   *  persistence/process-incarnation.ts), so one that ended before the call
   *  reported is noticed at the next start (interrupted.ts). Never leaves the
   *  server. */
  runningIn?: string;
  /** For a copy of a chat's live approval card (live-approval.ts): the card
   *  it answers. Never leaves the server, like `deferredCall`. */
  liveApprovalId?: string;
  /** For an app asking to talk to the user's agents (app-chat-approval.ts):
   *  the app the answer is for. Never leaves the server, like `deferredCall`. */
  appChatRequest?: { appId: string };
  /** For what a publish left to do. Never leaves the server; an item from before it
   *  was kept has none, and only the user closes that one. */
  publishFollowUps?: PublishFollowUpRecord;
}

export interface InboxInput {
  kind: InboxKind;
  title: string;
  body: string;
  needsYou: boolean;
  link?: InboxLink;
  actions?: InboxAction[];
  /** Stable producer key: a repeat with the same key updates the item. */
  key?: string;
  deferredCall?: DeferredCallRecord;
  liveApprovalId?: string;
  appChatRequest?: { appId: string };
  publishFollowUps?: PublishFollowUpRecord;
  /** Offer the user a rating ("unrated" to start). */
  feedback?: InboxFeedback;
  /** The personal agent the item is from. `postToInbox` fills it from the
   *  item's session when the producer leaves it out. */
  from?: InboxFrom;
  /** Ring the phone even inside the user's quiet hours (a travel change).
   *  Not stored: it rides the `inbox:posted` event to src/phone-push/. */
  ringThroughQuietHours?: boolean;
  /** Never ring the phone: the item answers something the user just did there.
   *  Not stored either. */
  quiet?: boolean;
}

export interface InboxCounts {
  unread: number;
  needsYou: number;
}

/** Bare UI control frames over chat-ws broadcastAll (not ServerEvents; same
 *  family as settings_changed / learning_changed). `inbox_item` carries a new
 *  or changed item; `inbox_changed` tells every tab to refetch after a user
 *  action in any tab (or on any device). Both reach the phone through the
 *  broker chat bridge, so their shape is the phone contract (agentxos
 *  `inbox.ts`; `src/broker-transport/inbox-contract.test.ts`): `item` on
 *  `inbox_changed` is the item's new state when one visible item is concerned,
 *  so the phone applies the change without asking for the list again. */
export type InboxFrame =
  | ({ type: "inbox_item"; item: InboxItem; created: boolean } & InboxCounts)
  | ({ type: "inbox_changed"; action: "read" | "read_all" | "dismiss" | "resolve" | "approve" | "decline"; id?: string; item?: InboxItem } & InboxCounts);
