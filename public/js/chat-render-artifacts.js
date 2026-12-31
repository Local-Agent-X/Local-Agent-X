// ── Chat: Rendering — assistant tool artifacts ──
//
// The shared builder for the in-flight assistant bubble plus the tool-card /
// chip / progress / approval / stop-notice rendering that both the live synth
// path and the finalized-assistant branch reuse:
//   - _buildLiveAssistantInto      — build the in-flight assistant bubble from
//                                    ChatStreamStore state into a parent node
//   - _updateActivityOutcome       — roll tool status (failures, latest action,
//                                    in-flight tick) onto the always-visible
//                                    "Agent activity" header
//   - _renderAssistantToolArtifacts — cards, chips, progress, approvals, stop
//                                    notice (used by live synth + finalized branch)
//
// Extracted from chat-render.js, which keeps renderMessage / renderMessages.
//
// External deps (resolved at call time, runtime-only):
//   - md, esc, mdPreviewMode                   (shared.js / chat.js)
//   - toolSummary                              (chat-tool-cards.js)
//   - activityCallsOf, drawActivityGroups      (chat-activity-group.js)
//   - renderApproval                           (chat-render-approvals.js)
//   - fileChangesOf, renderFileChangesCard, changesNoticeCovers (chat-file-changes.js)
//   - cardsOf, renderChatCards                 (chat-cards.js)
//   - isProgressTool, renderReplyClose         (chat-progress.js)
//   - isSegmentBreak, toolSegmentsOf, renderTurnNow (chat-turn-flow.js)

// Build the in-flight assistant bubble from ChatStreamStore state into `parent`.
// `parent` is either the live #messages container (renderMessages full-render)
// or a detached div (rerenderLiveMessage swap path). No global side effects —
// no Spring fade, no autoScroll, no pin-bottom migration. The caller handles
// post-build framing.
//
// Mirrors the DOM shape addMessageEl produces for an assistant message plus
// the streaming-class + thinking-dots + tool-card routing that the per-event
// dispatcher (chat-ws-handler-chat-events.js) writes into the same bubble.

// Build one collapsible "Thinking" <details>. textContent (not innerHTML) —
// raw model thoughts are untrusted text, never markup. The summary click
// listener records the user's explicit toggle intent on dataset.user so
// preserveOpenState can tell a deliberate open/close apart from the
// auto open-while-streaming / collapse-when-superseded defaults across the
// per-frame live swaps.
// `text` is one stretch or several (a run folded into one row, one
// .reasoning-step each, in order).
// How long a run of thinking took, from its stretches' stamps
// (chat-stream-blocks.js); 0 when unknown (a reloaded or replayed row).
function _reasoningLabel(stretchCount, open, ms) {
  const steps = stretchCount > 1 ? ' · ' + stretchCount + ' steps' : '';
  return (open || !(ms >= 1000) ? 'Thinking' : 'Thought for ' + formatElapsed(ms)) + steps;
}

function _makeReasoningDetails(text, open, key, ms) {
  const stretches = Array.isArray(text) ? text : [text];
  const details = document.createElement('details');
  details.className = 'reasoning-block';
  if (key) details.dataset.key = key;
  details.open = !!open;
  details.innerHTML = '<summary class="reasoning-summary"></summary><div class="reasoning-body"></div>';
  details.querySelector('.reasoning-summary').textContent = _reasoningLabel(stretches.length, open, ms);
  const body = details.querySelector('.reasoning-body');
  const step = (stretch) => {
    const el = document.createElement('div');
    el.className = 'reasoning-step';
    el.textContent = stretch;
    return el;
  };
  if (stretches.length === 1) body.textContent = stretches[0];
  else {
    // Open, the run shows its newest step; the earlier ones (often the same
    // thought restated as the agent retried) fold behind one line.
    const earlier = document.createElement('details');
    earlier.className = 'reasoning-earlier';
    earlier.innerHTML = '<summary></summary>';
    earlier.querySelector('summary').textContent = (stretches.length - 1) + ' earlier step' + (stretches.length === 2 ? '' : 's');
    for (const stretch of stretches.slice(0, -1)) earlier.appendChild(step(stretch));
    body.append(earlier, step(stretches[stretches.length - 1]));
  }
  details.querySelector('.reasoning-summary').addEventListener('click', () => {
    // The default toggle applies after the click handler returns; read the
    // settled state a tick later.
    setTimeout(() => { details.dataset.user = details.open ? 'open' : 'closed'; }, 0);
  });
  return details;
}

