// ── App Shell: the sidebar's collapsible sections ──
// Pinned Apps, Agents, Rooms, Projects, Messaging and Conversations each fold shut
// from their header. A folded section keeps its header and hides its list
// (app.css, `.collapsed`), so the renderers draw every list as usual and
// never need to know. Which sections are folded is a per-machine
// convenience, remembered in localStorage under each section's own key
// (Projects' and Messaging's keys predate this module and are kept).
// Loads after the sidebar markup is parsed (app shell scripts sit at the end
// of <body>).

const SIDEBAR_SECTIONS = {
  pinned: { el: 'pinned-section', header: 'pinned-header', key: 'lax_pinned_collapsed' },
  agents: { el: 'agents-section', header: 'agents-header', key: 'lax_agents_collapsed' },
  rooms: { el: 'rooms-section', header: 'rooms-header', key: 'lax_rooms_collapsed' },
  projects: { el: 'projects-section', header: 'projects-header', key: 'lax_projects_collapsed' },
  messaging: { el: 'mobile-section', header: 'mobile-header', key: 'lax_mobile_collapsed' },
  conversations: { el: 'chats-header', header: 'chats-header', key: 'lax_conversations_collapsed' },
};

function isSidebarSectionCollapsed(name) {
  const s = SIDEBAR_SECTIONS[name];
  try { return !!s && localStorage.getItem(s.key) === '1'; } catch { return false; }
}

/** Show a section's remembered state: the class that hides its list, and aria-expanded on its header. */
function applySidebarSection(name) {
  const s = SIDEBAR_SECTIONS[name];
  if (!s) return;
  const collapsed = isSidebarSectionCollapsed(name);
  const el = document.getElementById(s.el);
  if (el) el.classList.toggle('collapsed', collapsed);
  const header = document.getElementById(s.header);
  if (header) header.setAttribute('aria-expanded', String(!collapsed));
}

/** A header click: fold the section shut, or open it. A button in the header (its +) stops its own click. */
function toggleSidebarSection(name, e) {
  if (e) e.stopPropagation();
  const s = SIDEBAR_SECTIONS[name];
  if (!s) return;
  const next = !isSidebarSectionCollapsed(name);
  try { localStorage.setItem(s.key, next ? '1' : '0'); } catch {}
  applySidebarSection(name);
}

// A section header is a button to the keyboard too: Enter or Space toggles it.
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  const header = e.target && e.target.closest && e.target.closest('[data-sidebar-section]');
  if (!header || header !== e.target) return;
  e.preventDefault();
  toggleSidebarSection(header.getAttribute('data-sidebar-section'));
});

for (const name of Object.keys(SIDEBAR_SECTIONS)) applySidebarSection(name);
