import type { ToolResultStatus, AgentTurn } from "../types.js";
import type { InjectQueuedEvent, SendNowResultEvent } from "../broker-transport/vendor/chat.js";
import type { TurnFileRef } from "../broker-transport/vendor/turn-files.js";

// ── Server Types ──

/**
 * Structured chip a tool can attach to its result so the UI renders an
 * out-of-band affordance (badge + optional action button) in the agent
 * panel. The chip carries machine identifiers (op ids) the model never
 * sees in its text channel — preventing the "model parrots its host op
 * id back as a fake delegation" failure mode.
 *
 * Tools emit a chip by including `metadata.chip: ToolChip` on their
 * `ToolResult`. The executor harvests it and emits a `tool_chip`
 * `ServerEvent` alongside the normal `tool_end`. The chat dispatcher
 * forwards both to SSE/WS; the client renders the chip below the
 * matching tool card.
 */
export interface ToolChip {
  /** Discriminator. Today: "blocked-by-op". Add new kinds as new affordances. */
  kind: "blocked-by-op";
  /** Short human label rendered on the chip ("Prior op in flight"). */
  label: string;
  /** Optional one-line subtitle ("yes import them"). Truncated by UI. */
  detail?: string;
  /**
   * Op id this chip refers to. **Server-side only** — used by client to
   * wire the kill-button to the right op. The model never receives the
   * chip event; it stays in the `onEvent` channel that flows to the UI.
   */
  opId?: string;
  /** Optional action buttons. UI renders one button per entry. */
  actions?: Array<{ label: string; tool: string; args?: Record<string, unknown> }>;
}

/**
 * Structured preview of an action awaiting approval. Discriminated by `kind`
 * so the UI can render an appropriate card (diff view, command box, etc.)
 * instead of the raw `argsPreview` JSON blob. Built by the preview factories
 * in approval-manager.ts and attached to the `approval_requested` event.
 */
export type ActionPreview =
  | { kind: "file"; path: string; diff: string; lineCount: { added: number; removed: number }; truncated: boolean }
  | { kind: "shell"; cmd: string; cwd: string; explanation?: string }
  | { kind: "network"; method: string; url: string; bodyPreview: string; bodyTruncated: boolean; domain: string }
  | { kind: "money"; amount: number; currency: string; recipient: string; source: string; formatted: string }
  /** A git push / deploy / package publish / release and the fresh-context
   *  review of exactly what it would ship (tool-execution/publish-review-gate.ts).
   *  `overrideLabel` is present on a RED card: the approve button's wording. */
  | {
      kind: "publish-review";
      status: "RED" | "AMBER" | "GREEN" | "FAILED" | "UNKNOWN" | "EMPTY";
      command: string;
      summary: string;
      findings: Array<{ severity: "red" | "amber" | "yellow"; location: string; problem: string; why: string; fix: string }>;
      reason?: string;
      unknown?: Array<{ label: string; reason: string }>;
      overrideLabel?: string;
    };

/**
 * Op attribution on live envelopes. The variants below that a client must be
 * able to tie back to a specific op carry an OPTIONAL `opId`. A client holding
 * more than one in-flight op (the main chat turn plus background workers) can
 * then route a delta, a tool lifecycle event, or a terminal frame to the op
 * that produced it instead of inferring it from arrival order. Optional and
 * additive everywhere it appears: emitters that predate op attribution stay
 * valid, and consumers must fall back to their single-op behavior when it is
 * absent.
 */
/**
 * Position of a text frame in its turn's ordered timeline, stamped by the one
 * broadcaster (chat-ws/manager.ts) onto both text lanes. Only the text lanes
 * carry it: every other event class already has an identity a duplicate
 * delivery can be recognized by (toolCallId, approvalId, the error's own text,
 * `done` being terminal), so re-delivering one is a no-op — while a duplicate
 * `stream` delta appends twice and silently corrupts the reply. Absent on
 * frames a replay synthesizes, which are bracketed by a wipe and authoritative
 * by position. See ActiveChat.textSeq (chat-ws/state.ts).
 */
export interface TextFrameSeq { seq?: number }

