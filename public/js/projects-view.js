// ── The Projects page ──
// All projects, the pinned ones first and marked, then the last used first, each
// with when that was; search and New project. On the route projects/<id> the page is
// that project's own instead (project-page.js). #page-projects in app.html.
//
// External deps: esc (shared-escape.js); projects (app-state.js);
// projectPinId, isChatPinned, projectLastActivity (sidebar-pins.js);
// projectChatsCount, openProjectPage (app-sidebar-actions.js);
// sidebarMoreButton (sidebar-menus.js); timeAgo (apps.js); currentRoute (app.js).
window.laxProjects = (function () {
  const $ = (id) => document.getElementById(id);
  const onPage = () => !!$('page-projects')?.classList.contains('active');

  function paintList() {
    const wanted = $('projects-search').value.trim().toLowerCase();
    const isPinned = (p) => isChatPinned(projectPinId(p.id));
    const rows = projects
      .filter((p) => p.name.toLowerCase().includes(wanted))
      .sort((a, b) => isPinned(b) - isPinned(a) || projectLastActivity(b) - projectLastActivity(a));
    $('projects-count').textContent = projects.length === 1 ? '1 project' : `${projects.length} projects`;
    $('projects-list').innerHTML = rows.map(cardHtml).join('')
      || `<p class="project-none">${wanted ? 'No project has that in its name.' : 'No projects yet. A project keeps its chats, files and instructions together.'}</p>`;
  }

  function cardHtml(p) {
    const count = projectChatsCount(p.id);
    const pinned = isChatPinned(projectPinId(p.id));
    return `
      <div class="project-card" data-project-id="${esc(p.id)}" role="button" tabindex="0"
        onclick="openProjectPage(this.dataset.projectId)" onkeydown="if(event.key==='Enter'&&event.target===this)openProjectPage(this.dataset.projectId)">
        <div class="project-card-top">
          ${pinned ? '<span class="pin-icon" title="Pinned">&#128204;</span>' : ''}
          <span class="project-card-name" title="${esc(p.name)}">${esc(p.name)}</span>
          ${sidebarMoreButton("openProjectMenu(this.closest('.project-card').dataset.projectId,event)", p.name)}
        </div>
        <span class="project-when">${timeAgo(projectLastActivity(p))} · ${count === 1 ? '1 chat' : `${count} chats`}</span>
      </div>`;
  }

  /** The route's part of the page: one project, or all of them. */
  function open() {
    const id = currentRoute().split('/')[1] || null;
    $('projects-view').hidden = !!id;
    $('project-view').hidden = !id;
    if (id) return window.laxProjectPage.show(id);
    window.laxProjectPage.hide();
    paintList();
  }

  return {
    open, paintList,
    /** The sidebar was redrawn: projects, chats or pins may have changed. */
    refresh() {
      if (!onPage()) return;
      if (window.laxProjectPage.openId()) window.laxProjectPage.refresh(); else paintList();
    },
    /** A project was changed on the desktop: its instructions or files may be others now. */
    changed() { if (onPage()) window.laxProjectPage.load(); },
  };
})();
window.init_projects = window.laxProjects.open;
