// One personal agent's page on the hub, the desktop twin of the phone's
// AgentDetail (agentxos-mobile app/src/agents/): a button to its chat, then
// Drafts · Inbox · Jobs · Settings · Activity under a switch, edited in place.
// Inbox is the notes left for it and by it (agent-notes-panel.js).
//
// Drafts are its inbox items waiting for the user, drawn and answered by the
// inbox's own code (renderInboxItem, bindInboxList), so Approve, Edit and
// Decline work here exactly as in the inbox. Jobs, Settings and Activity are
// one form (personal-agent-settings.js) drawn once when the page opens; the
// switch shows one tab's sections of it, and Save sends the whole form. A
// later change (the agent starts working, a draft lands) updates the header
// and the drafts only, so an edit in progress is never redrawn away.
//
// External deps: laxAgentSettings (personal-agent-settings.js);
// laxPersonalAgents.openById (personal-agents.js); renderInboxItem,
// bindInboxList (notifications.js).

import { paintNotesPanel, refreshNotesPanel } from './agent-notes-panel.js';

const TABS = [['drafts', 'Drafts'], ['notes', 'Inbox'], ['jobs', 'Jobs'], ['settings', 'Settings'], ['activity', 'Activity']];

let host = null;
let current = null; // { agentId, tab, opts }

function drafts(items) {
  const list = host.querySelector('.hub-drafts');
  if (typeof bindInboxList === 'function') bindInboxList(list);
  list.innerHTML = items.length ? items.map(renderInboxItem).join('') : '<div class="hub-empty">Nothing waiting for you.</div>';
}

function paintSwitch(items) {
  host.querySelectorAll('.hub-seg button').forEach((btn) => {
    const key = btn.dataset.tab;
    btn.classList.toggle('on', key === current.tab);
    btn.setAttribute('aria-selected', String(key === current.tab));
    btn.textContent = key === 'drafts' && items.length ? `Drafts (${items.length})` : TABS.find(([k]) => k === key)[1];
  });
  host.querySelector('.hub-drafts').hidden = current.tab !== 'drafts';
  host.querySelector('.hub-notes').hidden = current.tab !== 'notes';
  let first = true;
  host.querySelectorAll('.hub-agent-form [data-tab]').forEach((group) => {
    group.hidden = group.dataset.tab.split(' ').indexOf(current.tab) === -1;
    // The panel's edge is the first section's top: it needs no rule of its own.
    group.classList.toggle('first', !group.hidden && first);
    if (!group.hidden) first = false;
  });
}

/** The name in the header renames the agent where it stands: a click (or Enter) turns
 *  it into a box; Enter or leaving it saves, Escape keeps the old name. The Settings
 *  form's Name box follows, so a later Save there does not put the old name back. */
function renameInPlace(heading) {
  const agent = window.laxPersonalAgents?.list().find((a) => a.id === current.agentId);
  if (!agent || heading.querySelector('input')) return;
  const was = agent.name;
  const box = document.createElement('input');
  box.className = 'hub-agent-name-input';
  box.value = was;
  box.maxLength = 60;
  box.setAttribute('aria-label', 'Agent name');
  heading.textContent = '';
  heading.appendChild(box);
  box.focus();
  box.select();
  const state = host.querySelector('.hub-agent-state');
  let done = false;
  const finish = (name) => {
    if (done) return;
    done = true;
    heading.textContent = name;
  };
  const save = () => {
    const name = box.value.trim();
    if (!name || name === was) { finish(was); return; }
    finish(name);
    apiFetch('/api/personal-agents/' + encodeURIComponent(agent.id), { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }) })
      .then((res) => res.json().catch(() => ({})).then((data) => {
        if (!res.ok) throw new Error(data.error || 'The name was not saved');
        const nameBox = host.querySelector('.hub-agent-form [data-tab="settings"] input');
        if (nameBox && nameBox.value === was) nameBox.value = name;
        return window.laxPersonalAgents?.refresh();
      }))
      .catch((e) => { heading.textContent = was; state.textContent = e.message; });
  };
  box.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); save(); }
    if (e.key === 'Escape') { e.preventDefault(); finish(was); }
  });
  box.addEventListener('blur', save);
}

/** The face in the header changes the agent's picture: a click (or Enter) opens the
 *  file dialog, and the picture is saved at once (agent-face.js). */
function choosePicture() {
  const agent = window.laxPersonalAgents?.list().find((a) => a.id === current.agentId);
  if (!agent || !window.laxAgentFace) return;
  const state = host.querySelector('.hub-agent-state');
  window.laxAgentFace.choose(agent, {
    saving: () => { state.textContent = 'Saving picture…'; },
    done: () => { state.textContent = ''; paintHeader(agent); window.laxPersonalAgents?.refresh(); },
    failed: (message) => { state.textContent = message; },
  });
}

