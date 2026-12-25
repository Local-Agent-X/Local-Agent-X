// ── Chat: the reply's step list and its recap ──
//
// Under a reply that did multi-step work: the step list the agent keeps with
// update_plan (or the task_* tools), live as the steps tick over, and at the end
// the recap it closes the turn with (wrap_up): two or three sentences and, when the
// next move is the user's, one question with answer buttons. A button only sends
// its words as the user's next message, and only the latest reply shows them.
//
// Data: the turn's tool events. Every task tool's tool_end carries the session's
// whole list as metadata.plan, so the newest one is the list; wrap_up's carries
// metadata.wrapUp. The live event and the reloaded row both carry metadata, so the
// list and the box are a pure function of the turn's tool events and repaint
// identically. The phone draws the same from the same data (agentxos progress.ts).
// The two tools themselves are bookkeeping, not activity: isProgressTool keeps
// them out of the "Agent activity" group.
//
// Also the offers it makes (session_start's metadata.sessionOffer): a separate task
// as a card the user taps to start it in a chat of its own, linked to this one.
// The tap is the only thing that starts it (POST /api/sessions/start).
//
// External deps (resolved at call time): esc (shared.js), sendMessage (chat-send.js),
// apiFetch, chats, saveChats, renderSidebar, selectChat, activeChat (chat.js).

const _PROGRESS_TOOLS = new Set(['update_plan', 'wrap_up', 'session_start']);

function isProgressTool(name) {
  return _PROGRESS_TOOLS.has(name);
}

function _lastEventWith(toolEvents, key) {
  let found = null;
  for (const t of toolEvents || []) {
    if (t && t.type === 'end' && t.metadata && t.metadata[key]) found = t;
  }
  return found;
}

function _lastMetadata(toolEvents, key) {
  const event = _lastEventWith(toolEvents, key);
  return event ? event.metadata[key] : null;
}

// The turn's newest step list; null when the turn kept none.
function planOf(toolEvents) {
  const plan = _lastMetadata(toolEvents, 'plan');
  if (!Array.isArray(plan)) return null;
  const steps = plan.filter((s) => s && typeof s.text === 'string' && s.text);
  return steps.length > 0 ? steps : null;
}

// The turn's recap; null when it closed with none.
function wrapUpOf(toolEvents) {
  const w = _lastMetadata(toolEvents, 'wrapUp');
  return w && typeof w.recap === 'string' && w.recap ? w : null;
}

// The end of a reply: its step list, the recap that closes it, and the tasks
// it offered. Drawn under everything else the turn did (approvals, notices),
// where the reader ends up. `turnEnd` is how a turn ended when it ended before
// finishing: 'error' (the run failed) or 'stopped' (the person or a limit
// stopped it); null for a turn that finished or is still running. A cut-off
// turn never reached its recap, so the list would keep a step "in progress"
// that nothing is doing and the reader had no word on what to do next
// (2026-12-16): its unfinished step is drawn stopped, and a note says so.
function renderReplyClose(bodyEl, toolEvents, turnEnd) {
  const wrap = wrapUpOf(toolEvents);
  const cut = wrap ? null : (turnEnd === 'error' || turnEnd === 'stopped' ? turnEnd : null);
  let steps = planOf(toolEvents);
  if (steps && cut) steps = steps.map((s) => (s.status === 'in_progress' ? { ...s, status: 'stopped' } : s));
  if (steps) bodyEl.appendChild(renderPlanList(steps));
  if (wrap) bodyEl.appendChild(renderWrapUp(wrap, _lastEventWith(toolEvents, 'wrapUp').toolCallId));
  const note = cut ? renderCutOff(cut, steps) : null;
  if (note) bodyEl.appendChild(note);
  for (const offer of sessionOffersOf(toolEvents)) bodyEl.appendChild(renderSessionOffer(offer));
}

const _STEP_MARK = { completed: '✓', in_progress: '●', stopped: '■', failed: '✕', pending: '○' };

function renderPlanList(steps) {
  const el = document.createElement('div');
  el.className = 'chat-plan';
  const done = steps.filter((s) => s.status === 'completed').length;
  el.innerHTML =
    `<div class="chat-plan-head">Steps <span>${done} of ${steps.length}</span></div>` +
    steps.map((s) => {
      const status = _STEP_MARK[s.status] ? s.status : 'pending';
      return `<div class="chat-plan-step ${status}"><span class="chat-plan-mark">${_STEP_MARK[status]}</span><span>${esc(s.text)}</span></div>`;
    }).join('');
  return el;
}

// What a cut-off turn tells the reader: that nothing is running, where it
// stopped, and how to pick up. A stop with no step left undone needs no note
// (the person stopped a turn that had nothing more to do); an error always
// gets one. The Continue button is an answer button like the recap's: it sends
// its words, and only the latest reply shows it.
function renderCutOff(cut, steps) {
  const open = (steps || []).find((s) => s.status === 'stopped') || (steps || []).find((s) => s.status === 'pending');
  if (cut === 'stopped' && !open) return null;
  const why = cut === 'error' ? 'Stopped by the error above' : 'Stopped';
  const where = open ? `, at “${esc(open.text)}”` : '';
  const el = document.createElement('div');
  el.className = 'chat-wrapup chat-cutoff';
  el.innerHTML =
    '<div class="chat-wrapup-question">' +
    `<div class="chat-wrapup-ask">${why}${where}. Nothing is running now.</div>` +
    '<div>Send “continue” to pick up from here.</div>' +
    '<div class="chat-wrapup-actions"></div>' +
    '</div>';
  el.querySelector('.chat-wrapup-actions').appendChild(_answerButton('Continue', 'continue', true));
  return el;
}