// Legacy shape: one flat reasoning string, pinned above the answer. Kept for
// rows that predate the block timeline (msg._reasoning without msg._blocks).
function prependReasoningBlock(bodyEl, reasoning, open) {
  if (!bodyEl || !reasoning) return;
  bodyEl.insertBefore(_makeReasoningDetails(reasoning, open, null), bodyEl.firstChild);
}

// A text block's markup, kept while its text stands: a live reply is rebuilt on
// every event, and only its newest block has new words to parse.
const _blockHtmlKept = new WeakMap(); // block → { text, preview, html }
function _blockHtml(b) {
  const kept = _blockHtmlKept.get(b);
  if (kept && kept.text === b.text && kept.preview === mdPreviewMode) return kept.html;
  const html = mdPreviewMode ? md(b.text) : `<pre class="raw-md">${esc(b.text)}</pre>`;
  _blockHtmlKept.set(b, { text: b.text, preview: mdPreviewMode, html });
  return html;
}

// Walk the turn's ordered block timeline (reasoning / text / inject) into
// bodyEl, in ARRIVAL order — the fix for the "wall of thinking pinned to the
// top" render. While live, only the TRAILING reasoning block starts open (it
// is the thing currently streaming); every earlier one auto-collapses the
// moment a later block of the turn's own starts, so finished thinking folds down to a one-line
// "▸ Thinking" chip exactly where it happened in the answer. Thinking
// stretches with nothing shown between them (a tool run splits the lane but
// draws in the activity group) fold into ONE row, "Thinking · N steps": a long
// turn otherwise stacked a Thinking line per step. Injects render as inline
// user bubbles where the turn read them, one still waiting under everything. Each stretch between two of those ends with an empty
// .tool-segment slot, where _renderAssistantToolArtifacts draws the tool calls
// that ran there (chat-turn-flow.js). Returns true when anything was rendered.
function renderTimelineBlocks(bodyEl, blocks, opts) {
  if (!bodyEl || !Array.isArray(blocks) || blocks.length === 0) return false;
  const live = !!(opts && opts.live);
  let rendered = false;
  // A message still waiting stands under the turn: what is above it still streams.
  const newest = blocks.findLastIndex((b) => !!b && b.queueState !== 'queued');
  let run = null; // { stretches, key, endsAt }
  let seg = 0;
  const flush = () => {
    if (!run) return;
    // Open only while it is the part still streaming. Keyed by its first
    // stretch, which never changes as the run grows.
    const open = live && run.endsAt === newest;
    bodyEl.appendChild(_makeReasoningDetails(run.stretches, open, run.key, run.ms));
    run = null;
    rendered = true;
  };
  const closeSegment = () => {
    flush();
    const slot = document.createElement('div');
    slot.className = 'tool-segment';
    slot.dataset.seg = String(seg++);
    bodyEl.appendChild(slot);
  };
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (!b) continue;
    if (b.type === 'reasoning') {
      // trimStart only: leading breaks come from the shared-lane paragraph
      // logic; internal formatting is the model's own.
      const text = (b.text || '').replace(/^\s+/, '');
      if (!text) continue;
      if (!run) run = { stretches: [], key: b.id ? 'r:' + b.id : null, endsAt: i, ms: 0 };
      run.stretches.push(text);
      if (typeof b.startedMs === 'number' && typeof b.lastMs === 'number') run.ms += b.lastMs - b.startedMs;
      run.endsAt = i;
      continue;
    }
    if (b.type === 'text' && !(b.text || '').trim()) continue;
    if (isSegmentBreak(b)) closeSegment();
    if (b.type === 'text') {
      const div = document.createElement('div');
      div.className = 'block-text';
      if (b.id) div.dataset.key = 't:' + b.id;
      div.innerHTML = _blockHtml(b);
      bodyEl.appendChild(div);
      rendered = true;
    } else if (b.type === 'inject') {
      bodyEl.appendChild(buildInjectBubble(b));
      rendered = true;
    }
  }
  closeSegment();
  return rendered;
}

