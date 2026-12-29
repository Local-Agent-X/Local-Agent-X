// ── App IDE — WebSocket event handler ──
// Routes chat-WS events scoped to the IDE's session into status updates,
// tool-card mutations, agent tracking, and the assistant text bubble.
// State + lifecycle in apps-ide.js; tool cards + preview in
// apps-ide-tools-files.js; agent panel in apps-ide-agents.js.

// The chat socket the listener is on. chat-ws.js makes a new one per reconnect.
let _ideWsSocket = null;
// What this visit to the editor has already drawn, so the server's replay
// after a reconnect adds only what was missed.
let _ideHeard = null;

// Entering the editor: listen, with nothing drawn yet.
function ideAttachWsListener() {
  _ideHeard = { opId: null, drawn: new Set(), replaying: false, turnAtOpen: null };
  ideListenOnChatSocket();
}

// chat-ws.js calls this each time a chat socket opens. While the editor is
// open, its listener moves to that socket and its session is subscribed there.
function ideOnChatSocketOpen() {
  if (!_ideSessionId || !_ideWsHandler) return;
  ideListenOnChatSocket();
  _ideHeard.replaying = true;
  _ideHeard.turnAtOpen = ideTurnUnfinished() ? _ideStartTime : null;
  chatWs.send(ChatStreamStore.subscribeFrame(_ideSessionId));
}

function ideTurnUnfinished() {
  return _ideStreaming || !!document.getElementById('ide-assistant-active');
}

// True when a frame repeats something already drawn. A subscribe replays the
// running turn from its start: its text comes as a wipe and a refill, but its
// tool calls and errors come again as they were.
function ideAlreadyDrawn(ev) {
  if (ev.type === 'chat_op_started' && ev.opId !== _ideHeard.opId) {
    _ideHeard.opId = ev.opId;
    _ideHeard.drawn.clear();
  }
  let key = null;
  if (ev.type === 'tool_start' || ev.type === 'tool_end') key = ev.toolCallId && ev.type + ':' + ev.toolCallId;
  else if (ev.type === 'error') key = 'error:' + (ev.message || ev.error);
  if (!key) return false;
  // The same error can be a new one outside a replay (a retry that failed again).
  const repeat = _ideHeard.drawn.has(key) && (ev.type !== 'error' || _ideHeard.replaying);
  _ideHeard.drawn.add(key);
  return repeat;
}

// The editor still shows a turn as running, but its end may have been missed:
// the server keeps a finished turn for replay only a few minutes, and not
// across a restart. Ask whether the turn is running; when it is not, show the
// saved conversation if it holds the reply, and stop waiting either way.
async function ideSettleMissedTurn(startTime) {
  const sessionId = _ideSessionId;
  const heard = _ideHeard;
  const stillWaiting = () => _ideHeard === heard && _ideSessionId === sessionId
    && _ideStartTime === startTime && ideTurnUnfinished();
  if (!stillWaiting()) return;
  const id = encodeURIComponent(sessionId);
  const status = await apiFetch('/api/chats/' + id + '/status');
  if (!status.ok || (await status.json()).active) return;
  const saved = await apiFetch('/api/sessions/' + id);
  if (!saved.ok) return;
  const messages = (await saved.json()).messages || [];
  if (!stillWaiting()) return;

  const msgs = document.getElementById('ide-chat-messages');
  const asked = msgs && [...msgs.querySelectorAll('.ide-msg.user')].pop();
  const lastUser = messages.filter(m => m.role === 'user').pop();
  const last = messages[messages.length - 1];
  // The saved text has the editor's instructions in front of what was typed.
  const replied = !!last && last.role === 'assistant' && !!lastUser && typeof lastUser.content === 'string'
    && (!asked || lastUser.content.trim().endsWith((asked.dataset.rawText || '').trim()));

  _ideStreaming = false;
  _ideContent = '';
  ideStopTimer();
  const activeEl = document.getElementById('ide-assistant-active');
  if (replied && msgs) {
    msgs.innerHTML = '';
    ideLoadHistory();
    ideSetStatus('done', 'Done');
  } else {
    if (activeEl) {
      const thinking = activeEl.querySelector('.ide-thinking');
      if (thinking) thinking.remove();
      activeEl.removeAttribute('id');
    }
    ideSetStatus('error', 'The connection dropped and no reply was saved. Send your message again.');
  }
  ideEnableInput();
  ideRefreshPreview();
  ideLoadFiles();
}

function ideCheckMissedTurn(startTime) {
  ideSettleMissedTurn(startTime).catch(err => console.warn('[ide] could not check the turn after a reconnect:', err));
}

