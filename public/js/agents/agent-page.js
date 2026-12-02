// One personal agent's page on the hub, the desktop twin of the phone's
// AgentDetail (agentxos-mobile app/src/agents/): a button to its chat, then
// Drafts · Jobs · Settings · Activity under a switch, edited in place.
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

const TABS = [['drafts', 'Drafts'], ['jobs', 'Jobs'], ['settings', 'Settings'], ['activity', 'Activity']];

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
  let first = true;
  host.querySelectorAll('.hub-agent-form [data-tab]').forEach((group) => {
    group.hidden = group.dataset.tab.split(' ').indexOf(current.tab) === -1;
    // The panel's edge is the first section's top: it needs no rule of its own.
    group.classList.toggle('first', !group.hidden && first);
    if (!group.hidden) first = false;
  });
}

function paintHeader(agent) {
  host.classList.toggle('working', !!agent.working);
  const icon = host.querySelector('.hub-av-icon');
  if (window.laxAgentFace) window.laxAgentFace.paint(icon, agent); else icon.textContent = agent?.icon || '🧑‍💼';
  host.querySelector('.hub-agent-name').textContent = agent.name;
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

/** Build the page for `agent` on `tab`. `opts.back` goes to the home; `opts.tab` hears a tab change. */
export function paintAgentPage(el, agent, items, tab, opts) {
  host = el;
  current = { agentId: agent.id, tab, opts };
  host.innerHTML = `
    <div class="hub-agent-head">
      <button type="button" class="hub-back">‹ Agents</button>
      <div class="hub-agent-title">
        <div class="hub-av"><span class="hub-av-icon"></span></div>
        <h2 class="hub-agent-name"></h2>
        <span class="hub-agent-state"></span>
      </div>
      <button type="button" class="action-btn primary hub-agent-chat"></button>
    </div>
    <div class="hub-seg" role="tablist">${TABS.map(([key, label]) => `<button type="button" role="tab" data-tab="${key}">${label}</button>`).join('')}</div>
    <div class="hub-panel">
      <div class="hub-drafts"></div>
      <div class="hub-agent-form"></div>
    </div>`;
  host.querySelector('.hub-back').addEventListener('click', opts.back);
  host.querySelector('.hub-agent-chat').addEventListener('click', () => window.laxPersonalAgents?.openById(agent.id));
  host.querySelector('.hub-seg').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-tab]');
    if (!btn) return;
    current.tab = btn.dataset.tab;
    opts.tab(current.tab);
    paintSwitch(host.querySelectorAll('.hub-drafts [data-inbox-id]'));
  });
  paintHeader(agent);
  drafts(items);
  paintForm(agent);
  paintSwitch(items);
}

/** Something changed while the page is open: its header and drafts follow; the form stays as the user left it. */
export function updateAgentPage(agent, items) {
  if (!host || !current || current.agentId !== agent.id) return;
  paintHeader(agent);
  drafts(items);
  paintSwitch(items);
}