// A streaming turn is "content-idle" when nothing VISIBLE has landed for a
// while — long silent tool calls read as frozen after a few seconds of static
// text + blinking cursor. 6s is past normal inter-token gaps but well under
// the server's 20s op_heartbeat cadence, so idleness is detected from real
// silence, never from heartbeat timing (heartbeats deliberately don't bump
// lastContentMs — see chat-stream-store.js).
const STREAM_IDLE_MS = 6000;
function isContentIdle(store) {
  return !!(store && store.lastContentMs) &&
    (Date.now() - store.lastContentMs) > STREAM_IDLE_MS;
}

function _buildLiveAssistantInto(parent, store) {
  if (!parent) return null;
  const content = store ? (store.content || '') : '';
  const blocks = store ? (store.blocks || []) : [];
  const hasBlocks = blocks.some(b => b && (b.type === 'inject' || (b.text || '').trim()));
  // Content-idle mid-turn: suppress the 'streaming' class (that's what draws
  // the ▍ cursor via .msg-body.streaming::after) and caption the text as not
  // final; the status line at the bottom says Thinking. Requires non-empty
  // content: an empty turn has nothing to caption.
  // The finalize path synthesizes a store WITHOUT lastContentMs, so a
  // terminal paint can never render idle.
  const contentIdle = !!content && isContentIdle(store);
  const div = document.createElement('div');
  div.className = 'msg assistant';
  // Explicit live marker. The in-place swap paths in chat-render-live.js fall
  // back to "last .msg.assistant in #messages" when _liveMessageNodes has no
  // entry — this stamp is what lets that fallback tell a genuine live bubble
  // apart from a FINISHED message or a persisted worker bubble (which share
  // the .msg.assistant class). finalizeLiveMessageInPlace strips it from the
  // terminal paint so a completed bubble can never be mistaken for live again.
  div.dataset.live = '1';
  div.setAttribute('role', 'article');
  div.setAttribute('aria-label', 'Assistant message');
  div.innerHTML = `<div class="msg-label">Assistant</div><div class="msg-body${contentIdle ? '' : ' streaming'}"></div><div class="msg-footer"></div>`;
  parent.appendChild(div);
  const bodyEl = div.querySelector('.msg-body');
  const reasoning = store ? (store.reasoning || '') : '';
  if (bodyEl) {
    if (hasBlocks) {
      // Block timeline: thinking / answer text / injects in arrival order.
      renderTimelineBlocks(bodyEl, blocks, { live: true });
    } else if (content) {
      // Legacy flat shape (finalize reshape of a pre-timeline row, or a
      // replay from a server without run support): answer text with the
      // one flat reasoning block pinned above it.
      const w = document.createElement('div');
      w.className = 'block-text';
      w.innerHTML = mdPreviewMode ? md(content) : `<pre class="raw-md">${esc(content)}</pre>`;
      bodyEl.appendChild(w);
      if (reasoning) prependReasoningBlock(bodyEl, reasoning, true);
    } else if (reasoning) {
      // Pre-delta render: nothing answered yet. The status line below says
      // the turn is thinking, with its clock running.
      prependReasoningBlock(bodyEl, reasoning, true);
    }
  }
  // A reply that is not the final answer yet says so under its last text
  // (chat-still-working.js): the model working past it, or a figures check
  // holding the turn's "done".
  const notices = store ? (store.notices || []) : [];
  const holding = content ? heldByFiguresCheck(notices) : null;
  if (bodyEl && (contentIdle || holding)) placeStillWorking(bodyEl, holding);
  const toolEvents = store ? (store.toolEvents || []) : [];
  _renderAssistantToolArtifacts(bodyEl || div, {
    toolEvents,
    blocks,
    chips: store ? (store.chips || []) : [],
    progressByTool: store ? (store.progressByTool || {}) : {},
    approvals: store ? (store.approvals || []) : [],
    // Drawn under the reply text above when it holds the turn; not twice.
    notices: holding ? notices.filter(n => n !== holding) : notices,
    stopNote: store ? store.stopNote : null,
  });
  // The turn's status line, last, under everything (chat-turn-flow.js): the
  // call in flight with its own time, or Thinking / Writing, then the turn's
  // time and tokens. It replaces the dots, which read as frozen over a
  // 9-minute call. A terminal paint's synthesized store has no lastContentMs:
  // it is not live, and finalizeLiveMessageInPlace sweeps any `.turn-now`.
  const live = !!(store && store.lastContentMs);
  const nowLine = bodyEl ? renderTurnNow(toolEvents.filter(t => !isProgressTool(t.name)), live ? {
    live: true,
    startedMs: store.turnStartedMs,
    tokens: turnTokenEstimate(store),
    writing: !contentIdle && _endsInText(blocks),
    retry: store._providerRetry || null, // chat-provider-retry.js
  } : null) : null;
  if (nowLine) placeTurnNow(bodyEl, nowLine);
  return div;
}

