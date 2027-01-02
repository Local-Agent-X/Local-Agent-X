// ── A project's own page ──
// Its name, then the instructions the user gives it, its files, its memory, a
// box that starts a chat in it, and its chats (/api/project-page/:id,
// src/routes/agents/project-page.ts). The markup is #project-view in app.html;
// projects-view.js shows it, or the page of all projects, by the route.
//
// Instructions typed and not saved are kept here while the app is open: a
// redraw, another page or a change from the phone never takes them. Saved over
// a change made meanwhile, they wait for the user to choose.
//
// External deps: esc (shared-escape.js); apiFetch (shared-api.js); md
// (shared-md.js); chats, projects (app-state.js); chatTitleHtml,
// chatTitleSettled (chat-title-typing.js); sidebarMoreButton (sidebar-menus.js);
// projectPinId, isChatPinned, togglePinChat, projectLastActivity
// (sidebar-pins.js); projectChats (app-sidebar-render.js); newChat,
// refusalReason (app-sidebar-actions.js); addProjectFiles,
// loadProjectDocs (app-sidebar-project-files.js); formatBytes (settings-uploads.js); timeAgo
// (apps.js); sendMessage (chat-send.js).
window.laxProjectPage = (function () {
  const MAX_CHARS = 8000; // PROJECT_INSTRUCTIONS_MAX_CHARS, src/agent-store/project-instructions.ts
  const $ = (id) => document.getElementById(id);

  let openId = null;
  let page = null; // what the server last said of the open project
  let asking = null; // the request the page waits for
  const drafts = new Map(); // project id → { text, baseVersion, theirs, said, saving }

  const pathOf = (id, rest = '') => `/api/project-page/${encodeURIComponent(id)}${rest}`;
  const isShown = (id) => openId === id && !!page;

  /** Show a project; what is on screen of it already stays until the answer is here. */
  function show(id) {
    if (openId !== id) {
      openId = id;
      page = null;
      $('project-chat-input').value = '';
      paint();
    }
    return load();
  }

  function hide() { openId = null; page = null; asking = null; }

  async function load() {
    const id = openId;
    if (!id) return;
    const request = asking = {};
    let problem = '';
    try {
      const r = await apiFetch(pathOf(id));
      const answer = r.ok ? await r.json() : null;
      if (asking !== request) return;
      if (answer) page = answer;
      else if (r.status === 404) { page = null; problem = 'This project is not here any more.'; }
      else problem = `Couldn't open the project: ${await refusalReason(r)}`;
    } catch (e) { problem = `Couldn't open the project: ${e?.message || e}`; }
    if (asking !== request) return;
    asking = null;
    if (page) compareDraft(id, page.instructions);
    paint(problem);
  }

  function paint(problem = '') {
    const note = $('project-problem');
    note.textContent = problem;
    note.hidden = !problem;
    $('project-parts').hidden = !page;
    paintHead();
    if (!page) return;
    paintInstructions();
    paintFiles();
    paintMemory();
    paintChats();
  }

  const listed = () => projects.find((p) => p.id === openId);

  function paintHead() {
    const project = listed();
    const name = project?.name || page?.name || '';
    $('project-name').textContent = name;
    const last = project ? projectLastActivity(project) : page?.lastActivityAt;
    $('project-last').textContent = last ? `Last activity ${timeAgo(last)}` : '';
    const pinned = isChatPinned(projectPinId(openId));
    const pin = $('project-pin');
    pin.textContent = pinned ? 'Unpin' : 'Pin';
    pin.setAttribute('aria-pressed', String(pinned));
    for (const id of ['project-pin', 'project-more']) $(id).hidden = !page;
    $('project-more').innerHTML = sidebarMoreButton('openProjectMenu(laxProjectPage.openId(),event)', name);
  }

  // ── Instructions ──

  /** The page was read again: does an unsaved draft still stand on what is saved? */
  function compareDraft(id, saved) {
    const draft = drafts.get(id);
    if (!draft || draft.saving) return;
    if (draft.text === saved.text) drafts.delete(id);
    else draft.theirs = draft.baseVersion === saved.version ? null : saved;
  }

  function typed() {
    if (!isShown(openId)) return;
    const text = $('project-instructions').value;
    const draft = drafts.get(openId);
    if (!draft) drafts.set(openId, { text, baseVersion: page.instructions.version, theirs: null, said: '', saving: false });
    else Object.assign(draft, { text, said: '' });
    if (!draft?.saving) compareDraft(openId, page.instructions);
    paintInstructions();
  }

  function paintInstructions() {
    const draft = drafts.get(openId);
    const box = $('project-instructions');
    const text = draft ? draft.text : page.instructions.text;
    // Written only when it differs: writing moves the caret.
    if (box.value !== text) box.value = text;
    const over = text.length > MAX_CHARS;
    const count = $('project-instructions-count');
    count.textContent = `${text.length.toLocaleString()} / ${MAX_CHARS.toLocaleString()}`;
    count.classList.toggle('over', over);
    $('project-instructions-said').textContent = over ? 'Too long to save.' : draft?.said || (draft && !draft.saving ? 'Not saved yet.' : '');
    const save = $('project-instructions-save');
    save.disabled = !draft || draft.saving || over || !!draft.theirs;
    save.textContent = draft?.saving ? 'Saving…' : 'Save';
    $('project-instructions-cancel').hidden = !draft || draft.saving || !!draft.theirs;
    $('project-instructions-conflict').hidden = !draft?.theirs;
    $('project-instructions-theirs').textContent = draft?.theirs ? draft.theirs.text || '(none)' : '';
    $('project-instructions-mine').disabled = over;
  }

  async function save() {
    const id = openId;
    const draft = drafts.get(id);
    if (!draft || draft.saving) return;
    const text = draft.text;
    draft.saving = true;
    draft.said = '';
    paintInstructions();
    try {
      const r = await apiFetch(pathOf(id, '/instructions'), { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text, baseVersion: draft.baseVersion }) });
      const answer = await r.json().catch(() => ({}));
      if (r.ok) saved(id, draft, text, answer.instructions);
      else if (answer.code === 'changed') draft.theirs = answer.instructions;
      else draft.said = `Not saved: ${answer.error || `HTTP ${r.status}`}`;
    } catch (e) { draft.said = `Not saved: ${e?.message || e}`; }
    draft.saving = false;
    if (!isShown(id)) return;
    paintInstructions();
    // An answer still on its way may be from before this was saved: asked again.
    if (asking) load();
  }

  function saved(id, draft, text, instructions) {
    if (isShown(id)) page.instructions = instructions;
    // Typed on while it was saving: that part is still a draft.
    if (draft.text === text) drafts.delete(id);
    else draft.baseVersion = instructions.version;
  }

  /** Save what is here over what was saved meanwhile: the user has seen it. */
  function saveMine() {
    const draft = drafts.get(openId);
    if (!draft?.theirs) return;
    draft.baseVersion = draft.theirs.version;
    draft.theirs = null;
    return save();
  }

  /** Back to what is saved. */
  function useSaved() {
    const draft = drafts.get(openId);
    if (!draft) return;
    if (draft.theirs) page.instructions = draft.theirs;
    drafts.delete(openId);
    paintInstructions();
  }

  // ── Files and memory ──

  function paintFiles() {
    $('project-files-count').textContent = page.files.length || '';
    $('project-files').innerHTML = page.files.map((f) => `
      <div class="project-file" data-name="${esc(f.name)}">
        <span class="project-file-name" title="${esc(f.name)}">${esc(f.name)}</span>
        <span class="project-when">${formatBytes(f.size)} · ${timeAgo(f.addedAt)}</span>
        <button type="button" class="project-file-remove" onclick="laxProjectPage.removeFile(this.closest('.project-file').dataset.name)" title="Remove" aria-label="Remove ${esc(f.name)}">&times;</button>
      </div>`).join('') || '<p class="project-none">None yet. This project’s chats can search what you add here.</p>';
  }

  async function removeFile(name) {
    const id = openId;
    if (!confirm(`Remove ${name} from this project? It goes to this computer's trash.`)) return;
    try {
      const r = await apiFetch(pathOf(id, `/files/${encodeURIComponent(name)}`), { method: 'DELETE' });
      if (!r.ok) { alert(`Couldn't remove the file: ${await refusalReason(r)}`); return; }
      const { files } = await r.json();
      if (isShown(id)) { page.files = files; paintFiles(); }
      loadProjectDocs(id);
    } catch (e) { alert(`Couldn't remove the file: ${e?.message || e}`); }
  }

  function paintMemory() {
    const { text, updatedAt } = page.memory;
    $('project-memory-when').textContent = text && updatedAt ? `Updated ${timeAgo(updatedAt)}` : '';
    $('project-memory').innerHTML = text ? md(text) : '<p class="project-none">Nothing yet. This project’s chats write down here what they should remember.</p>';
  }

  // ── Chats ──

  function paintChats() {
    const rows = projectChats(openId);
    $('project-chats-count').textContent = rows.length || '';
    $('project-chats').innerHTML = rows.map((c) => `
      <div class="chat-item" data-chat-id="${esc(c.id)}" onclick="selectChat(this.dataset.chatId)">
        <span class="chat-title" title="${esc(chatTitleSettled(c))}">${chatTitleHtml(c)}</span>
        <span class="project-when">${timeAgo(c.updatedAt || c.createdAt)}</span>
        ${sidebarMoreButton("openChatMenu(this.closest('.chat-item').dataset.chatId,event)", chatTitleSettled(c))}
      </div>`).join('') || '<p class="project-none">No chats yet.</p>';
  }

  /** Start a chat in the project with what the box holds, or an empty one. */
  function startChat() {
    const box = $('project-chat-input');
    const text = box.value.trim();
    // Which of it was typed and which pasted (chat-input-history/own-words.js).
    const pieces = window.laxOwnWords ? window.laxOwnWords.pieces('project-chat-input') : null;
    box.value = '';
    newChat(openId);
    const message = $('msg-input');
    if (!text || !message) return;
    message.value = text;
    sendMessage({ typedParts: pieces || [text] });
  }

  return {
    show, hide, load, save, saveMine, useSaved, typed, removeFile, startChat,
    openId: () => openId,
    addFiles: (e) => addProjectFiles(openId, e, page),
    /** The sidebar was redrawn: the chats, the name and the pin may have changed. */
    refresh() { if (page) { paintHead(); paintChats(); } },
  };
})();
