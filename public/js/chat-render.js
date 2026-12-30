// ── Chat: Rendering (renderMessages + auto-scroll) ──
//
// The full-thread DOM-rendering side of the chat thread:
//   - autoScroll                  — single source of truth for "should I scroll to bottom?"
//   - renderMessage               — per-message DOM builder (one of: user, worker,
//                                   finalized assistant, live synth from store).
//                                   Takes ctx.parent for the synth case so the rerender
//                                   path can build into a detached fragment.
//   - renderMessages              — full DOM rebuild loop over renderMessage
//   - _applyPinBottom             — ChatGPT-style reserved-room pin on the last assistant
//
// The in-place / incremental update paths (live bubble swap, finalize, append,
// inject) live in chat-render-live.js, which loads AFTER this file and reuses
// renderMessage / autoScroll / _applyPinBottom from here.
//
// Extracted from chat.js.
//
// External deps from chat.js / shared.js:
//   - apiFetch, esc, md, normalizeMd, _fixMd  (shared.js)
//   - activeChat, saveChats                   (app.js)
//   - pendingUploads, userScrolledUp          (chat.js — closure-bound at call time)
//   - ChatStreamStore                          (chat-stream-store.js — per-session stream state)
//   - addMessageEl, appendStaticWorkerBubble, appendToolCardGrouped
//                                             (chat-helpers.js / chat-tool-cards.js — auto-window)

// The last on-screen CONTENT element — the streaming bubble's body while a
// turn runs, else the final message's body. Distinct from the scroll
// container's bottom because the last assistant reserves a viewport of empty
// room (.pin-bottom min-height) so its prompt can sit at the top; that reserved
// space must NOT count as "content", or the follow math chases empty pixels.
function _lastContentEl(el) {
  const liveBody = el.querySelector('.msg.assistant[data-live="1"] .msg-body');
  if (liveBody) return liveBody;
  const msgs = el.querySelectorAll('.msg');
  const last = msgs[msgs.length - 1];
  if (!last) return null;
  return last.querySelector('.msg-body') || last;
}

// Pixels the newest content sits BELOW the visible bottom of the scroller:
// ~0 while following, negative when the reply fits with reserved room to spare,
// large positive once the reader has scrolled up into history.
function _distFromContentBottom(el) {
  const c = _lastContentEl(el);
  if (!c) return 0;
  return Math.round(c.getBoundingClientRect().bottom - el.getBoundingClientRect().bottom);
}

// Sticky-follow auto-scroll. Keeps the newest streamed line just above the
// bottom edge while the reader is parked at the bottom (userScrolledUp === false
// — chat-ws.js flips it from the scroll listener). Content-aware: a SHORT reply
// stays anchored where it is (the reserved .pin-bottom room shows below, no
// scroll), and only a reply that overflows the viewport actually tracks the
// tail — so a long streaming answer no longer "stops" once it runs off-screen.
// The reader scrolling up disengages it; scrolling back to the bottom
// re-engages it. Also refreshes the jump-to-bottom button after any content
// change (growth doesn't fire a scroll event on its own).
function autoScroll() {
  const el = document.getElementById('messages');
  if (!el) return;
  if (!userScrolledUp) {
    const overflow = _distFromContentBottom(el);
    if (overflow > 0) el.scrollTop += overflow;
  }
  if (typeof window._syncScrollBottomBtn === 'function') window._syncScrollBottomBtn();
}

// Voice state
let voiceEnabled = false, isListening = false, isSpeaking = false;
let mediaRecorder = null, audioChunks = [], audioContext = null;
let ttsQueue = [], ttsSentenceBuffer = '', currentAudioSource = null;

// _buildLiveAssistantInto, _updateActivityOutcome, _renderAssistantToolArtifacts
// live in chat-render-artifacts.js (must load before this file). They build the
// in-flight assistant bubble and its tool-card/chip/progress/approval artifacts.