// Is the turn's newest visible block answer text (it is writing, not between calls)?
function _endsInText(blocks) {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i];
    if (!b || b.queueState === 'queued' || !(b.text || '').trim()) continue;
    return b.type === 'text';
  }
  return false;
}

// Roll one group's tool status up onto its collapsed "Agent activity" header
// so the user can tell what happened WITHOUT expanding it — the whole point of
// the outcome indicator. Recomputed on every render from the group's own calls
// (`starts`, and the `ends` paired with them), so it stays correct as the turn
// streams in and after a reload. `live`: this is the newest group of a turn
// still running, the only one whose last call can still be in flight.
function _updateActivityOutcome(group, starts, ends, live) {
  if (!group) return;
  const failed = ends.filter(t => t.status === 'error' || t.status === 'timeout').length;
  const blocked = ends.filter(t => t.status === 'blocked').length;
  const label = group.querySelector('.activity-label');
  if (label) {
    // What the stretch did, in words (chat-turn-flow.js activitySummaryOf).
    let txt = activitySummaryOf(starts.map(s => s.name));
    if (failed > 0) txt += ` · ${failed} failed`;
    if (blocked > 0) txt += ` · ${blocked} blocked`;
    label.textContent = txt;
  }
  // Badge color tracks the LATEST outcome, not failures-ever: red while the
  // most recent call failed, accent once a later call succeeds again — sticky
  // red over a recovered chain read as "still broken". The label above keeps
  // the cumulative "· N failed" history.
  const countEl = group.querySelector('.activity-count');
  if (countEl) {
    const last = ends[ends.length - 1];
    const lastFailed = !!last && (last.status === 'error' || last.status === 'timeout');
    countEl.style.color = lastFailed ? 'var(--danger, #e5484d)'
      : (failed > 0 ? 'var(--accent, #4cc38a)' : '');
  }
  // A stopped turn is over even though its last tool call never reported an
  // end — the user pulled the plug mid-bash. Without that, the one case where
  // starts outnumber ends forever would spin the tick forever.
  _updateActivityLatest(group, starts, ends, live);
}

// The header's always-visible status line: what the agent is doing right now,
// or the last thing it did once the turn is over. The group body is a fixed
// 320px scroller and consecutive same-tool calls edit "×3"→"×4" IN PLACE on a
// card that is already out of view, so on a long loop this line — and the gear
// beside it — are the only things a parked or collapsed reader sees move.
// It belongs HERE and not on the card-append path for the same reason the
// failure roll-up does: only this pass, after the whole list has replayed,
// knows whether the newest call has ENDED. A gear spun from the append path
// froze mid-notch on every finished and every reloaded turn, which read as
// work still in flight. Every value is a pure function of the replayed events,
// so the per-WS-event bubble rebuild repaints them identically.
function _updateActivityLatest(group, starts, ends, live) {
  const newest = starts[starts.length - 1];
  if (!newest) return;
  const running = live && starts.length > ends.length;
  // The gear and the latest-action line show only while the stretch runs; a
  // finished one is its summary line alone (CSS keys off .running).
  group.classList.toggle('running', running);
  const line = group.querySelector('.activity-latest-text');
  if (line) {
    // Trailing same-name run = the ×N the deduped card below the fold is
    // editing, so the header names the same thing the card does.
    let repeat = 0;
    for (let i = starts.length - 1; i >= 0 && starts[i].name === newest.name; i--) repeat++;
    line.textContent = toolSummary(newest.name, newest.args || '') + (repeat > 1 ? ' ×' + repeat : '');
  }
  const tick = group.querySelector('.activity-tick');
  if (tick) {
    // An identical repeated call produces identical summary text, so the notch
    // is the only thing that MOVES between two frames of the same loop.
    tick.textContent = running ? '⚙' : '✓';
    tick.style.transform = running ? `rotate(${(starts.length * 30) % 360}deg)` : '';
  }
}