function ideListenOnChatSocket() {
  if (_ideWsSocket && _ideWsHandler) _ideWsSocket.removeEventListener('message', _ideWsHandler);
  const ws = typeof chatWs !== 'undefined' ? chatWs : null;
  const handler = function(e) {
    // A socket chat-ws.js has retired can still deliver, and so can one the
    // editor was on before it was left: only the current pair counts.
    if (chatWs !== ws || _ideWsHandler !== handler) return;
    try {
      const msg = JSON.parse(e.data);
      if (msg.sessionId !== _ideSessionId) return;
      if (msg.type === 'session_snapshot') {
        // Sent after a subscribe's replay: a turn still unfinished now is
        // either running or ended too long ago to be replayed.
        const turn = _ideHeard.turnAtOpen;
        _ideHeard.replaying = false;
        _ideHeard.turnAtOpen = null;
        if (turn !== null) ideCheckMissedTurn(turn);
        return;
      }
      if (msg.type !== 'event') return;
      const ev = msg.event;
      // The op log's own copy of the turn (reconnect_op) goes over the same
      // ground as the subscribe's replay, with less text and an end that can
      // arrive ahead of the live one. It is only a reason to check.
      if (msg._opId) {
        if (ev.type === 'done') ideCheckMissedTurn(_ideStartTime);
        return;
      }
      if (ideAlreadyDrawn(ev)) return;
      switch (ev.type) {
        case 'stream':
          // Two stream-event shapes from the canonical loop:
          // (1) { delta: "..." } — incremental append
          // (2) { replace: true, text: "..." } — full-content replace (used
          //     when an adapter rewrites the streaming buffer mid-stream,
          //     e.g. tool-call-text-extractor cleanup). The IDE used to
          //     treat every event as #1 and did `_ideContent += ev.delta`
          //     — for replace events that's `_ideContent += undefined`
          //     which appends the literal string "undefined" to the
          //     bubble. Two replaces in a row produced "undefinedundefined"
          //     in chat. Now we dispatch on shape.
          if (ev.replace === true && typeof ev.text === 'string') {
            _ideContent = ev.text;
          } else if (typeof ev.delta === 'string') {
            _ideContent += ev.delta;
          }
          ideUpdateAssistantMsg(_ideContent);
          break;
        case 'tool_start':
          _ideToolCount++;
          ideSetStatus('working', ideToolLabel(ev.toolName, ev.args));
          ideAddToolCard(ev.toolName, ev.args, ev.riskLevel, ev.context);
          break;
        case 'tool_end': {
          ideFinishToolCard(ev.toolName, ev.result, ev.allowed !== false);
          const toolName = ev.toolName;
          if (['write','edit','build_app','bash'].includes(toolName)) {
            ideRefreshPreview();
            ideLoadFiles();
          }
          ideSetStatus('working', thinkingPhrase() + '…');
          break;
        }
        case 'mockup_edit_request':
          // The chat's Preview tab has the editor; this view does not.
          ideAddMessage('assistant', 'The mockup is ready for you to edit by hand. Leave this view and press Edit on the app: it opens there.');
          break;
        case 'done':
          _ideStreaming = false;
          _ideContent = '';
          const activeEl = document.getElementById('ide-assistant-active');
          if (activeEl) activeEl.removeAttribute('id');
          // If agents are still running, keep status as working
          if (ideHasActiveAgents()) {
            ideSetStatus('working', 'Agent working...');
          } else {
            ideStopTimer();
            ideSetStatus('done', 'Done (' + _ideToolCount + ' tool' + (_ideToolCount !== 1 ? 's' : '') + ')');
            ideEnableInput();
          }
          ideRefreshPreview();
          ideLoadFiles();
          break;
        case 'error': {
          _ideStreaming = false;
          _ideContent = '';
          ideStopTimer();
          ideStopAgentPolling();
          const errText = 'Error: ' + (ev.message || ev.error || 'Something went wrong');
          // Server-side dedup is the primary guard (emitErrorOnce), this is
          // the safety net against duplicate WS deliveries / fan-out paths.
          const msgs = document.getElementById('ide-chat-messages');
          const last = msgs && msgs.lastElementChild;
          const isDupe = last && last.classList.contains('assistant') && last.dataset && last.dataset.rawText === errText;
          if (!isDupe) ideAddMessage('assistant', errText);
          const statusText = ev.message || ev.error || 'Error';
          const statusEl = document.querySelector('#ide-status-bar .ide-status-text');
          if (!statusEl || statusEl.textContent !== statusText) ideSetStatus('error', statusText);
          ideEnableInput();
          break;
        }
      }
    } catch (err) { /* ignore */ }
  };
  _ideWsHandler = handler;
  _ideWsSocket = ws;
  if (ws) ws.addEventListener('message', handler);
}

function ideToolLabel(name, args) {
  if (typeof toolSummary === 'function') return toolSummary(name, args);
  switch (name) {
    case 'build_app': return 'Building app...';
    case 'write': return 'Writing ' + ((args && args.path) || 'file').split(/[/\\]/).pop();
    case 'edit': return 'Editing ' + ((args && args.path) || 'file').split(/[/\\]/).pop();
    case 'read': return 'Reading ' + ((args && args.path) || 'file').split(/[/\\]/).pop();
    case 'bash': return 'Running: ' + ((args && args.command) || '').slice(0, 40);
    case 'glob': return 'Searching files...';
    case 'grep': return 'Searching code...';
    default: return name + '...';
  }
}

function ideUpdateAssistantMsg(content) {
  let el = document.getElementById('ide-assistant-active');
  if (!el) {
    ideAddMessage('assistant', '', true);
    el = document.getElementById('ide-assistant-active');
  }
  if (!el) return;
  // First stream event: drop the thinking indicator so text can replace it
  const thinking = el.querySelector('.ide-thinking');
  if (thinking) thinking.remove();
  // Maintain a dedicated text node separate from tool cards so neither clobbers the other
  let textEl = el.querySelector('.ide-text');
  if (!textEl) {
    textEl = document.createElement('div');
    textEl.className = 'ide-text';
    el.insertBefore(textEl, el.firstChild);
  }
  textEl.innerHTML = typeof md === 'function' ? md(content) : content;
  const msgs = document.getElementById('ide-chat-messages');
  if (msgs) msgs.scrollTop = msgs.scrollHeight;
}