// Render one row from activeChat.messages[] (or the synthetic live row from
// store). Returns the appended DOM node, or null. Appends to #messages by
// default; ctx.parent overrides for the synth case so rerenderLiveMessage can
// build into a detached fragment.
//
// ctx: {
//   parent?:     HTMLElement  // override append target (synth case only)
//   isLiveSynth?: boolean     // render the live row from ctx.store
//   store?:      object       // ChatStreamStore entry (synth case)
// }
function renderMessage(msg, ctx) {
  ctx = ctx || {};
  if (ctx.isLiveSynth) {
    const parent = ctx.parent || document.getElementById('messages');
    return _buildLiveAssistantInto(parent, ctx.store);
  }
  if (!msg) return null;
  // A spawned agent's report is the model's input, not a reply (chat-ws-handler-misc.js).
  if (typeof isAgentReportRow === 'function' && isAgentReportRow(msg)) return null;
  if (msg.role === 'user') {
    const displayText = msg.attachments ? msg.content.replace(/^Attached files:\n[\s\S]*?\n\n/, '') : msg.content;
    // A build decision the engine posted to its lead is not drawn (chat-app-message.js).
    if (typeof laxAppMessage !== 'undefined' && laxAppMessage.hidden(displayText)) return null;
    // A message sent from the phone carries its pictures as `images` (chat-message-echo.js).
    const attachments = typeof userRowAttachments === 'function' ? userRowAttachments(msg) : msg.attachments;
    const userEl = addMessageEl('user', displayText, attachments, msg.timestamp);
    // Another Agent X's or an approved app's message is drawn as from it (chat-peer-message.js).
    const peer = typeof laxPeerMessage !== 'undefined' && typeof activeChat !== 'undefined' && activeChat ? laxPeerMessage.of(activeChat.id, displayText) : null;
    if (userEl && peer) return laxPeerMessage.apply(userEl, peer);
    // A message the app sent (a collab's brief) is drawn as one line (chat-app-message.js).
    const appNote = typeof laxAppMessage !== 'undefined' ? laxAppMessage.summaryOf(displayText) : null;
    if (userEl && appNote) return laxAppMessage.apply(userEl, displayText, appNote);
    // Pending mid-turn inject: dim the bubble until the server's
    // inject_consumed event drops _queueState. See chat-send.js inject
    // path + chat-ws-handler.js inject_consumed branch. The injectId stamp
    // lets inject_consumed un-dim this exact node in place instead of
    // rebuilding the whole thread. A message sent to start a turn has its own
    // id: a command that a Stop held back is offered "Send now" under it.
    const sentId = msg._injectId || msg._clientMessageId;
    if (userEl && sentId) userEl.dataset.injectId = sentId;
    if (userEl && msg._queueState === 'queued') userEl.classList.add('queued');
    if (userEl && sentId && window.laxSendNow && activeChat) window.laxSendNow.attach(userEl, activeChat.id, sentId);
    return userEl;
  }
  if (msg.role === 'assistant' && msg._worker) {
    // Persisted worker bubble — render with the same styling as a live
    // worker_stream bubble, just static. Skip the regular assistant
    // path so the agent's pin-bottom and tool-card logic doesn't apply.
    return appendStaticWorkerBubble(msg._opId, msg.content || '', msg._taskHint, msg._workerStatus);
  }
  if (msg.role === 'assistant' && (msg.content || msg._tools || msg._chips || msg._approvals || msg._notices || msg._stopNote || msg._reasoning || msg._blocks)) {
    const hasBlocks = Array.isArray(msg._blocks) && msg._blocks.length > 0;
    // Block-timeline rows carry their text inside _blocks — pass an empty
    // body to addMessageEl so the content isn't rendered twice.
    const node = addMessageEl('assistant', hasBlocks ? '' : (msg.content || ''), null, msg.timestamp);
    // Client-only receipts (secret cancel/save confirmations pushed by
    // secret-modal.js) are trailing one-liners, not answers — tag them so
    // _applyPinBottom never hands them the ~100vh streaming-room reservation.
    if (node && msg._localNote) node.classList.add('local-note');
    const lastBody = node ? node.querySelector('.msg-body') : null;
    if (lastBody && hasBlocks) {
      // Persisted timeline: thinking / text / inline injects in arrival
      // order, all Thinking blocks collapsed so the finished answer leads.
      renderTimelineBlocks(lastBody, msg._blocks, { live: false });
    } else if (lastBody && msg._reasoning) {
      // Legacy flat row — one "Thinking" block pinned above the answer.
      prependReasoningBlock(lastBody, msg._reasoning, false);
    }
    _renderAssistantToolArtifacts(lastBody || node, {
      toolEvents: msg._tools || [],
      blocks: hasBlocks ? msg._blocks : null,
      chips: msg._chips || [],
      progressByTool: msg._progressByTool || {},
      approvals: msg._approvals || [],
      notices: msg._notices || [],
      stopNote: msg._stopNote || null,
      turnEnd: msg._turnEnd || null,
    });
    appendReadAloudBtn(node, msg);
    return node;
  }
  return null;
}

