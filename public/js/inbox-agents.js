// ── The inbox, by agent ──
//
// An inbox item from one of the user's personal agents carries `from` (the
// agent's id, name and icon; src/inbox/types.ts): a draft waiting for approval,
// a finished job, a note. Here: the chip that says who an item is from, the
// filter row above the list (All, then one chip per agent with items), opening
// the agent's chat from an item, and how many of an agent's items are waiting
// for the user: a pill in its chat, a count beside its name in the sidebar.
//
// notifications.js draws the list and calls these when they are loaded.
//
// External deps: esc (shared-escape.js); renderNotifications, inboxIsPinned,
// toggleInboxTab, _inboxItems (notifications.js); agentFeedsOpen, sidePanelTab;
// laxPersonalAgents (personal-agents.js).

var _inboxAgentFilter = '';

function inboxFromLabel(from) {
  return (from.icon ? from.icon + ' ' : '') + from.name;
}

/** Who the item is from, beside its kind. */
function inboxFromChip(n) {
  if (!n.from) return '';
  return '<span class="notif-from" title="From ' + esc(n.from.name) + '">' + esc(inboxFromLabel(n.from)) + '</span>';
}

/** The items the filter lets through. */
function inboxShownItems(items) {
  if (!_inboxAgentFilter) return items;
  return items.filter(function (n) { return n.from && n.from.agentId === _inboxAgentFilter; });
}

/** All, then one chip per agent that has items; nothing when no item is from an agent. */
function inboxAgentFilterBar(items) {
  var seen = {};
  var agents = [];
  items.forEach(function (n) {
    if (n.from && !seen[n.from.agentId]) { seen[n.from.agentId] = true; agents.push(n.from); }
  });
  // The agent filtered on has no items left: back to all.
  if (_inboxAgentFilter && !seen[_inboxAgentFilter]) _inboxAgentFilter = '';
  if (agents.length === 0) return '';
  var chip = function (id, label) {
    return '<button type="button" class="notif-filter' + (_inboxAgentFilter === id ? ' on' : '') + '" data-inbox-agent="' + esc(id) + '">' + esc(label) + '</button>';
  };
  return '<div class="notif-filters">' + chip('', 'All') + agents.map(function (a) { return chip(a.agentId, inboxFromLabel(a)); }).join('') + '</div>';
}

function setInboxAgentFilter(agentId) {
  _inboxAgentFilter = agentId || '';
  if (typeof renderNotifications === 'function') renderNotifications();
}

/** Where an item from one of the user's agents leads: a draft waiting for the
 *  user to the agent's page on the Agents hub, on its Drafts; anything else to
 *  the agent's chat, where its report landed. False when it is from no agent. */
function openInboxAgent(n) {
  if (!n.from) return false;
  if (n.kind === 'approval' && window.laxAgentsHub && window.laxAgentsHub.openAgent(n.from.agentId, 'drafts')) return true;
  if (!window.laxPersonalAgents || typeof window.laxPersonalAgents.openById !== 'function') return false;
  return window.laxPersonalAgents.openById(n.from.agentId);
}

/** How many of an agent's inbox items are waiting for the user: the pill in its
 *  chat and the count beside its name in the sidebar. */
function agentWaitingCount(agentId) {
  var items = typeof _inboxItems !== 'undefined' && Array.isArray(_inboxItems) ? _inboxItems : [];
  return items.filter(function (n) { return n.from && n.from.agentId === agentId && inboxIsPinned(n); }).length;
}

/** The inbox changed: the pill in an agent's chat, the counts in the sidebar, the Agents hub. */
function paintAgentWaiting() {
  paintAgentInboxPill();
  if (window.laxPersonalAgents && typeof window.laxPersonalAgents.renderSection === 'function') window.laxPersonalAgents.renderSection();
  // The hub's drafts tray, its cards' counts, an agent page's Drafts (js/agents/hub.js).
  if (window.laxAgentsHub) window.laxAgentsHub.repaint();
}

/** In an agent's chat: how many of its items are waiting for the user. A click
 *  opens the inbox on that agent's items. */
function paintAgentInboxPill() {
  var pill = document.getElementById('agent-inbox-pill');
  if (!pill) return;
  var chat = null;
  try { chat = window.activeChat || null; } catch (e) { chat = null; }
  var agent = chat && window.laxPersonalAgents ? window.laxPersonalAgents.ofChat(chat.id) : null;
  var waiting = agent ? agentWaitingCount(agent.id) : 0;
  pill.style.display = waiting > 0 ? '' : 'none';
  pill.textContent = waiting === 1 ? '1 waiting for you' : waiting + ' waiting for you';
  pill.dataset.agentId = agent ? agent.id : '';
  pill.title = agent ? 'What ' + agent.name + ' has waiting for your approval or attention' : '';
}

function openAgentInbox() {
  var pill = document.getElementById('agent-inbox-pill');
  _inboxAgentFilter = pill && pill.dataset.agentId ? pill.dataset.agentId : '';
  var showing = typeof agentFeedsOpen !== 'undefined' && agentFeedsOpen && typeof sidePanelTab !== 'undefined' && sidePanelTab === 'inbox';
  if (!showing && typeof toggleInboxTab === 'function') toggleInboxTab();
  if (typeof renderNotifications === 'function') renderNotifications();
}