export type ServerEvent =
  /** `boundary` (optional, replay-only) marks that a tool ran immediately
   *  before this delta. Live turns never carry it — the client marks the
   *  boundary itself from the interleaved tool_start/tool_end events. On a
   *  replay (replay.ts sends the turn back as wipe + ordered run deltas,
   *  with the buffered tool events following AFTER the text) the stamp is
   *  the only way the client's block timeline can rebuild where the text
   *  was split. Additive: clients/bridges that don't know it ignore it.
   *  `fromApp`: a line the app wrote into the reply (why it stopped), not the
   *  model's words, so it is shown and never saved as them.
   *  `stopLine`: such a line that says why the turn stopped, which the `stopped`
   *  event right after it says too. The chat page draws that notice, live and
   *  reopened, and so not this line; a reader with no notice (the phone, voice,
   *  a messaging channel) shows or speaks the line. Always a frame of its own. */
  | ({ type: "stream"; delta: string; boundary?: true; fromApp?: true; stopLine?: true; opId?: string } & TextFrameSeq)
  /** Adapter-initiated stream replacement (tool-call-from-text extraction
   *  in openai-compat). Client swaps the bubble's text with `text` instead
   *  of appending. `delta` is omitted on this variant. Replay also uses it
   *  with text:"" as the wipe frame before re-sending the run deltas. */
  // `repair` (optional, additive): the chat's own cleaning pass over a reply that
  // closes, at an error, a stop or the turn's end; a reader that isn't the chat repairs
  // its own text instead (run-chat-turn/reply-text.ts).
  // `shown` (optional, additive): the same reply with the error lines the page
  // draws into it, when it has any; `text` is for everyone who draws none.
  // `sinceError` (optional): the part of it after the last error or stop, as sent. A
  // phone ends a reply there and opens another, so that part is what it holds (with
  // the paragraph breaks its blocks no longer show, where a repair joins them):
  // broadcast.ts sends it to the clients as `text`.
  | ({ type: "stream"; replace: true; text: string; repair?: true; shown?: string; sinceError?: string; opId?: string } & TextFrameSeq)
  /** Model-native chain-of-thought, normalized across providers (Grok/
   *  DeepSeek `reasoning`, Anthropic thinking blocks). Streamed live to a
   *  collapsible "Thinking" affordance rendered at its position in the turn's
   *  block timeline — never appended to message body and never persisted, so
   *  the reasoning stays out of chat history. Silent for models that don't
   *  emit reasoning; the tool-lifecycle events carry visibility for those.
   *  Clients that don't handle it ignore it. `boundary` as on stream deltas. */
  | ({ type: "reasoning"; delta: string; boundary?: true; opId?: string } & TextFrameSeq)
  /** Wipe/replace frame for the reasoning lane (replay.ts) — same
   *  duplication class as the stream lane's `replace`: replaying raw deltas
   *  onto a client that already holds the Thinking text double-counts it,
   *  so replay wipes the lane first (text:"") and re-sends the accumulated
   *  runs as ordered deltas. `delta` is omitted here. */
  | ({ type: "reasoning"; replace: true; text: string; opId?: string } & TextFrameSeq)
  | { type: "tool_start"; toolName: string; toolCallId?: string; args: unknown; riskLevel?: "low" | "medium" | "high"; context?: string; requiresApproval?: boolean; opId?: string; /** Epoch ms the call started. */ startedAt?: number }
  | { type: "tool_progress"; toolName: string; toolCallId?: string; message: string; opId?: string; /** A shell command's output so far, its last lines (scrubbed): the card's live output. */ output?: string }
  /** `metadata` is the tool result's envelope metadata (layer/recovery/userHint,
   *  …) so the UI can key affordances off the blocking layer — e.g. the
   *  declassify-and-retry action on a data-lineage/tainted-shell block.
   *  `media` names the file a media result produced (its name under the
   *  `/images/` or `/videos/` route; tool-message-carry.ts `mediaRefOf`), so the
   *  chat's inline preview reads it instead of scanning the text for a path. */
  | { type: "tool_end"; toolName: string; toolCallId?: string; result: string; allowed: boolean; status?: ToolResultStatus; metadata?: Record<string, unknown>; media?: { kind: "image" | "video" | "file"; name: string }; opId?: string }
  // Internal onEvent-channel signal: the running per-op token total, relayed
  // from a canonical turn_committed's usage by the agent-runner so a caller's
  // onEvent closure (e.g. the agent-run driver in handler-events.ts) can key it
  // to its agentId and broadcast an `agent-update`. Never emitted onto the WS
  // as a "usage" type — the driver converts it to the existing agent-update
  // broadcast. Additive/optional; consumers that don't handle it ignore it.
  | { type: "usage"; totalTokens: number }
  // `files`: the workspace files the reply names, resolved once here
  // (workspace/named-files.ts) so a device draws them instead of guessing.
  | { type: "done"; usage: AgentTurn["usage"]; opId?: string; files?: TurnFileRef[] }
  // Out-of-band notice that the turn stopped early (middleware abort,
  // wall-clock ceiling, stale evidence, loop detection, etc.). The UI
  // renders this as a small inline note BELOW the message, NOT as
  // appended message body — keeps technical jargon out of chat content
  // and out of persisted message history. `reason` is the user-friendly
  // one-liner; `debug` is the original technical text for diagnostics.
  | { type: "stopped"; reason: string; debug?: string; firedBy?: string; opId?: string }
  // `code` (optional, additive): the machine's code, when `message` is written
  // for a person and does not start with it (canonical-loop/public/shown-error.ts).
  // `othersMessage` (optional, additive): what anyone but the owner is shown
  // in place of `message`, which names the owner's servers and addresses.
  | { type: "error"; message: string; code?: string; othersMessage?: string; opId?: string }
  // `modelProvider` (optional, additive) names the model provider a requested
  // key is for; the card then tells the user the agent needs no such key for
  // its own work (src/providers/model-provider-keys.ts).
  | { type: "secret_request"; name: string; service?: string; reason: string; url?: string; modelProvider?: string }
  | { type: "secrets_request"; secrets: Array<{ name: string; service?: string; reason: string; url?: string; modelProvider?: string }> }
  // A service's sign-in button for the user to press (integrations/sign-in-offer.ts).
  | { type: "sign_in_request"; id: string; name: string; reason: string; options: Array<{ id: string; label: string; checked: boolean }>; accounts: string[] }
  // `expiresAt` (optional, additive) is the ABSOLUTE epoch-ms instant this ask
  // auto-DENIES at — requestedAt + APPROVAL_TIMEOUT_MS, the same value the
  // manager arms its timeout on, so a rendered clock and the actual denial
  // cannot disagree. Sent because a client CANNOT date the ask from its own
  // first paint: an ask for a session the user isn't viewing is never painted,
  // and the live-bubble repaint runs inside requestAnimationFrame, which the
  // browser pauses while the window is hidden/minimized/occluded — a
  // paint-dated clock then overstates the window by however long the frame was
  // deferred, up to the whole budget (measured: a card reading "4:00 left" at
  // the instant the server auto-denied). Deliberately NOT "now + the budget":
  // a crash-recovered re-ask inherits its ORIGINAL window (approval-manager
  // reconcileRecoveredAsk), and this carries that earlier deadline unchanged.
  // Omitted by emitters that don't know it — consumers must treat absence as
  // "no deadline known" and show no countdown rather than inventing one.
  | { type: "approval_requested"; approvalId: string; toolName: string; toolCallId?: string; context: string; argsPreview: string; preview?: ActionPreview; expiresAt?: number; rememberable?: boolean;
      /** A choice the card offers beside Approve, as its checkbox's label ("Always trust thrivemetrics.com
       *  for Invo"); ticked and approved, it reaches the asker as `offerTaken`. Replaces "Always for this session". */
      offer?: string;
      /** The question for a surface that holds one line (a call, Handler mode's orb), present when a reason
       *  stands that only a person shown it can answer; "" when it is too long for one (card-words.ts). */
      spoken?: string }
  | { type: "approval_timeout"; approvalId: string; toolName: string; toolCallId?: string }
  // Files deleted to the trash WITHOUT a card, because this request created
  // them and the user did not name them (tool-execution/unnamed-delete-gate.ts).
  // The chat shows them with an Undo; `files` are absolute original paths.
  | { type: "delete_notice"; files: string[]; toolCallIds: string[] }
  // A call in request `opId` of session `sessionId` changed these files, and their bytes from before
  // are kept (tool-execution/capture-rollback.ts). The chat gathers a request's
  // calls into one line with an Undo that rewinds them (POST /api/rollback/rewind).
  // `final`: those of the files deleted for good, with no copy kept (a
  // credential file the user named), so the notice says Undo cannot bring them back.
  | { type: "file_changes"; sessionId: string; opId: string; files: string[]; final?: string[] }
  // A publish ran with pre-publish review findings (tool-execution/
  // publish-review-gate.ts announcePublishReview). The chat keeps them under
  // the reply, so the user has them whether or not the model repeats them.
  /** The agent offers to continue this chat's coding work in Code mode
   *  (tools/code-handoff-tool.ts): a button that forks a code session on
   *  `folder`, starting from the brief at `brief` (relative to it). */
  | { type: "code_handoff"; toolCallId: string; folder: string; brief: string }
  /** The agent asks the user to edit the mockup `app` by hand
   *  (tools/app-tools/mockup-editor-tool.ts): the desktop opens it in the
   *  Preview tab in edit mode (public/js/mockup-editor.js). */
  | { type: "mockup_edit_request"; toolCallId: string; app: string }
  | { type: "review_notice"; toolCallId: string; status: "RED" | "AMBER" | "GREEN"; summary: string; findings: Array<{ severity: "red" | "amber" | "yellow"; location: string; problem: string; fix: string }> }
  // The post-turn review fork proposed a learned procedure from this session
  // (protocols/learned-review-drafting.ts). The chat shows "Learned a
  // workflow" with Keep (activate versionId) and Discard (reject when
  // canReject, otherwise dismiss) against POST /api/memory/learning/:id/action.
  // Arrives after the turn it concerns, never inside one.
  | { type: "learning_notice"; id: string; versionId: string; name: string; description: string; refinement: boolean; canReject: boolean; expectedActiveVersionId: string | null }
  // `reason` (optional, additive) says WHY an approved:false settle happened —
  // "declined" = the user clicked Deny; "timeout" = nobody answered;
  // "superseded" = the user replied in chat instead of clicking, so the card
  // was dismissed and NOTHING ran (the UI must not render it as a Deny).
  // Mirrors ApprovalDenyReason in approval-manager.ts — that union is the
  // source of truth; inlined here (not imported) to keep this contract file
  // dependency-free. Omitted/undefined on approved:true and on events from
  // older emitters — consumers must fall back to their pre-reason behavior.
  | { type: "approval_resolved"; approvalId: string; toolName: string; approved: boolean; reason?: "declined" | "timeout" | "superseded" }
  | { type: "context_status"; percentage: number; level: string; usedTokens: number; maxTokens: number; compacted: boolean }
  | { type: "visual"; kind: "emoji" | "text" | "shape" | "mood"; value: string; durationMs: number }
  // `parentOpId` (optional) carries spawn lineage: the id of the op whose agent
  // submitted this one (Op.parentOpId). The agents panel uses it to nest a
  // spawned op under its spawner. Absent when the spawner couldn't be identified
  // at submit time or on pre-lineage ops — consumers must treat it as optional.
  //
  // `opType` (optional) carries the op's real type (Op.type: e.g. "app_build",
  // "research", "self_edit", "freeform"). The agents panel keys the per-card
  // icon off it so distinct agent types get distinct glyphs instead of all
  // showing the hardcoded 'coder' icon. Absent on pre-lineage/legacy events —
  // consumers must treat it as optional and fall back to a generic icon.
  | { type: "bg_op_queued"; opId: string; task: string; provider: string; lane: string; queuePosition: number; parentOpId?: string; opType?: string }
  | { type: "bg_op_queue_reordered"; opId: string; queuePosition: number }
  // `startedAt` (optional) is the op record's ISO start time, so the agents
  // panel's elapsed clock counts from the real start rather than from when the
  // event happened to arrive.
  | { type: "bg_op_started"; opId: string; task: string; provider: string; parentOpId?: string; opType?: string; startedAt?: string }
  // `totalTokens` (optional) is the running per-op token total, forwarded from
  // a turn_committed's usage. The agents panel scales a per-card token bar off
  // it. Additive/optional — absent for progress lines that don't carry usage
  // (lifecycle markers, errors) and for ops that don't emit canonical turns.
  // `model` (optional) rides on the same turn_committed relay: the model that
  // served the round, for the panel's Model column. Set-once on the client.
  // `status` (optional) moves the card to a suspended state — paused, blocked
  // (waiting on something) or stalled — and `resumable` says it can be resumed;
  // a worker that goes back to work sends bg_op_started again.
  | { type: "bg_op_progress"; opId: string; line: string; totalTokens?: number; model?: string; status?: "paused" | "blocked" | "stalled"; resumable?: boolean; retrying?: boolean }
  // `headless` (optional) marks a completion whose originating session is a
  // headless background one (the ONE predicate: chat-ws/state.ts
  // isHeadlessSession — dream-/skill-review-/eval_). Stamped server-side so
  // the browser can apply the ambient-dock update while skipping the OS toast
  // and the fallback FAILED card (chat-ws-handler-bg-ops.js) WITHOUT
  // re-deriving the prefix list client-side.
  // `partial`: the op stopped at an iteration checkpoint with its work saved
  // but unfinished (checkpoint-stop.ts; stamped by session-bridge-observer).
  // Neither completed nor failed — the card labels it "stopped (unfinished)".
  // Activity-only completions are internal checks, not requests for owner action.
  | { type: "bg_op_completed"; opId: string; status: "completed" | "partial" | "failed" | "cancelled"; summary: string; filesChanged: string[]; metadata?: Record<string, unknown>; resultUrl?: string; headless?: boolean; activityOnly?: boolean; title?: string }
  | { type: "bg_op_nudge"; opIds: string[]; text: string }
  /** A note landing on a reply after it ended: the figures check (memory/reply-notes.ts). */
  | { type: "reply_note"; note: import("../memory/reply-notes.js").ReplyNote }
  // Antivirus interference detected. Bash tool detected ≥3 powershell
  // processes killed mid-stream within 60s — the AV-behavior-shield
  // signature. UI renders as a sticky banner with a one-time message
  // pointing at the project path the user should whitelist. Emitted
  // ONCE per server uptime so we don't spam.
  | { type: "av_blocked_warning"; platform: string; projectPath: string; message: string }
  // Worker narration → main chat thread (Step 1 of JARVIS-mode roadmap).
  // The worker's own LLM text deltas, surfaced as a distinct message bubble
  // in chat (not just the sidebar progress trace) so the user sees what the
  // worker is doing in real-time, conversationally. opId scopes the bubble
  // — multiple workers each get their own bubble, identified + styled
  // separately from the main agent's stream.
  | { type: "worker_stream"; opId: string; task?: string; delta: string }
  | { type: "worker_done"; opId: string; status: "completed" | "partial" | "failed" | "cancelled"; summary?: string }
  // Canonical chat lifecycle: emitted at the START of a chat turn so the UI
  // can track the opId for reconnect. After connection drops, the client
  // sends `{type:"reconnect_op", opId}` over WS and the server replays
  // missed canonical events via `reconnectOp(opId, sinceSeq)`. Stop button →
  // `{type:"stop", sessionId}` → terminateChat aborts the turn signal →
  // opCancel.
  //
  // `supersedes` (optional, additive) is the opId this op REPLACED via turn
  // takeover — the user sent again while a turn was still live, so the new
  // turn took the session over and the named op is no longer running. The UI
  // retires the superseded op's affordances (stop button, live styling)
  // instead of leaving two turns on screen. Absent on an ordinary start and
  // on emitters that predate takeover.
  /** startedAt: when the turn began (epoch ms), for the chat's status-line clock. */
  | { type: "chat_op_started"; opId: string; supersedes?: string; startedAt?: number }
  // Pre-model prepare phase progress: the window between accepting the turn
  // and the first model token (context assembly, memory retrieval, tool
  // schema build) where the UI would otherwise show a silent spinner. `step`
  // is the human-readable stage name; `elapsedMs` (optional) is time since
  // the prepare phase began, for clients that flag a slow step.
  | { type: "prepare_progress"; step: string; elapsedMs?: number }
  // The model provider refused or dropped the request before any answer and
  // it will be re-sent at `retryAt` (epoch ms, the server's clock), `waitMs`
  // after it was decided: try `attempt` of `of`. A client counts down from
  // `waitMs` on its own clock, which need not agree with the server's. `durable: false` is the model call's own quick
  // retry; `true` is the op parked until the provider is back (the user can
  // press Stop). `reason` is the failure's category, never the provider's
  // words. A transient status line: the next content, tool call, error or
  // done supersedes it. Never changes the provider or model. `repair`: the
  // request was changed before this send because the provider refused its
  // images (made smaller, converted, or left out), in a sentence the chat
  // keeps on the reply as a notice, one per `repairId` (each repair has its
  // own; a replay of the same event carries the same one).
  | { type: "provider_retry"; attempt: number; of: number; waitMs: number; retryAt: number; reason: string; durable: boolean; repair?: string; repairId?: string; opId?: string }
  // Session-scoped notice that THIS turn is running on `provider`/`model`.
  // `rerouted` is true when the turn did not land on the provider the session
  // asked for — `requestedProvider` names what was asked for and `reason`
  // carries the one-liner why it moved (rate limit, missing credential,
  // capability gate).
  //
  // Explicitly NOT a `settings_changed` event: it describes ONE turn's
  // execution, never a persisted user preference. Consumers must render it as
  // a transient per-turn notice and must NEVER write it back into session
  // settings or into the provider picker's stored value.
  | { type: "turn_provider"; provider: string; model: string; rerouted: boolean; requestedProvider?: string; reason?: string }
  // Mid-turn user inject lifecycle. Emitted when a user sends while a turn
  // is already in flight: `inject_queued` confirms the message landed in the
  // server's inject queue (paired with the client-generated injectId echoed
  // on the local bubble); `inject_consumed` fires when drainInjectsIntoTurn
  // pulls it into a turn iteration so the UI can drop the "queued" styling.
  // `message` (optional, additive) carries the inject's raw text so a client
  // whose local echo died (mid-turn reload — the queued block lived only in
  // renderer memory) can materialize the inline inject bubble at the right
  // point when the event is replayed. Live consumers that already hold the
  // echo ignore it.
  // Send now (chat-ws/send-now.ts) is offered on the first and answered by
  // `send_now_result`, in the shapes the phone's contract gives them.
  | InjectQueuedEvent
  | SendNowResultEvent
  | { type: "inject_consumed"; injectId: string; message?: string }
  // The user's message that started this turn, sent to every client viewing
  // the chat as soon as the turn registers, so a chat typed on the phone shows
  // on the desktop (and the other way) before the reply is saved with it.
  // Buffered for replay. The client that sent it already shows it and skips it
  // (chat-message-echo.js; the phone's chat reducer). `images` are the
  // turn's pictures as stored (`/uploads/<file>`). `clientMessageId` is the
  // sender's own id for it, when it gave one; `joinedMessageIds` the ids of the
  // waiting messages that were joined into it.
  | { type: "user_message"; text: string; images?: Array<{ name: string; url: string }>; clientMessageId?: string; joinedMessageIds?: string[] }
  // The server took the message a page sent under `clientMessageId` (the chat
  // frame's or /api/chat body's): a turn holds it, or it was answered without
  // one (a room's message, `/approve`, a delegation). Sent once, before any
  // other event the message causes, to the sending page on its transport and
  // the chat socket, and never buffered for replay. The page counts the message as sent only on this; a send
  // that ends without it was refused or lost (chat-input-history/submissions.js).
  | { type: "message_accepted"; clientMessageId: string }
  // Enforced plan mode flipped for this session (user's Plan toggle over WS).
  // enforced:false is the user's approval event — the standing mutation ban
  // is lifted. The UI mirrors the flag onto the composer's Plan chip.
  | { type: "plan_mode_changed"; enforced: boolean }
  // NOTE: history_changed (POST /api/retract) is NOT a ServerEvent — it is a
  // bare UI control frame sent via broadcastAll from the main-process route
  // handler, in the same family as settings_changed / learning_changed (also
  // not union members). The client handles it in dispatchChatWsNonEvent. It
  // never rides the {type:"event"} session relay, so it has no place here.
  // Out-of-band UI hint emitted by tools that want to surface a structured
  // affordance (op id, kill button, blocked reason) WITHOUT putting that
  // info in the model-visible result text. Originally added so BLOCKED
  // op_submit_async / self_edit results could carry the live op id to the
  // agent panel as a chip while the model never sees the id (and therefore
  // can't parrot it back as a fake delegation message — see
  // test/op-submit-async-self-block.test.ts).
  | { type: "tool_chip"; toolCallId?: string; chip: ToolChip; opId?: string }
  // Activity-clock keepalive emitted by the chat-ws manager while a turn is
  // live (2026-07-13 audit I3). A single long tool call (build, npm install)
  // can go >60s without events, tripping the client's stuck-stream watchdog
  // into a needless reconnect_op replay. Never buffered into chat.events and
  // never routed through onEvent — broadcast-only. Ignored by every client
  // handler except chat-stream-store.js applyEvent's default case, which
  // bumps lastActivityMs for any unrecognized type.
  //
  // Every field is OPTIONAL — the bare `{ type: "op_heartbeat" }` beat stays
  // valid, so existing emitters need no change. When an emitter does know the
  // live turn's shape it attaches it: `opId` attributes the beat to an op,
  // and `phase`/`iteration`/`activeTool` let a client say WHAT the turn has
  // been busy with across a long silent stretch instead of a bare
  // "still working".
  | { type: "op_heartbeat"; opId?: string; phase?: string; iteration?: number; activeTool?: string; waitingFor?: string };