// Add a 🔊 read-aloud button to a finalized assistant bubble's footer, wired to
// speakBubble (chat-voice-tts.js), which speaks the bubble's rendered text via
// the browser voice the user picked in Settings. Owns the speakable test so
// both paint paths (renderMessage, finalizeLiveMessageInPlace) agree on which
// bubbles get one: a tool-only / approval-only row and a client-side receipt
// have nothing to read. Idempotent — skips if the button (or a footer/body)
// is already absent/present. Fails soft so a TTS-less environment never breaks
// message rendering.
function appendReadAloudBtn(node, msg) {
  try {
    if (!node || !msg || msg._localNote || !('speechSynthesis' in window)) return;
    if (!msg.content && !(Array.isArray(msg._blocks) && msg._blocks.length > 0)) return;
    const footer = node.querySelector('.msg-footer');
    const body = node.querySelector('.msg-body');
    if (!footer || !body || footer.querySelector('.read-aloud-btn')) return;
    const btn = document.createElement('button');
    btn.className = 'read-aloud-btn';
    btn.type = 'button';
    btn.title = 'Read aloud';
    btn.setAttribute('aria-label', 'Read this response aloud');
    btn.setAttribute('aria-pressed', 'false');
    btn.textContent = '🔊';
    btn.addEventListener('click', () => {
      if (typeof speakBubble === 'function') speakBubble(btn, body);
    });
    footer.appendChild(btn);
  } catch (e) { console.error('[chat] read-aloud button render error:', e); }
}