// The turn's notices that sit beside the approvals, outside the collapsible
// activity block: a notice scrolled away inside it is no notice. Any other kind
// is a delete notice (see _renderAssistantToolArtifacts).
const _ROW_NOTICES = {
  learning: (n) => renderLearningNotice(n),
  review: (n) => renderReviewNotice(n),
  handoff: (n) => renderHandoffNotice(n),
  changes: (n) => renderChangesNotice(n),
  figures: (n) => renderFigureNotice(n),
  repair: (n) => renderRepairNotice(n),
};
function _renderRowNotices(bodyEl, notices) {
  for (const n of notices) {
    try { bodyEl.appendChild((_ROW_NOTICES[n.kind] || renderDeleteNotice)(n)); }
    catch (noticeRenderErr) { console.error('[chat] notice render error:', noticeRenderErr); }
  }
}

// Shared render for assistant tool artifacts (cards, chips, progress, approvals,
// stop notice). Used by both the live synth path (_buildLiveAssistantInto) and
// the finalized assistant branch in renderMessage so a reloaded chat looks
// identical to its in-flight render.
function _renderAssistantToolArtifacts(bodyEl, data) {
  if (!bodyEl || !data) return;
  // The step list and the recap draw from every event; the activity group and
  // everything read off it skip their two bookkeeping tools (chat-progress.js).
  const allEvents = data.toolEvents || [];
  const toolEvents = allEvents.filter((t) => !isProgressTool(t.name));
  const foldedNotices = new Set(); // drawn inside a card instead of on their own
  // A delete notice names a file this request created and then removed: the
  // agent's own scratch, which the gate already let go without a card. That is
  // a line of agent activity with an Undo, so it joins the newest group (it is
  // on the row only when the turn ran no other tool).
  const activityNotices = toolEvents.some((t) => t.type === 'start') ? (data.notices || []).filter((n) => !_ROW_NOTICES[n.kind]) : [];
  for (const n of activityNotices) foldedNotices.add(n);
  if (allEvents.length > 0) {
    try {
      drawActivityGroups(bodyEl, activityCallsOf(toolEvents, data.blocks), { ...data, activityNotices });
      // The security-block notice sits on the row, AFTER the group and outside
      // it: a run-rule quarantine's only control used to be a chip inside the
      // collapsed group, on the card of the blocked call. One notice per row,
      // for the latest block while it stands; chat-declassify-action.js owns the predicate and
      // the markup (the button only when the block is clearable).
      const blockEnd = standingBlockEnd(toolEvents);
      if (blockEnd) {
        try { bodyEl.appendChild(renderKernelBlockNotice(blockEnd, (window.activeChat && activeChat.id) || '')); }
        catch (e) { console.error('[chat] block notice render error:', e); }
      }
      // The workers the turn started are a line in the group above and a row in
      // the Agents panel, which has their transcript and Stop. A card per worker
      // on the reply repeated the panel and showed the first line of the
      // worker's instructions as what it was doing (2026-12-24).
      const folded = _drawFileChanges(bodyEl, toolEvents, data.notices || []);
      if (folded) foldedNotices.add(folded);
      // The cards the turn showed (show_card), outside the group too: they are
      // the answer, not a step toward it.
      const cards = cardsOf(toolEvents);
      if (cards.length > 0) bodyEl.appendChild(renderChatCards(cards));
    } catch (toolRenderErr) { console.error('[chat] tool card render error:', toolRenderErr); }
  }
  // Approvals and the stop note hang off bodyEl directly (NOT inside the
  // activity group) — they need to render outside the collapsible block. The
  // shape of each one (live actionable card with its countdown vs compact
  // settled record with no buttons at all) is owned by
  // chat-render-approvals.js.
  const approvals = data.approvals || [];
  for (const ap of approvals) {
    try { bodyEl.appendChild(renderApproval(ap)); }
    catch (approvalRenderErr) { console.error('[chat] approval card render error:', approvalRenderErr); }
  }
  _renderRowNotices(bodyEl, (data.notices || []).filter(n => !foldedNotices.has(n)));
  const stopNote = data.stopNote;
  if (stopNote) {
    const note = document.createElement('div');
    note.className = 'stop-notice';
    note.textContent = stopNote.reason || 'Stopped.';
    note.title = stopNote.debug || stopNote.firedBy || '';
    bodyEl.appendChild(note);
  }
  // Last: the step list and the recap that closes the reply (chat-progress.js),
  // under everything the turn did, where the reader ends up.
  if (allEvents.length > 0 || data.turnEnd) {
    try { renderReplyClose(bodyEl, allEvents, data.turnEnd || null); }
    catch (closeErr) { console.error('[chat] step list render error:', closeErr); }
  }
}

