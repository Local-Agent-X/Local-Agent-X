// Drive mode's orb page (public/drive-orb.html): follows one chat's live
// events and shows them the way the orb overlay does — the sphere's state and
// its emoji/text morphs, a pill with what the agent is doing, and the reply's
// latest words in a bubble. Opened by the desktop app with ?session=<id>
// (desktop/src/drive-orb.ts); listens on the same /ws/chat socket the chat
// page uses, so nothing on the server is specific to it.
//
// It also listens (drive-orb/voice.js): each sentence the user says while
// the orb is up goes to the chat as an inject, which steers the turn that is
// running or, when none is, starts one (src/chat-ws/inject-router.ts).

import { askLine, bubbleText, toolLabel } from './drive-orb/text.js?v=4';
import { isStopCommand, startListening } from './drive-orb/voice.js';

const params = new URLSearchParams(location.search);
const sessionId = params.get('session') || '';
const token = params.get('token') || localStorage.getItem('lax_token') || sessionStorage.getItem('lax_token') || '';
const desktop = window.desktop && window.desktop.driveOrb;

const label = document.getElementById('label');
const bubble = document.getElementById('bubble');
const micButton = document.getElementById('mic');
const HEARD_SHOWN_MS = 2000;
let ws = null;
let subscribed = false;     // the first subscribe went out
let reply = '';
let working = false;
let status = 'Ready';     // what the agent is doing
let heard = '';           // the user's words, shown over the status while they come in
let heardTimer = null;
let heardIsNote = false;  // the orb's own line in place of their words, unquoted
let ears = null;          // startListening's handle, once the mic is open
let earsOpening = false;  // startListening is on its way: a click must not start another
let muted = false;
// How the turn ended, when it was not simply done: a stop the user asked for
// ("Stopped") or a failure. A stopped or failed turn still ends with `done`,
// after an `error`, and that `done` must not paint over it.
let stopAsked = false;
let endNote = '';
// The question a waiting approval asks (Handler mode asks before a send, a
// purchase or a delete: src/drive-mode/confirm.ts), shown in place of the
// reply until it is answered. A spoken "yes" answers it.
let asking = '';
// The approval whose whole question is in the bubble. A yes names it, so the
// server never takes one to words this window had no room for.
let askedInFull = '';
let askedAt = 0;          // when that question came up
// Nobody reads a question and answers it faster: words that began sooner were
// meant for the one before it.
const READ_MS = 1000;
// The approvals still waiting, in the order they came: the bubble asks the last,
// and one settled gives its place to the one before it.
const waitingAsks = new Map();
// What the bubble asked when each sentence now being heard or transcribed
// began, oldest first: a yes answers what was on show when it was said, not a
// question that came up while its words were on their way.
let begunUnder = [];

function sphere() { return window.VoiceSphere || null; }

function render() {
  const text = heard ? (heardIsNote ? heard : `\u201c${heard}\u201d`) : status;
  label.textContent = text;
  label.title = text;
}

function setStatus(text) { status = text; render(); }

/** The pill's line when the agent is not working. */
function restingStatus() {
  if (!ears) return 'Ready';
  return muted ? 'Muted' : 'Listening';
}

function rest(sphereState) {
  working = false;
  setStatus(restingStatus());
  const s = sphere();
  if (s) s.setState(ears && !muted ? 'listening' : sphereState);
}

function showReply() {
  const text = asking || bubbleText(reply);
  // At the bottom (or nothing to scroll yet): follow the reply as it comes.
  const following = bubble.scrollHeight - bubble.scrollTop - bubble.clientHeight < 8;
  bubble.hidden = !text;
  bubble.textContent = text;
  bubble.classList.toggle('long', text.length > 120);
  // A question is read from its first word, and its reasons come first.
  bubble.classList.toggle('asking', !!asking);
  if (asking) bubble.scrollTop = 0;
  else if (following) bubble.scrollTop = bubble.scrollHeight;
}

const IN_THE_APP = 'Needs your OK in Agent X';

/** Put an approval's question in the bubble. One this window can't show whole
 *  is left to its card in the app, like one too long to say (`spoken` is ""). */
function ask(ev) {
  waitingAsks.delete(ev.approvalId);
  waitingAsks.set(ev.approvalId, ev);
  asking = ev.spoken === undefined ? askLine(ev.context) : ev.spoken;
  askedInFull = '';
  showReply();
  const whole = asking !== '' && bubble.scrollHeight <= bubble.clientHeight + 1;
  if (ev.spoken !== undefined && !whole) {
    asking = `${IN_THE_APP}.`;
    showReply();
    setStatus(IN_THE_APP);
    return;
  }
  askedInFull = ev.approvalId;
  askedAt = Date.now();
  setStatus(ears && !muted ? 'Say yes or no' : IN_THE_APP);
}

/** A card was answered or ran out: only its own question goes. */
function settled(ev) {
  const shown = [...waitingAsks.keys()].pop();
  if (!waitingAsks.delete(ev.approvalId) || shown !== ev.approvalId) return;
  const next = [...waitingAsks.values()].pop();
  if (next) { ask(next); return; }
  asking = '';
  askedInFull = '';
  showReply();
  setStatus(ev.approved ? 'Working' : 'Not done');
}