// A button that sends `words` as the user's next message. `answer` names a
// recap's option by its call: what is drawn may be a masked copy, and the server
// sends the agent's own words (src/session/stored-offer.ts).
function _answerButton(label, words, primary, answer) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'chat-wrapup-action' + (primary ? ' primary' : '');
  btn.textContent = label;
  btn.addEventListener('click', () => {
    const input = document.getElementById('msg-input');
    if (!input || typeof window.sendMessage !== 'function') return;
    input.value = words;
    window.sendMessage({ fromApp: true, ...(answer ? { answer } : {}) });
  });
  return btn;
}

// The recap is the reply's closing answer, so it reads as the reply's last
// paragraph (markdown, like the reply above it); only the question and its
// buttons sit in a box.
function renderWrapUp(wrap, callId) {
  const el = document.createElement('div');
  el.className = 'chat-wrapup';
  const actions = wrap.ask && Array.isArray(wrap.actions) ? wrap.actions.filter((a) => typeof a === 'string' && a) : [];
  const recap = typeof md === 'function' ? md(wrap.recap) : esc(wrap.recap);
  // The document the recap is about (wrap_up's `open`): read beside the chat.
  const doc = typeof wrap.open === 'string' && wrap.open ? wrap.open : '';
  el.innerHTML =
    `<div class="chat-wrapup-recap">${recap}</div>` +
    (doc ? `<button type="button" class="chat-wrapup-doc" data-wrapup-doc="${esc(doc)}" title="Read ${esc(doc)} beside the chat">Read ${esc(doc)}</button>` : '') +
    (wrap.ask
      ? '<div class="chat-wrapup-question">' +
        `<div class="chat-wrapup-ask">${esc(wrap.ask)}</div>` +
        (actions.length ? '<div class="chat-wrapup-actions"></div>' : '') +
        '</div>'
      : '');
  const docBtn = el.querySelector('[data-wrapup-doc]');
  if (docBtn) docBtn.addEventListener('click', () => { if (window.laxOverview && window.laxOverview.showDoc) window.laxOverview.showDoc(doc); });
  const row = el.querySelector('.chat-wrapup-actions');
  actions.forEach((label, i) => row.appendChild(_answerButton(label, label, i === 0, callId ? { callId, option: i } : null)));
  return el;
}

// Every offer the turn made, in order.
function sessionOffersOf(toolEvents) {
  return (toolEvents || [])
    .map((t) => {
      const offer = t && t.type === 'end' && t.metadata && t.metadata.sessionOffer;
      // The call that made it: how the tap names the offer to the server.
      return offer && t.toolCallId ? { ...offer, toolCallId: t.toolCallId } : offer;
    })
    .filter((o) => o && typeof o.title === 'string' && o.title && typeof o.brief === 'string' && o.brief);
}

// chats and activeChat are app-state.js's script-level bindings, not window properties.
function _chatList() {
  return typeof chats !== 'undefined' && Array.isArray(chats) ? chats : [];
}

function _startedChat(originId, title) {
  return _chatList().find((c) => c && c.startedFrom === originId && c.title === title) || null;
}

function _openButton(btn, chatId) {
  btn.textContent = 'Open';
  btn.disabled = false;
  btn.onclick = () => { if (typeof window.selectChat === 'function') window.selectChat(chatId); };
}

function renderSessionOffer(offer) {
  const el = document.createElement('div');
  el.className = 'chat-session-offer';
  el.innerHTML =
    `<div class="chat-session-offer-head"><span class="chat-session-offer-label">New chat</span> ${esc(offer.title)}</div>` +
    `<details class="chat-session-offer-brief" open><summary>Brief</summary><div>${esc(offer.brief)}</div></details>` +
    '<div class="chat-session-offer-row"><button type="button" class="chat-wrapup-action primary">Start</button></div>';
  const btn = el.querySelector('button');
  const originId = (typeof activeChat !== 'undefined' && activeChat && activeChat.id) || '';
  const prior = _startedChat(originId, offer.title);
  if (prior) { _openButton(btn, prior.id); return el; }
  btn.onclick = async () => {
    btn.disabled = true;
    btn.textContent = 'Starting…';
    try {
      const res = await apiFetch('/api/sessions/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: originId, ...(offer.toolCallId ? { toolCallId: offer.toolCallId } : {}), title: offer.title, brief: offer.brief, ...(offer.folder ? { folder: offer.folder } : {}) }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
      if (!_startedChat(originId, data.title)) {
        _chatList().unshift({ id: data.sessionId, title: data.title, messages: [], createdAt: Date.now(), updatedAt: Date.now(), startedFrom: originId });
        saveChats();
        renderSidebar();
      }
      _openButton(btn, data.sessionId);
    } catch (e) {
      btn.disabled = false;
      btn.textContent = 'Start';
      el.querySelector('.chat-session-offer-row').insertAdjacentHTML('beforeend', `<span class="chat-session-offer-error">Couldn't start it: ${esc(e.message)}</span>`);
    }
  };
  return el;
}