function renderMessages() {
  const el = document.getElementById('messages');
  if (!el) return;
  // Entry renders (chat switch / first paint) want to land on the latest
  // message. In-place rebuilds (turn finalize, mid-stream inject, bg-op nudge,
  // server sync) must NOT move the viewport — the reader is already anchored to
  // their prompt at the top, and yanking to scrollHeight here is exactly what
  // made every completed turn lurch. The flag is set by the entry points
  // (selectChat / init_chat) and consumed here; the default is "hold position".
  const scrollToBottom = !!window._chatScrollBottomNext;
  window._chatScrollBottomNext = false;
  const prevScrollTop = el.scrollTop;
  // Read before the wipe: every row the rebuild adds runs autoScroll, which
  // re-reads "scrolled up" from the half-built list, where a reader far up
  // is a short distance from its end and reads as following.
  const wasFollowing = !userScrolledUp;
  if (!activeChat || activeChat.messages.length === 0) {
    // Empty-state markup is owned by home-launcher.js (single source of truth
    // for both the classic hero and the flag-gated command-center layout).
    const sub = activeChat ? 'Start your conversation below.' : 'Select a chat or start a new one.';
    if (typeof window.renderEmptyInto === 'function') {
      window.renderEmptyInto(el, sub);
    } else {
      el.innerHTML = `<div id="empty"><div class="home-hero" data-home="classic"><h2>LOCAL AGENT X</h2><p>${sub}</p></div></div>`;
    }
    _liveMessageNodes.clear();
    return;
  }

  // The live (in-flight) assistant row is NOT in activeChat.messages[]
  // during a turn — it lives only in ChatStreamStore. Synthesize it at
  // the captured anchor; the iteration places it between the persisted
  // rows at the right slot.
  const store = ChatStreamStore.get(activeChat.id);
  const streaming = ChatStreamStore.isStreaming(activeChat.id);
  const anchor = (streaming && store && store.liveAnchorIndex >= 0)
                 ? store.liveAnchorIndex : -1;

  // Window the rebuild: entry renders paint only the tail (scrollToBottom
  // doubles as the entry signal — see chat-render-window.js); in-place
  // rebuilds keep whatever history the reader already expanded.
  const windowStart = (typeof _resolveWindowStart === 'function')
    ? _resolveWindowStart(activeChat, scrollToBottom, anchor) : 0;

  // The Map points at DOM nodes we're about to wipe; clear and let the loop
  // re-populate it when it renders the synth row.
  _liveMessageNodes.clear();
  // A playing video survives the rebuild too (chat-render-open-state.js).
  const media = typeof captureMedia === 'function' ? captureMedia(el) : null;
  el.innerHTML = '';
  if (typeof _appendEarlierSentinel === 'function') _appendEarlierSentinel(el, activeChat);
  for (let i = windowStart; i < activeChat.messages.length; i++) {
    if (i === anchor) {
      const liveNode = renderMessage(null, { parent: el, isLiveSynth: true, store });
      if (liveNode) _liveMessageNodes.set(activeChat.id, liveNode);
    }
    renderMessage(activeChat.messages[i], { parent: el });
  }
  // Anchor at end-of-array — live row goes after every persisted row.
  if (streaming && store && anchor === activeChat.messages.length) {
    const liveNode = renderMessage(null, { parent: el, isLiveSynth: true, store });
    if (liveNode) _liveMessageNodes.set(activeChat.id, liveNode);
  }
  if (media) carryMedia(media, el);
  _applyPinBottom(el);
  if (scrollToBottom) {
    // Entry: defer one frame so the browser applies pin-bottom's min-height
    // before we read scrollHeight — otherwise scrollHeight reflects the
    // pre-pin layout and the scroll lands short, leaving the chat flush at
    // the top of the viewport on re-entry.
    requestAnimationFrame(() => { el.scrollTop = el.scrollHeight; });
  } else {
    // In-place rebuild: hold the reader's scroll position. The prompt was
    // anchored to the top at send time and stays there straight through
    // finalize — no lurch when the turn completes.
    el.scrollTop = prevScrollTop;
    // A reader who was following the end keeps following it: rows the rebuild
    // added below the fold (a worker finishing) are brought into view. One who
    // had scrolled up stays where they were.
    userScrolledUp = !wasFollowing;
    autoScroll();
  }
}

// Pin the latest assistant message so it carries the reserved viewport-
// height of room below it (ChatGPT-style). Strip the pin from every other
// assistant first — without this, a sequence of thread updates would leave
// pin-bottom on every prior assistant and stack ~100vh of reserved space
// between every pair of replies. Only reserve the room when the last
// assistant is also the last message overall: if a user message follows it
// (e.g. mid-stream inject), the reserved space would pad an empty assistant
// body and push the inject to the bottom of the viewport with a gap above.
function _applyPinBottom(el) {
  const allAssistant = el.querySelectorAll('.msg.assistant');
  allAssistant.forEach(m => m.classList.remove('pin-bottom'));
  // Local-note receipts (secret cancel/save confirmations in older chats) are
  // trailing one-liners, not answers. Pinning one reserves a full viewport of
  // dead space beneath it and glues the cluster above it to the bottom of the
  // scroll region, so a note is never the pin target. It still counts as the
  // last message: a reply with a receipt after it is not the tail, and pinning
  // that reply opened a viewport of blank space between the two.
  const isNote = m => m.classList.contains('local-note');
  const realAssistant = Array.from(allAssistant).filter(m => !isNote(m));
  const lastAssistant = realAssistant[realAssistant.length - 1];
  if (!lastAssistant) return;
  const msgs = el.querySelectorAll('.msg');
  if (msgs[msgs.length - 1] === lastAssistant) {
    lastAssistant.classList.add('pin-bottom');
  }
  // Last-turn recovery controls ("Regenerate" / "Edit & resend") — attach to
  // the LAST real assistant bubble's footer only. appendLastTurnControls is
  // self-gating: it renders nothing while streaming (a retract would 409 and
  // sendMessage would re-route to inject) and is idempotent on re-render.
  const footer = lastAssistant.querySelector('.msg-footer');
  if (footer && typeof appendLastTurnControls === 'function') {
    try { appendLastTurnControls(footer); } catch (e) { console.error('[chat] last-turn controls render error:', e); }
  }
}
