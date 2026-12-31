// ── ChatStreamStore: WS-event reducer ──
//
// The applyEvent switch body — mutates one store entry from a raw WS event.
// Extracted from chat-stream-store.js. Pure over the entry: no maps, no
// subscribers, no notify — the core owns those and calls this, then notifies.
//
// Every text-bearing case updates BOTH representations in lockstep:
//   - the flat lanes (e.content / e.reasoning) — persistence, TTS, the
//     error-dedup guard, and the render throttle read these;
//   - the ordered block timeline (e.blocks, via _ChatBlocks) — the renderer
//     walks this, so thinking/text/inject appear in arrival order.
//
// `event.boundary === true` on a delta is the server's replay stamp for "a
// tool ran right before this" (replay.ts sends wipe + ordered run deltas;
// the interleaved tool events themselves replay afterwards). Live turns
// don't need it — the tool_start/tool_end cases mark the boundary locally.
//
// Must load before chat-stream-store.js (app.html order).

(function() {
  // ── Who settled an approval card, and can an expiry still correct it ──
  //
  // Three writers settle one card: the OPTIMISTIC local flip at click time
  // (chat-stream-store-approvals.js resolveApprovalLocal, called by
  // chat-ws.js the instant the frame is handed to the socket), the SERVER's
  // approval_resolved, and an EXPIRY (the server's approval_timeout, or the
  // client's own fuse in chat-approval-rediscovery.js covering a broadcast a
  // starved event loop swallowed).
  //
  // `status` cannot rank them, because the optimistic flip writes the same
  // 'approved'/'denied' a confirmed decision does while carrying none of its
  // authority: a click landing in the last instant of the window — or after
  // one of this server's 90-110s stalls — reaches an ask the server ALREADY
  // auto-denied, so the tool never ran and the response is rejected by a
  // reply no client code consumes. Gating the timeout on `status ===
  // 'pending'` would freeze that lie on screen (and chat-stream-finalize.js
  // stamps it onto the finalized row).
  //
  // What ranks them is WHO wrote the settle:
  //   settledBy 'server'   — the server's own approval_resolved (below);
  //   delivery  'recorded' — the durable-resolve reply the server sent back
  //                          (resolveApprovalRecorded), equally authoritative;
  //   settledBy 'timeout'  — an expiry already settled it, so a second expiry
  //                          has nothing to add.
  // Anything else — still pending, or only optimistically flipped — is not
  // settled as far as an expiry is concerned, and an expiry MAY correct it.
  // The reverse never holds: a real approval_resolved overwrites an expiry in
  // either order, because the server is the only authority on what actually
  // ran.
  function beatsExpiry(ap) {
    return !!ap.settledBy || ap.delivery === 'recorded';
  }
  // Shared with the client-side fuse (chat-approval-rediscovery.js) so the
  // arm/disarm rule and the reducer's write rule can never drift apart.
  window._chatApprovalBeatsExpiry = beatsExpiry;

  // Notices the turn keeps on its row (chat-render-notices.js), each once —
  // a replayed event must not show twice.
  //   delete_notice — deleted without a card because this request created
  //                   them; shown with Undo. Keyed by its call ids.
  //   code_handoff  — the agent offers to continue this work in Code mode;
  //                   the notice carries the button (chat-render-notices.js).
  //   review_notice — a publish ran with pre-publish review findings, so the
  //                   user has them whether or not the agent repeats them.
  //   file_changes  — files this request changed, with an Undo; ONE notice
  //                   per request, each call's files added to it.
  //   reply_note    — the figures check run before this turn says it is done
  //                   (chat-ws-handler-bg-ops.js routes it here while the turn
  //                   streams); each new state replaces the last.
  //   provider_retry with `repair` — the provider refused the request's
  //                   images and it was changed and sent again; the
  //                   sentence says what changed. Keyed by the server's
  //                   repairId: an op's calls can each repair once, all on
  //                   attempt 2, and each repair gets its own notice; a
  //                   replay of the same event carries the same id.
  //                   Any provider_retry is activity (`now`); its status
  //                   line is chat-provider-retry.js's.
  function addNotice(e, event, now) {
    if (event.type === 'provider_retry') {
      e.lastActivityMs = now;
      if (typeof event.repair !== 'string' || !event.repair || !event.repairId) return;
      const notices = e.notices || (e.notices = []);
      const id = 'ir-' + event.repairId;
      if (!notices.some(n => n.id === id)) notices.push({ id, kind: 'repair', text: event.repair });
      return;
    }
    if (event.type === 'reply_note') {
      if (!event.note || !event.note.id) return;
      const notices = e.notices || (e.notices = []);
      const at = notices.findIndex(n => n.id === event.note.id);
      if (at >= 0) notices[at] = event.note; else notices.push(event.note);
      return;
    }
    if (event.type === 'file_changes') {
      if (!event.opId || !event.sessionId || !Array.isArray(event.files) || !event.files.length) return;
      const notices = e.notices || (e.notices = []);
      const id = 'fc-' + event.opId;
      let n = notices.find(x => x.id === id);
      if (!n) { n = { id, kind: 'changes', sessionId: event.sessionId, opId: event.opId, files: [], final: [], status: 'changed' }; notices.push(n); }
      for (const f of event.files) if (!n.files.includes(f)) n.files.push(f);
      // Files deleted for good, with no copy kept: the notice names them as not undoable.
      if (!Array.isArray(n.final)) n.final = [];
      for (const f of (Array.isArray(event.final) ? event.final : [])) if (!n.final.includes(f)) n.final.push(f);
      return;
    }
    let notice = null;
    if (event.type === 'delete_notice' && Array.isArray(event.files) && event.files.length) {
      notice = { id: 'dn-' + (event.toolCallIds || []).join('-'), files: event.files.slice(), restored: false };
    } else if (event.type === 'code_handoff' && event.folder && event.brief) {
      notice = { id: 'ch-' + (event.toolCallId || ''), kind: 'handoff', folder: event.folder, brief: event.brief, status: 'offered' };
    } else if (event.type === 'review_notice' && Array.isArray(event.findings) && event.findings.length) {
      notice = { id: 'rn-' + (event.toolCallId || ''), kind: 'review', status: event.status, summary: event.summary || '', findings: event.findings.slice() };
    }
    if (!notice) return;
    const notices = e.notices || (e.notices = []);
    if (!notices.some(n => n.id === notice.id)) notices.push(notice);
  }

  function lastBlockId(e) {
    const last = window._ChatBlocks.lastOwnBlock(e.blocks);
    return last ? last.id : null;
  }

  // A tool_start as the turn's tool list keeps it. afterBlock: the timeline
  // block the call came after (null: before any), so the row draws each run of
  // calls between the text around it (chat-turn-flow.js).
  // startedMs: when it started, for the running line's clock.
  function toolStartEntry(e, event, now) {
    return {
      type: 'start', name: event.toolName, toolCallId: event.toolCallId, args: event.args, riskLevel: event.riskLevel,
      afterBlock: lastBlockId(e),
      startedMs: typeof event.startedAt === 'number' ? event.startedAt : now,
    };
  }

  // Idempotent by call id. The same tool_start can reach the store more
  // than once for a single dispatch (provider/transport replays, a
  // resubscribed WS listener). A duplicate start would render a second
  // tool card AND a second generate_image preview, so dedupe at the
  // source of truth rather than papering over it downstream. One a
  // replay tells again takes its place among the words told again.
  function placeToolStart(e, event, now) {
    const id = event.toolCallId;
    const again = !!id && window._ChatBlocks.toldAgain(e, 'tool:' + id);
    const held = id && e.toolEvents.find(t => t.type === 'start' && t.toolCallId === id);
    if (!held) e.toolEvents.push(toolStartEntry(e, event, now));
    else if (again) held.afterBlock = lastBlockId(e);
  }

  // What a finished turn took, for the line under its reply (chat-render-live.js).
  function turnUsageOf(e, event, now) {
    return {
      tokens: event.usage && typeof event.usage.totalTokens === 'number' ? event.usage.totalTokens : null,
      durationMs: e.turnStartedMs ? now - e.turnStartedMs : null,
    };
  }

  // A tool's latest progress. output: a shell command's last lines, for its
  // card's live output (chat-tool-call-view.js).
  function progressEntryOf(event) {
    return { message: event.message || '', toolCallId: event.toolCallId, output: typeof event.output === 'string' ? event.output : undefined };
  }

  // Mirror an error into the visible bubble text. Dedup guards
  // against duplicate WS deliveries (server's emitErrorOnce dedups
  // per-op, but accumulated subscribers can still re-deliver — see
  // 2026-05-27 live trace: 4 identical error bubbles from one
  // server event).
  function drawErrorLine(e, B, message) {
    e.abortReason = message;
    const errText = '\n\nError: ' + message;
    if (!e.content.endsWith(errText)) {
      e.content += errText;
      B.markBlockBoundary(e);
      B.appendBlockText(e, errText);
    }
    // What the agent goes on to say is a paragraph of its own.
    e.toolsSinceText = true;
    B.markBlockBoundary(e);
  }

  // Clear what the previous turn left on this entry, as startTurn does.
  function wipeTurnScratch(e, B) {
    e.content = '';
    e.reasoning = '';
    // Mirror startTurn: the replacement turn stamps its text frames from
    // its own sequence, which starts over. Without this reset the mark
    // left by the turn being replaced would swallow the new turn's
    // opening frames.
    e.lastTextSeq = -1;
    e.toolsSinceText = false;
    e.toolEvents = [];
    e.chips = [];
    e.progressByTool = {};
    e.turnUsage = null;
    e.approvals = [];
    e.notices = [];
    e.stopNote = null;
    e.abortReason = null;
    B.resetBlocks(e);
  }

  // When the turn began, for the status line's clock (chat-turn-flow.js): the
  // server's time when chat_op_started carries it, so a page opened mid-turn
  // shows the turn's real age; else now, for a turn this entry had not begun.
  function noteTurnStart(e, event, now, takeover) {
    if (event.opId && event.opId === e.opId && typeof event.startedAt === 'number') e.turnStartedMs = event.startedAt;
    else if (e.status === 'idle' || e.status === 'done' || takeover || !e.turnStartedMs) e.turnStartedMs = now;
  }

  window._chatStreamReduce = function(e, event, now, helpers) {
    const B = window._ChatBlocks;
    switch (event.type) {
      case 'chat_op_started': {
        if (event.opId && e.doneOpIds.has(event.opId)) {
          // Stale start for an op we've already ended. Don't overwrite the
          // current opId with the dead one and don't re-light streaming.
          e.lastActivityMs = now;
          break;
        }
        // Turn takeover: `supersedes` names the op THIS one replaced (the
        // user sent again while that turn was still live). Retire it so the
        // store drops its still-arriving frames (chat-stream-store.js
        // isSupersededFrame) — the dead provider stream keeps flushing for a
        // beat. `takeover` is the narrow case where the retired op is the one
        // this entry was rendering, so its leftovers have to be wiped too or
        // the replacement's deltas append onto them.
        //
        // TWO identities count as "was rendering it". e.opId covers a tab
        // that only watched. pendingSupersedeOpId covers the tab that CAUSED
        // the takeover: chat-send.js runs startTurn at send time, before the
        // server has even taken the lock from the dead op, and startTurn must
        // clear opId (the replacement's id doesn't exist yet) — so it parks
        // the outgoing op there for exactly this match. Without it the wipe
        // never fired for the sending tab, the one tab that spends the whole
        // lock-abort window streaming the dead op's output into the new
        // turn's bubble. Consumed on match: it names one specific takeover.
        //
        // An entry holding some OTHER op is left alone: durable-approval
        // rediscovery (chat-approval-rediscovery.js) replays a
        // chat_op_started for an unrelated pending op and must not erase the
        // live turn. That holds for the PARKED id too, hence the e.opId guard
        // below: a reconnect inside the (up to 5s) lock window can interpose
        // rediscovery's chat_op_started{op-X} + approval_requested between the
        // park and the takeover, and honoring the park then would wipe the
        // just-hydrated card of an op the takeover never touched. The park is
        // only good while this entry is still the one startTurn left behind —
        // opId null, or back to the superseded op because a subscribe replay
        // re-announced it (that entry IS the one the park was for).
        const parkedMatch = event.supersedes === e.pendingSupersedeOpId
          && (!e.opId || e.opId === event.supersedes);
        const takeover = !!event.supersedes
          && (event.supersedes === e.opId || parkedMatch);
        if (takeover) e.pendingSupersedeOpId = null;
        if (event.supersedes) helpers.rememberSupersededOp(e, event.supersedes);
        if (event.opId) e.opId = event.opId;
        if (e.status === 'done' || takeover) {
          // A NEW op starting on a finished entry (the doneOpIds guard above
          // already rejected stale replays), or on the turn it just took
          // over. Adopted turns never ran startTurn, and a taken-over turn
          // never reaches one, so scratch left behind — a late
          // '\n\nError: …' appended AFTER promote cleared content — would
          // become the head of this turn and get persisted. Mirror startTurn's
          // scratch resets; leave liveAnchorIndex/doneOpIds alone (adoption
          // owns the anchor; doneOpIds must keep rejecting stale starts).
          //
          // Replay-ordering guarantee (state.ts replayBufferedEvents): on a
          // subscribe replay the server sends ALL chat_op_started events
          // FIRST, then the per-lane wipes and ordered run deltas, then the
          // remaining buffered events. Same-tab reconnect onto an entry still
          // 'done' from its last turn: the new op's replayed chat_op_started
          // fires this wipe BEFORE the runs refill content — a genuinely new
          // op, nothing lost. Page reload: the entry is fresh ('idle'), the
          // wipe doesn't fire, the replay lands untouched either way.
          wipeTurnScratch(e, B);
        }
        noteTurnStart(e, event, now, takeover);
        if (e.status === 'idle' || e.status === 'done') e.status = 'streaming';
        e.lastActivityMs = now;
        break;
      }
      case 'stream':
        if (event.replace === true) {
          // `shown`: this page draws error lines into the reply, and `text` has none.
          e.content = (typeof event.shown === 'string' ? event.shown : event.text) || '';
          e.toolsSinceText = false;
          B.replaceBlockLane(e, 'text', e.content);
        } else if (typeof event.delta === 'string' && event.stopLine !== true) {
          // A stop's line is left out: the `stopped` event after it is drawn as the
          // notice, and a reopened chat has the notice alone.
          // The paragraph break is part of the appended text so the block
          // timeline and the flat lane stay byte-identical. A replayed delta is
          // the text as it was sent live, so it gets the break the same way.
          let s = event.delta;
          if (e.toolsSinceText && e.content && !e.content.endsWith('\n') && !s.startsWith('\n')) s = '\n\n' + s;
          e.content += s;
          e.toolsSinceText = false;
          if (event.boundary === true) B.markBlockBoundary(e);
          B.appendBlockText(e, s);
        }
        e.lastActivityMs = now;
        // Visible progress — see the lastContentMs comment in blank().
        e.lastContentMs = now;
        break;
      case 'reasoning':
        // Live chain-of-thought — its own lane so it never pollutes the
        // answer text or persisted content, and its own blocks so it renders
        // at the point in the turn where it actually streamed.
        // `replace` is the replay-coalescing/wipe frame (replay.ts) — same
        // duplication class as the stream lane: appending replayed deltas
        // onto reasoning this client already holds double-counts the
        // Thinking text, so the server wipes and we SET instead of append.
        if (event.replace === true) {
          e.reasoning = event.text || '';
          B.replaceBlockLane(e, 'reasoning', e.reasoning);
        } else if (typeof event.delta === 'string') {
          e.reasoning += event.delta;
          if (event.boundary === true) B.markBlockBoundary(e);
          B.appendBlockReasoning(e, event.delta);
        }
        e.lastActivityMs = now;
        e.lastContentMs = now;
        break;
      case 'tool_start':
        placeToolStart(e, event, now);
        e.toolsSinceText = true;
        B.markBlockBoundary(e);
        e.lastActivityMs = now;
        e.lastContentMs = now;
        break;
      case 'tool_end': {
        // Preserve the media URL line through the 500-char cap so
        // chat-tool-cards.js attachMediaPreview can still render the
        // <img>/<video>. Long video prompts routinely push the trailing
        // `View: /videos/...` line past the cap, leaving the chat bubble
        // with the tool-detail text but no inline player or link.
        // The cut drops the unfinished last line: a `Saved: …\images\x.png`
        // path cut mid-name became a second, broken preview (2026-10-17).
        // The reload projection (src/memory/session-ui-projection.ts
        // uiToolResultText) cuts the same way.
        // An event carrying `media` needs none of that: the preview reads the
        // carry, so the text is cut plainly.
        const raw = event.result || '';
        let result = raw.length > 500 ? raw.slice(0, 500).replace(/[^\n]*$/, '') : raw;
        const mediaUrl = event.media ? null : raw.match(/\/(?:images|videos)\/[A-Za-z0-9._-]+/);
        if (mediaUrl && !result.includes(mediaUrl[0])) {
          result = result.trimEnd() + '\nView: ' + mediaUrl[0];
        }
        // Idempotent by call id, same reasoning as tool_start above.
        // `metadata` is the result envelope's metadata (layer/recovery/…) —
        // kept so the renderer can key affordances off the blocking layer
        // (declassify-and-retry on a data-lineage / tainted-shell block).
        // `media` names the file a media result produced; the inline preview
        // reads it first and scans the text only for a row without one.
        if (!event.toolCallId || !e.toolEvents.some(t => t.type === 'end' && t.toolCallId === event.toolCallId)) {
          // endedMs: when it ended, for the card's "ran for" (a reloaded row has none).
          // resultCut: the text above is not the whole result, so its card offers "Show all output".
          e.toolEvents.push({ type: 'end', name: event.toolName, toolCallId: event.toolCallId, allowed: event.allowed, status: event.status, result, ...(raw.length > 500 ? { resultCut: true } : {}), metadata: event.metadata, media: event.media, endedMs: now });
        }
        e.toolsSinceText = true;
        B.markBlockBoundary(e);
        e.lastActivityMs = now;
        e.lastContentMs = now;
        break;
      }
      case 'tool_chip':
        if (event.chip) e.chips.push(event.chip);
        e.lastActivityMs = now;
        e.lastContentMs = now;
        break;
      case 'tool_progress':
        if (event.toolName) e.progressByTool[event.toolName] = progressEntryOf(event);
        e.lastActivityMs = now;
        e.lastContentMs = now;
        break;
      case 'approval_requested':
        // Idempotent by approvalId — the same ask can reach the store twice
        // (live event + connect-time rediscovery hydration from
        // /api/approvals/pending, or a replayed frame). A duplicate would
        // render two actionable cards for one decision.
        if (event.approvalId && !e.approvals.some(a => a.id === event.approvalId)) {
          e.approvals.push({
            id: event.approvalId,
            toolName: event.toolName,
            context: event.context,
            argsPreview: event.argsPreview,
            // Durable-sourced asks (chat-ws.js rediscovery) carry the op id so
            // the answer can route via the durable-resolve path; live asks omit
            // it → null. Both now carry expiresAt (approval-manager emits the
            // absolute auto-deny deadline on the live event too), which is what
            // the countdown renders from — never from first paint, since a
            // hidden window pauses rAF and a non-viewed session never paints.
            opId: event.opId || null,
            expiresAt: typeof event.expiresAt === 'number' ? event.expiresAt : null,
            // false = the server will not remember an answer to this ask, so the
            // card offers no "Always for this session"; absent = older emitter.
            rememberable: event.rememberable !== false, offer: typeof event.offer === 'string' && event.offer ? event.offer : null,
            // Typed preview (a publish ask's pre-publish review); null = none.
            preview: event.preview || null,
            status: 'pending',
            resolvedAt: null,
            // Stamped by whoever settles the card definitively — see
            // beatsExpiry above. Null through the optimistic click flip,
            // which is a request, not yet an outcome.
            settledBy: null,
          });
        }
        e.lastActivityMs = now;
        break;
      case 'delete_notice': case 'file_changes': case 'provider_retry':
      case 'review_notice': case 'code_handoff': case 'reply_note':
        addNotice(e, event, now);
        break;
      case 'approval_timeout': {
        // Two independent sources drive this case — the server's broadcast
        // and the client's own fuse (chat-approval-rediscovery.js), which
        // exists because a starved event loop can swallow the broadcast
        // entirely. Either one may correct a card nothing definitive has
        // settled, INCLUDING one the click merely flipped optimistically;
        // neither may overwrite a real decision. See beatsExpiry above for
        // why `status` alone can't draw that line.
        if (event.approvalId) {
          const ap = e.approvals.find(a => a.id === event.approvalId);
          if (ap && !beatsExpiry(ap)) {
            ap.status = 'timeout';
            ap.resolvedAt = now;
            ap.settledBy = 'timeout';
          }
        }
        e.lastActivityMs = now;
        break;
      }
      case 'approval_resolved': {
        // Without this the store only ever knew pending/timeout, so any
        // re-render during the turn resurrected a clicked card as a fresh
        // actionable prompt.
        if (event.approvalId) {
          const ap = e.approvals.find(a => a.id === event.approvalId);
          if (ap) {
            // reason 'superseded' = the user's chat reply dismissed the card
            // (server denyPendingForSession) — nothing ran and nobody clicked
            // Deny, so it renders as its own state instead of a false
            // "Denied". Absent/unknown reason keeps the old mapping (events
            // queued/replayed from an older server carry no reason).
            ap.status = event.approved ? 'approved'
              : (event.reason === 'superseded' ? 'superseded' : 'denied');
            ap.resolvedAt = now;
            // The server spoke: this outcome is what actually happened, so it
            // lands unconditionally — over a pending card, over the click's
            // own optimistic guess, and over an expiry that got there first
            // (the client's fuse can fire during a stall while this event is
            // still queued behind it). From here no expiry may touch it.
            ap.settledBy = 'server';
            // Durable-resolve reply: the decision was recorded on the op's
            // durable column (server restarted since the ask) and applies
            // when the agent resumes — render distinctly from a live settle.
            if (event.delivery === 'recorded') ap.delivery = 'recorded';
          }
        }
        e.lastActivityMs = now;
        break;
      }
      case 'stopped':
        e.stopNote = {
          reason: event.reason || 'Stopped.',
          debug: event.debug || null,
          firedBy: event.firedBy || null,
        };
        e.lastActivityMs = now;
        break;
      case 'error':
        if (event.message) drawErrorLine(e, B, event.message);
        e.lastActivityMs = now;
        break;
      case 'done':
        e.turnUsage = turnUsageOf(e, event, now);
        helpers.rememberDoneOp(e, e.opId);
        e.status = 'done';
        e.opId = null;
        e.lastActivityMs = now;
        break;
      default:
        // Deliberately does NOT bump lastContentMs: op_heartbeat lands here,
        // and heartbeats must not mask content-idleness — the idle thinking
        // indicator exists precisely to show during heartbeat-only stretches.
        e.lastActivityMs = now;
    }
  };
})();
