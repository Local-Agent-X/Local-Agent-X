// An agent's Inbox tab on the hub (agent-page.js): the notes left for it by
// your other agents, your main agent and you, the ones it left for others,
// and a box to leave it one yourself. A note waits for the agent's next run
// or chat; marked urgent, it starts the agent now. Read and expired notes
// stay listed for a while; any can be deleted. The server is the record
// (/api/personal-agents/<id>/inbox, src/routes/agents/agent-inbox.ts).
//
// External deps: apiFetch (shared-api.js).

import { esc, timeAgo } from './helpers.js';

function stateOf(note) {
  if (note.expired) return 'expired unread';
  if (note.readAt) return 'read ' + timeAgo(note.readAt);
  return 'waiting';
}

function row(note, agentId, sent) {
  const who = sent ? 'To ' + esc(note.toName || 'another agent') : 'From ' + esc(note.from.kind === 'user' ? 'you' : note.from.name);
  return `<div class="hub-note-row${note.readAt ? '' : ' unread'}" data-note-id="${esc(note.id)}">
    <div class="hub-note-head"><span>${who}${note.urgent ? ' · urgent' : ''}</span><span class="hub-note-when">${esc(timeAgo(note.createdAt))} · ${esc(stateOf(note))}</span>
      <button type="button" class="room-strip-btn" data-note-delete="${esc(note.id)}" title="Delete this note">Delete</button></div>
    <div class="hub-note-text">${esc(note.text)}</div>
  </div>`;
}

async function load(list, agentId) {
  try {
    const res = await apiFetch('/api/personal-agents/' + encodeURIComponent(agentId) + '/inbox');
    const data = res && res.ok ? await res.json() : null;
    if (!data) { list.innerHTML = '<div class="hub-empty">Could not load the notes.</div>'; return; }
    const names = new Map((window.laxPersonalAgents ? window.laxPersonalAgents.list() : []).map((a) => [a.id, a.name]));
    const sent = data.sent.map((n) => Object.assign({}, n, { toName: names.get(n.to) }));
    list.innerHTML = '<div class="agent-card-section">Left for it</div>'
      + (data.received.length ? data.received.map((n) => row(n, agentId, false)).join('') : '<div class="hub-empty">No notes. Your other agents, your main agent and you can leave it one.</div>')
      + (sent.length ? '<div class="agent-card-section">It left for others</div>' + sent.map((n) => row(n, agentId, true)).join('') : '');
  } catch { list.innerHTML = '<div class="hub-empty">Could not reach the server.</div>'; }
}

/** Draw the Inbox tab into `box` for the agent: the box to write, then the lists. */
export function paintNotesPanel(box, agent) {
  box.innerHTML = `
    <div class="hub-note-compose">
      <textarea class="agent-card-input" rows="2" maxlength="4000" placeholder="Leave ${esc(agent.name)} a note for its next run or chat, e.g. I'm away Friday"></textarea>
      <div class="hub-note-actions">
        <label class="hub-note-urgent"><input type="checkbox"> Urgent: start ${esc(agent.name)} now</label>
        <span class="collab-card-error"></span>
        <button type="button" class="action-btn primary">Leave note</button>
      </div>
    </div>
    <div class="hub-note-list"></div>`;
  const text = box.querySelector('textarea');
  const urgent = box.querySelector('input[type=checkbox]');
  const error = box.querySelector('.collab-card-error');
  const send = box.querySelector('.hub-note-actions button');
  const list = box.querySelector('.hub-note-list');
  send.addEventListener('click', async () => {
    if (!text.value.trim()) return;
    send.disabled = true;
    error.textContent = '';
    try {
      const res = await apiFetch('/api/personal-agents/' + encodeURIComponent(agent.id) + '/inbox', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: text.value.trim(), urgent: urgent.checked }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { error.textContent = data.error || 'The note was not left.'; return; }
      text.value = '';
      urgent.checked = false;
      load(list, agent.id);
    } catch { error.textContent = 'Could not reach the server.'; } finally { send.disabled = false; }
  });
  list.addEventListener('click', async (e) => {
    const del = e.target.closest('[data-note-delete]');
    if (!del) return;
    del.disabled = true;
    await apiFetch('/api/personal-agents/' + encodeURIComponent(agent.id) + '/inbox/' + encodeURIComponent(del.dataset.noteDelete), { method: 'DELETE' }).catch(() => null);
    load(list, agent.id);
  });
  load(list, agent.id);
}

/** Read the lists again (the compose box keeps what is being written). */
export function refreshNotesPanel(box, agentId) {
  const list = box && box.querySelector('.hub-note-list');
  if (list) load(list, agentId);
}
