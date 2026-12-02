// The Agents hub's home: the user's personal agents as cards (the phone's
// Agents list, made wide), the drafts waiting for the user, the rooms, and two
// collapsed shelves (Roles for hand-offs, All runs). A card opens the agent's
// page (agent-page.js); a room opens its chat (rooms.js).
//
// The page is alive only where something happens: a working agent's ring
// breathes, a hand-off sends a dot from one card to another (hub-motion.js), a
// new draft pops its card's badge. Idle, nothing moves. Cards are updated in
// place, keyed by agent, so a repaint never restarts a running animation.
//
// It repaints when the agent list is read again (laxPersonalAgents.refresh, on
// `settings_changed {personalAgents}` and on runs starting or ending) and when
// the inbox changes (paintAgentWaiting, inbox-agents.js). Nothing polls.
//
// External deps: laxPersonalAgents (personal-agents.js); laxRooms (rooms.js); _inboxItems,
// inboxIsPinned, renderInboxItem, bindInboxList (notifications.js).

import { loadAgentTemplates } from './templates.js';
import { loadAgentHistory } from './history.js';
import { paintAgentPage, updateAgentPage } from './agent-page.js';
import { flowBetween, watchVisibility } from './hub-motion.js';

const TRAY_SHOWN = 5;
/** What the hub shows: the home, or one agent's page on one tab. */
const view = { agentId: null, tab: null };
/** Each agent's waiting count last painted, so only a rise pops its badge. */
const lastWaiting = new Map();

const $ = (id) => document.getElementById(id);
const agents = () => (window.laxPersonalAgents ? window.laxPersonalAgents.list() : []);
const onPage = () => !!$('page-agents')?.classList.contains('active');

/** Inbox items from personal agents that wait for the user, newest first; one agent's when given. */
export function waitingItems(agentId) {
  const items = typeof _inboxItems !== 'undefined' && Array.isArray(_inboxItems) ? _inboxItems : [];
  return items
    .filter((n) => n.from && inboxIsPinned(n) && (!agentId || n.from.agentId === agentId))
    .sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0));
}

function cardNode(agent) {
  const card = document.createElement('div');
  card.className = 'hub-card';
  card.dataset.agentId = agent.id;
  card.tabIndex = 0;
  card.setAttribute('role', 'button');
  card.innerHTML = '<span class="hub-badge" hidden></span><div class="hub-av"><span class="hub-av-icon"></span></div>'
    + '<div class="hub-card-name"></div><div class="hub-card-what"></div><div class="hub-card-state"></div>';
  card.addEventListener('click', () => openAgentPage(agent.id));
  // Dragged (or Alt+arrow) into the user's own order (personal-agent-order.js).
  window.laxAgentOrder?.mark(card, agent.id);
  card.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openAgentPage(agent.id); } });
  return card;
}

function paintCard(card, agent) {
  const waiting = waitingItems(agent.id).length;
  card.classList.toggle('working', !!agent.working);
  card.classList.toggle('waiting', waiting > 0);
  // Its picture, else its icon (agent-face.js).
  const icon = card.querySelector('.hub-av-icon');
  if (window.laxAgentFace) window.laxAgentFace.paint(icon, agent); else icon.textContent = agent?.icon || '🧑‍💼';
  card.querySelector('.hub-card-name').textContent = agent.name;
  card.querySelector('.hub-card-what').textContent = agent.description || '';
  card.querySelector('.hub-card-state').textContent = agent.working ? 'Working…' : (waiting ? waiting + ' waiting for you' : 'Idle');
  const badge = card.querySelector('.hub-badge');
  badge.hidden = waiting === 0;
  badge.textContent = String(waiting);
  if (waiting > (lastWaiting.get(agent.id) ?? waiting)) {
    badge.classList.remove('pop');
    void badge.offsetWidth; // restart the pop
    badge.classList.add('pop');
  }
  lastWaiting.set(agent.id, waiting);
  card.setAttribute('aria-label', agent.name + (agent.working ? ', working' : '') + (waiting ? ', ' + waiting + ' waiting for you' : ''));
}

function paintGrid() {
  const grid = $('hub-grid');
  if (!grid) return;
  const list = agents();
  const keep = new Set(list.map((a) => a.id));
  grid.querySelectorAll('.hub-card[data-agent-id]').forEach((card) => { if (!keep.has(card.dataset.agentId)) card.remove(); });
  const add = $('hub-new-card');
  window.laxAgentOrder?.wire(grid, '.hub-card[data-agent-id]', true);
  list.forEach((agent) => {
    let card = grid.querySelector(`.hub-card[data-agent-id="${CSS.escape(agent.id)}"]`);
    if (!card) card = cardNode(agent);
    grid.insertBefore(card, add); // keeps the server's order (by name)
    paintCard(card, agent);
  });
  const empty = $('hub-empty');
  if (empty) empty.hidden = list.length > 0;
}