function onEvent(ev) {
  const s = sphere();
  switch (ev.type) {
    case 'chat_op_started':
      stopAsked = false;
      endNote = '';
      reply = '';
      showReply();
      working = true;
      setStatus('Working');
      if (s) s.setState('thinking');
      break;
    case 'stream':
      if (typeof ev.delta === 'string') { reply += ev.delta; showReply(); }
      break;
    case 'tool_start':
      setStatus(toolLabel(ev.toolName, ev.args));
      break;
    case 'tool_end':
      setStatus('Working');
      break;
    case 'visual':
      if (s && typeof s.handleDirective === 'function') s.handleDirective({ kind: ev.kind, value: ev.value, durationMs: ev.durationMs });
      break;
    case 'approval_requested':
      ask(ev);
      break;
    case 'approval_resolved':
    case 'approval_timeout':
      settled(ev);
      break;
    case 'done':
      rest('idle');
      if (endNote) setStatus(endNote);
      break;
    case 'stopped':
      endNote = 'Stopped';
      rest('idle');
      setStatus(endNote);
      break;
    case 'error':
      endNote = stopAsked ? 'Stopped' : 'Something went wrong';
      rest('idle');
      setStatus(endNote);
      break;
  }
}

function connect() {
  if (!sessionId) { setStatus('Open a chat in Agent X first'); return; }
  ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws/chat`, ['lax-auth', token]);
  // The orb may open in a chat that has just finished a turn. That turn is not
  // the orb's to show, so the first subscribe says it is held already
  // (src/chat-ws/replay.ts); a running one is replayed either way.
  ws.onopen = () => {
    ws.send(JSON.stringify({ type: 'subscribe', sessionId, ...(subscribed ? {} : { historyAsOf: Date.now() }) }));
    subscribed = true;
  };
  ws.onmessage = (m) => {
    let msg;
    try { msg = JSON.parse(m.data); } catch { return; }
    if (msg && msg.type === 'event' && msg.sessionId === sessionId && msg.event) onEvent(msg.event);
  };
  ws.onclose = () => { ws = null; setTimeout(connect, 1000); };
}

/** Stop the running turn: the pill's stop button and a spoken "stop". */
function stopTurn() {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  stopAsked = true;
  ws.send(JSON.stringify({ type: 'stop', sessionId }));
}

document.getElementById('stop').addEventListener('click', stopTurn);
document.getElementById('back').addEventListener('click', () => { if (desktop) desktop.exit(); });

// Clicks pass through the window except over the orb, the pill and the
// bubble: the desktop app forwards mouse moves so the page can say when the
// pointer is over one of them.
let overHit = false;
document.addEventListener('mousemove', (e) => {
  const over = !!(e.target && e.target.closest && e.target.closest('.hit'));
  if (over !== overHit) { overHit = over; if (desktop) desktop.mouseThrough(!over); }
});

function showHeard(text, holdMs, note = false) {
  heard = text;
  heardIsNote = note;
  clearTimeout(heardTimer);
  if (holdMs) heardTimer = setTimeout(() => { heard = ''; render(); }, holdMs);
  render();
}

/** A sentence the user said: to the chat, where it steers or starts a turn.
 *  `askedThen`: the approval whose whole question was on show when they began it. */
function say(text, askedThen) {
  showHeard(text, HEARD_SHOWN_MS);
  if (!ws || ws.readyState !== WebSocket.OPEN) { setStatus('Not connected to Agent X'); return; }
  if (isStopCommand(text)) { stopTurn(); return; }
  const injectId = `orb-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  // surface: the server gives this chat a drive turn only for the orb's
  // words; typed in Agent X's window it is an ordinary chat (drive-mode/turn-surface.ts).
  ws.send(JSON.stringify({ type: 'inject', sessionId, message: text, injectId, surface: 'drive-orb', ...(askedThen ? { asked: askedThen } : {}) }));
}

function onVoice(ev) {
  if (ev.kind === 'speaking') { begunUnder.push(Date.now() - askedAt < READ_MS ? '' : askedInFull); return; }
  // Every sentence ends in one of these, in the order they were said.
  const asked = ['final', 'dropped', 'missed'].includes(ev.kind) ? begunUnder.shift() : undefined;
  if (ev.kind === 'partial') showHeard(`${ev.text.toLowerCase()}\u2026`, 0);
  // Words were on show and never arrived: say so, or they just vanish.
  else if (ev.kind === 'dropped') { if (heard.endsWith('\u2026')) showHeard("Didn't catch that. Say it again?", HEARD_SHOWN_MS, true); }
  else if (ev.kind === 'missed') showHeard("Didn't catch that. Say it again?", HEARD_SHOWN_MS, true);
  else if (ev.kind === 'final') say(ev.text, asked);
  else if (ev.kind === 'error') { showHeard('', 0); notListening(ev.message); }
}

/** The mic is closed (voice.js closes it before saying so): the next click opens it afresh, unmuted. */
function notListening(why) {
  ears = null;
  begunUnder = [];
  muted = false;
  micButton.classList.add('off');
  micButton.title = 'Mute';
  if (!working) rest('idle');
  setStatus(`Can't hear you: ${why}`);
}

async function listen() {
  if (!sessionId || ears || earsOpening) return;
  earsOpening = true;
  try {
    ears = await startListening({ token, sessionId, on: onVoice, sphere: sphere() });
    micButton.classList.remove('off');
    if (!working) rest('idle');
  } catch (err) {
    notListening((err && err.message) || err);
  } finally {
    earsOpening = false;
  }
}

micButton.addEventListener('click', () => {
  if (!ears) { void listen(); return; }
  muted = !muted;
  ears.setMuted(muted);
  micButton.classList.toggle('off', muted);
  micButton.title = muted ? 'Unmute' : 'Mute';
  if (muted) showHeard('', 0);
  if (!working) rest('idle');
});
window.addEventListener('pagehide', () => { if (ears) ears.stop(); });

function start() {
  const s = sphere();
  if (s) { s.show('floating'); s.setState('idle'); }
  connect();
  void listen();
}
// voice-sphere.js is a module loaded just before this one; modules run in order.
start();