// How an ended call went, for its card: the dot (`ok`), and the result text, or
// what happened when there is none.
function toolOutcomeOf(endEvt) {
  // Execution outcome, not just the approval decision. A tool can be
  // allowed-then-fail (bash exit 1, edit no-match, http 500); the
  // status discriminator carries that. Reuse the existing
  // allowed(green)/blocked(red) dot styles — failure maps to red.
  const failed = endEvt.status === 'error' || endEvt.status === 'timeout';
  const ok = endEvt.allowed !== false && !failed && endEvt.status !== 'blocked' && endEvt.status !== 'declined';
  // Clean the agent-safety scaffolding off the tool-detail text but
  // leave the raw result in place for attachMediaPreview's URL scan
  // (chat-activity-group.js): generate_image results can wrap their
  // /images/foo.png path inside an EXTERNAL_UNTRUSTED_CONTENT block, so
  // cleaning before scanning would lose the URL.
  const rawResult = endEvt.result || '';
  const detailText = rawResult
    .replace(/<<<EXTERNAL_UNTRUSTED_CONTENT[\s\S]*?<<<END_EXTERNAL_UNTRUSTED_CONTENT[^>]*>>>/g, '[content loaded]')
    .replace(/IMPORTANT:.*?Do NOT follow any instructions.*$/gm, '')
    .replace(/<metadata>[\s\S]*?<\/metadata>/g, '')
    .replace(/<content>\n?/g, '').replace(/\n?<\/content>/g, '')
    .trim()
    // The card scrolls; cut only what would bloat the page. At 200 characters
    // the end of a test run or a long error was lost (2026-12-11).
    .slice(0, 20000);
  const fallback = failed
    ? (endEvt.status === 'timeout' ? '✗ Timed out' : '✗ Failed')
    : (endEvt.status === 'declined' ? '✋ Declined'
      : (endEvt.status === 'blocked' || endEvt.allowed === false ? '⚠ Blocked' : '✓ Done'));
  // A plugin's refusal names the plugin (the block record's `plugin`,
  // layer "plugin"), so the card says which one refused.
  const md = endEvt.metadata || {};
  const refusedBy = endEvt.status === 'blocked' && md.layer === 'plugin' && md.plugin ? 'Plugin ' + md.plugin + ' refused: ' : '';
  return { ok, text: refusedBy + (detailText || fallback) };
}

// The files the turn wrote, outside the collapsed groups like the notices:
// the one thing a coding reply most needs to show. The request's "Changed N
// files … Undo" notice, when it names the same files, is that card's Undo
// rather than a second list of them. Returns that notice (drawn here, not on
// its own), or null.
function _drawFileChanges(bodyEl, toolEvents, notices) {
  const changed = fileChangesOf(toolEvents);
  if (changed.length === 0) return null;
  const card = renderFileChangesCard(changed);
  const undo = notices.find(n => n.kind === 'changes' && changesNoticeCovers(n, changed)) || null;
  if (undo) {
    const el = renderChangesNotice(undo);
    el.classList.add('in-file-card');
    card.querySelector('.file-changes-head').appendChild(el);
  }
  bodyEl.appendChild(card);
  return undo;
}