function paintTray() {
  const tray = $('hub-tray-list');
  const count = $('hub-tray-count');
  if (!tray) return;
  const items = waitingItems();
  if (count) count.textContent = items.length ? `(${items.length})` : '';
  if (typeof bindInboxList === 'function') bindInboxList(tray);
  if (items.length === 0) {
    tray.innerHTML = '<div class="hub-empty">Nothing waiting. Your agents ask here before they send, post or delete.</div>';
    return;
  }
  const more = items.length - TRAY_SHOWN;
  tray.innerHTML = items.slice(0, TRAY_SHOWN).map(renderInboxItem).join('')
    + (more > 0 ? `<div class="hub-note">${more} more in the inbox.</div>` : '');
}

/** The rooms (rooms.js): each with its members' faces; a click opens its chat. */
function paintRooms() {
  const list = $('hub-rooms');
  if (!list) return;
  const rooms = window.laxRooms ? window.laxRooms.list() : [];
  list.textContent = '';
  if (rooms.length === 0) { list.innerHTML = '<div class="hub-empty">No rooms yet.</div>'; return; }
  const byId = new Map(agents().map((a) => [a.id, a]));
  rooms.forEach((room) => {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'hub-room';
    const faces = document.createElement('span');
    faces.className = 'hub-room-faces';
    room.members.forEach((id) => {
      const face = document.createElement('span');
      if (window.laxAgentFace) window.laxAgentFace.paint(face, byId.get(id)); else face.textContent = byId.get(id)?.icon || '🧑‍💼';
      faces.appendChild(face);
    });
    const name = document.createElement('span');
    name.className = 'hub-room-name';
    name.textContent = '# ' + room.title;
    const who = document.createElement('span');
    who.className = 'hub-room-who';
    who.textContent = room.memberNames.join(', ');
    row.append(faces, name, who);
    row.addEventListener('click', () => window.laxRooms.open(room));
    list.appendChild(row);
  });
}

/** Draw what the hub shows now. Cheap; called on every change. */
export function repaint() {
  if (!$('agents-hub')) return;
  const agent = view.agentId ? agents().find((a) => a.id === view.agentId) : null;
  if (view.agentId && !agent && window.laxPersonalAgents && agents().length) { openHome(); return; }
  $('hub-home').hidden = !!view.agentId;
  $('hub-agent').hidden = !view.agentId;
  if (agent) { updateAgentPage(agent, waitingItems(agent.id)); return; }
  paintGrid();
  paintTray();
  paintRooms();
}

/** One agent's page, on a tab ('drafts', 'jobs', 'settings', 'activity'). */
export function openAgentPage(agentId, tab) {
  const agent = agents().find((a) => a.id === agentId);
  if (!agent) return false;
  if (!onPage() && typeof navigate === 'function') navigate('agents');
  view.agentId = agentId;
  const drafts = waitingItems(agentId);
  view.tab = tab || (drafts.length ? 'drafts' : 'jobs');
  $('hub-home').hidden = true;
  $('hub-agent').hidden = false;
  paintAgentPage($('hub-agent'), agent, drafts, view.tab, {
    back: openHome,
    tab: (next) => { view.tab = next; },
  });
  return true;
}

export function openHome() {
  view.agentId = null;
  view.tab = null;
  repaint();
}

/** Another agent (or the main agent, `fromId` null) asked `toId` for help: a dot travels between them. */
export function flow(fromId, toId) {
  if (!onPage() || view.agentId) return;
  const grid = $('hub-grid');
  const from = fromId ? grid?.querySelector(`.hub-card[data-agent-id="${CSS.escape(fromId)}"] .hub-av`) : $('hub-you');
  const to = grid?.querySelector(`.hub-card[data-agent-id="${CSS.escape(toId)}"]`);
  if (from && to) flowBetween($('agents-hub'), from, to);
}

/** An inbox item linked to an agent that is not a personal agent opens its role. */
function showHiredAgent(id) {
  if (!openAgentPage(id) && typeof window.showTemplateDetail === 'function') window.showTemplateDetail(id);
}

export function initHub() {
  // However the hub was reached (Ctrl+J, an inbox item), the sidebar shows the agents' side.
  if (typeof setSidebarMode === 'function' && window.sidebarMode !== 'agents') setSidebarMode('agents');
  const hub = $('agents-hub');
  if (!hub || hub.dataset.ready) { repaint(); return; }
  hub.dataset.ready = '1';
  watchVisibility(hub);
  $('hub-new-agent')?.addEventListener('click', () => window.laxPersonalAgents?.create());
  $('hub-new-card')?.addEventListener('click', () => window.laxPersonalAgents?.create());
  $('hub-new-role')?.addEventListener('click', () => window.showTemplateForm?.());
  $('hub-new-room')?.addEventListener('click', () => window.laxRooms?.create());
  $('hub-roles')?.addEventListener('toggle', (e) => { if (e.target.open) loadAgentTemplates(); });
  $('hub-runs')?.addEventListener('toggle', (e) => { if (e.target.open) loadAgentHistory(); });
  $('agents-filter-status')?.addEventListener('change', loadAgentHistory);
  loadAgentTemplates(); // the shelf's count
  if (window.laxPersonalAgents) window.laxPersonalAgents.refresh().then(repaint);
  repaint();
}

window.laxAgentsHub = { repaint, flow, openAgent: openAgentPage, openHome };
window.showHiredAgent = showHiredAgent;