function paintHeader(agent) {
  host.classList.toggle('working', !!agent.working);
  const icon = host.querySelector('.hub-av-icon');
  if (window.laxAgentFace) window.laxAgentFace.paint(icon, agent); else icon.textContent = agent?.icon || '🧑‍💼';
  const heading = host.querySelector('.hub-agent-name');
  if (!heading.querySelector('input')) heading.textContent = agent.name;
  host.querySelector('.hub-agent-state').textContent = agent.working ? 'Working' : '';
  const chat = host.querySelector('.hub-agent-chat');
  chat.textContent = 'Chat with ' + agent.name;
  chat.hidden = !agent.chatId;
}

/** The form for Jobs, Settings and Activity, drawn afresh. */
function paintForm(agent) {
  const form = host.querySelector('.hub-agent-form');
  form.textContent = '';
  if (!window.laxAgentSettings) return;
  window.laxAgentSettings.paint(form, agent, {
    // Cancel or a save: draw the form again from the server's record.
    leave: () => reopen(),
    saved: () => reopen(),
    deleted: () => current.opts.back(),
  });
}

function reopen() {
  const agent = window.laxPersonalAgents?.list().find((a) => a.id === current.agentId);
  if (!agent) { current.opts.back(); return; }
  paintForm(agent);
  paintSwitch(host.querySelectorAll('.hub-drafts [data-inbox-id]'));
}

/** Save the agent as a role (routes/agents/role-from-agent.ts), named by the user. */
async function saveAsRole(agent) {
  const name = await window.laxAskText('Name the role (it keeps ' + agent.name + '\u2019s instructions; ' + agent.name + ' stays as it is):', agent.name + ' role');
  if (!name || !name.trim()) return;
  try {
    const res = await apiFetch('/api/personal-agents/' + encodeURIComponent(agent.id) + '/save-as-role', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: name.trim() }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) { window.alert(data.error || 'The role was not saved.'); return; }
    window.loadAgentTemplates?.();
    window.alert('Saved as the role "' + data.role.name + '". It is under Roles for hand-offs, and New agent can start from it.');
  } catch { window.alert('Could not reach the server.'); }
}

/** Build the page for `agent` on `tab`. `opts.back` goes to the home; `opts.tab` hears a tab change. */
export function paintAgentPage(el, agent, items, tab, opts) {
  host = el;
  current = { agentId: agent.id, tab, opts };
  host.innerHTML = `
    <div class="hub-agent-head">
      <button type="button" class="hub-back">‹ Agents</button>
      <div class="hub-agent-title">
        <div class="hub-av hub-av-choose" role="button" tabindex="0" title="Change picture" aria-label="Change picture"><span class="hub-av-icon"></span></div>
        <h2 class="hub-agent-name" role="button" tabindex="0" title="Rename"></h2>
        <span class="hub-agent-state"></span>
      </div>
      <button type="button" class="action-btn secondary hub-agent-role" title="Save this agent's instructions as a role, for chats and rooms to hand work to and new agents to start from">Save as a role</button>
      <button type="button" class="action-btn primary hub-agent-chat"></button>
    </div>
    <div class="hub-seg" role="tablist">${TABS.map(([key, label]) => `<button type="button" role="tab" data-tab="${key}">${label}</button>`).join('')}</div>
    <div class="hub-panel">
      <div class="hub-drafts"></div>
      <div class="hub-notes"></div>
      <div class="hub-agent-form"></div>
    </div>`;
  host.querySelector('.hub-back').addEventListener('click', opts.back);
  const face = host.querySelector('.hub-av-choose');
  face.addEventListener('click', choosePicture);
  face.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); choosePicture(); } });
  const heading = host.querySelector('.hub-agent-name');
  heading.addEventListener('click', () => renameInPlace(heading));
  heading.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target === heading) { e.preventDefault(); renameInPlace(heading); } });
  host.querySelector('.hub-agent-chat').addEventListener('click', () => window.laxPersonalAgents?.openById(agent.id));
  host.querySelector('.hub-agent-role').addEventListener('click', () => saveAsRole(agent));
  host.querySelector('.hub-seg').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-tab]');
    if (!btn) return;
    current.tab = btn.dataset.tab;
    opts.tab(current.tab);
    paintSwitch(host.querySelectorAll('.hub-drafts [data-inbox-id]'));
  });
  paintHeader(agent);
  drafts(items);
  paintNotesPanel(host.querySelector('.hub-notes'), agent);
  paintForm(agent);
  paintSwitch(items);
}

/** Something changed while the page is open: its header and drafts follow; the form stays as the user left it. */
export function updateAgentPage(agent, items) {
  if (!host || !current || current.agentId !== agent.id) return;
  paintHeader(agent);
  drafts(items);
  // A note left or read elsewhere (the phone, an agent's run) shows here too.
  refreshNotesPanel(host.querySelector('.hub-notes'), agent.id);
  paintSwitch(items);
}
