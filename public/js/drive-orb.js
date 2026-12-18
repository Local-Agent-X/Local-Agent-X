// Drive mode's orb page (public/drive-orb.html): follows one chat's live
// events and shows them the way the orb overlay does — the sphere's state and
// its emoji/text morphs, a pill with what the agent is doing, and the reply's
// latest words in a bubble. Opened by the desktop app with ?session=<id>
// (desktop/src/drive-orb.ts); listens on the same /ws/chat socket the chat
// page uses, so nothing on the server is specific to it.

import { bubbleText, toolLabel } from './drive-orb/text.js';

const params = new URLSearchParams(location.search);
const sessionId = params.get('session') || '';
const token = params.get('token') || localStorage.getItem('lax_token') || sessionStorage.getItem('lax_token') || '';
const desktop = window.desktop && window.desktop.driveOrb;

const label = document.getElementById('label');
const bubble = document.getElementById('bubble');
let ws = null;
let reply = '';

function sphere() { return window.VoiceSphere || null; }

function setLabel(text) { label.textContent = text; label.title = text; }

function showReply() {
  const text = bubbleText(reply);
  bubble.hidden = !text;
  bubble.textContent = text;
}

function onEvent(ev) {
  const s = sphere();
  switch (ev.type) {
    case 'chat_op_started':
      reply = '';
      showReply();
      setLabel('Working');
      if (s) s.setState('thinking');
      break;
    case 'stream':
      if (typeof ev.delta === 'string') { reply += ev.delta; showReply(); }
      break;
    case 'tool_start':
      setLabel(toolLabel(ev.toolName, ev.args));
      break;
    case 'tool_end':
      setLabel('Working');
      break;
    case 'visual':
      if (s && typeof s.handleDirective === 'function') s.handleDirective({ kind: ev.kind, value: ev.value, durationMs: ev.durationMs });
      break;
    case 'approval_requested':
      setLabel('Needs your OK in Agent X');
      break;
    case 'done':
      setLabel('Ready');
      if (s) s.setState('idle');
      break;
    case 'stopped':
      setLabel('Stopped');
      if (s) s.setState('idle');
      break;
    case 'error':
      setLabel('Something went wrong');
      if (s) s.setState('idle');
      break;
  }
}

function connect() {
  if (!sessionId) { setLabel('Open a chat in Agent X first'); return; }
  ws = new WebSocket(`ws://${location.host}/ws/chat`, ['lax-auth', token]);
  ws.onopen = () => ws.send(JSON.stringify({ type: 'subscribe', sessionId }));
  ws.onmessage = (m) => {
    let msg;
    try { msg = JSON.parse(m.data); } catch { return; }
    if (msg && msg.type === 'event' && msg.sessionId === sessionId && msg.event) onEvent(msg.event);
  };
  ws.onclose = () => { ws = null; setTimeout(connect, 1000); };
}

document.getElementById('stop').addEventListener('click', () => {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'stop', sessionId }));
});
document.getElementById('back').addEventListener('click', () => { if (desktop) desktop.exit(); });

// Clicks pass through the window except over the orb, the pill and the
// bubble: the desktop app forwards mouse moves so the page can say when the
// pointer is over one of them.
let overHit = false;
document.addEventListener('mousemove', (e) => {
  const over = !!(e.target && e.target.closest && e.target.closest('.hit'));
  if (over !== overHit) { overHit = over; if (desktop) desktop.mouseThrough(!over); }
});

function start() {
  const s = sphere();
  if (s) { s.show('floating'); s.setState('idle'); }
  connect();
}
// voice-sphere.js is a module loaded just before this one; modules run in order.
start();
