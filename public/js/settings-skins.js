// Settings → Appearance → My themes: the skin library (src/skins/). Each
// theme is a background picture or video, colors, how see-through the panels
// are and a moving layer; skin.js paints the one that is on. The list shows
// the built-in look first, then the user's own; clicking one turns it on and
// opens it for editing below. The themes that come with the app are cards at
// the end of the Theme grid above (#theme-grid, beside the palettes): clicking
// one turns it on, clicking it again goes back to the built-in look. One is not
// edited: the user makes their own copy.
//
// The editor saves as you go and repaints the window while a slider moves,
// so there is nothing to apply: what you see is what is saved. Files go up
// through /api/upload first and are then copied into the theme. A change made
// in another tab, or by the agent's skin tool, arrives through skin.js
// (lax-skins-loaded) and redraws the list.
(function () {
  var COLORS = [['bg', 'Behind everything'], ['surface', 'Panels'], ['text', 'Text'], ['accent', 'Accent'],
    ['bold', 'Bold'], ['italic', 'Italic'], ['quote', 'Quotes'], ['tableHeader', 'Table headers'], ['code', 'Inline code']];
  var FITS = [['cover', 'Fill the window'], ['contain', 'Show all of it'], ['tile', 'Repeat as tiles']];
  var editing = '';        // the slug open in the editor, '' for none
  var saveTimer = null;

  function $(id) { return document.getElementById(id); }
  function status(text) { var el = $('skin-status'); if (el) el.textContent = text || ''; }
  function skins() { return window.laxSkin ? window.laxSkin.list() : []; }
  function current() { return skins().find(function (s) { return s.slug === editing; }) || null; }
  function isVideo(file) { return /\.(mp4|webm)$/i.test(file || ''); }

  async function post(path, body, okText) {
    try {
      var r = await apiFetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      var data = await r.json();
      if (!r.ok) { status(data.error || 'That did not save.'); return null; }
      status(okText || '');
      return data;
    } catch (e) { status(e.message); return null; }
  }

  function card(slug, name, desc, preview, on, attrs) {
    return '<button type="button" class="theme-card' + (on ? ' active' : '') + '" data-skin="' + esc(slug) + '"' + (attrs || '') + '>' + preview +
      '<div class="theme-card-body"><div class="theme-card-name">' + esc(name) + '</div><div class="theme-card-desc">' + esc(desc) + '</div></div></button>';
  }
  function describe(s) {
    var parts = [];
    if (s.background) parts.push(isVideo(s.background) ? 'video background' : 'picture background');
    if (Object.keys(s.colors || {}).length) parts.push('own colors');
    if (s.effect) parts.push(s.effect.kind === 'custom' ? 'its own moving layer' : s.effect.kind);
    if (s.style) parts.push('its own styling');
    return parts.join(', ') || 'Nothing set yet';
  }
  function themeCard(s, active, attrs) {
    var image = s.background && !isVideo(s.background) ? 'background-image:url(&quot;' + esc(window.laxSkin.fileUrl(s, s.background)) + '&quot;)' : '';
    var chips = COLORS.filter(function (c) { return s.colors[c[0]]; }).map(function (c) { return '<span title="' + c[1] + '" style="background:#' + esc(s.colors[c[0]]) + '"></span>'; }).join('');
    return card(s.slug, s.name, (s.builtin ? 'Comes with the app · ' : '') + describe(s), '<div class="skin-card-preview" style="' + image + '">' + chips + '</div>', s.slug === active, attrs);
  }
  /** The themes that come with the app, as the last cards of the Theme grid. */
  function renderBuiltinCards(active) {
    var grid = $('theme-grid');
    if (!grid) return;
    grid.querySelectorAll('[data-builtin-skin]').forEach(function (c) { c.remove(); });
    grid.insertAdjacentHTML('beforeend', skins().filter(function (s) { return s.builtin; })
      .map(function (s) { return themeCard(s, active, ' data-builtin-skin'); }).join(''));
  }
  function renderList() {
    var el = $('skin-list');
    if (!el || !window.laxSkin) return;
    var active = window.laxSkin.active();
    el.innerHTML = card('', 'Built-in look', 'The mode and theme chosen above', '<div class="skin-card-preview"></div>', !active) +
      skins().filter(function (s) { return !s.builtin; }).map(function (s) { return themeCard(s, active); }).join('');
    renderBuiltinCards(active);
    if (editing && !current()) closeEditor();
  }

  function slider(id, label, min, max, value, hint) {
    return '<label><span class="field-label">' + label + '</span><input type="range" id="' + id + '" min="' + min + '" max="' + max + '" value="' + value + '">' +
      (hint ? '<span class="field-hint">' + hint + '</span>' : '') + '</label>';
  }
  function options(list, picked) {
    return list.map(function (o) { return '<option value="' + esc(o[0]) + '"' + (o[0] === picked ? ' selected' : '') + '>' + esc(o[1]) + '</option>'; }).join('');
  }
  /** A theme that comes with the app: nothing to edit, one way to get an editable one. */
  function renderBuiltin(s) {
    var ed = $('skin-editor');
    ed.style.display = '';
    ed.innerHTML = '<div class="section-title">' + esc(s.name) + '</div>' +
      '<div class="section-desc">This theme comes with the app, so it stays as it is. To change its picture, colors or moving layer, make your own copy and edit that.</div>' +
      '<div class="btn-row"><button type="button" class="action-btn primary" id="skin-copy">Make my own copy</button>' +
      '<button type="button" class="action-btn secondary" id="skin-close">Done</button></div>';
  }
  function renderEditor(s) {
    if (s.builtin) return renderBuiltin(s);
    var fx = s.effect || { kind: '', density: 1, speed: 1, size: 1, reactive: false };
    var kinds = [['', 'None']].concat(window.laxEffects.list().map(function (e) { return [e.id, e.label]; }));
    if (s.code) kinds.push(['custom', 'Its own (written by the agent)']);
    var ed = $('skin-editor');
    ed.style.display = '';
    ed.innerHTML =
      '<div class="section-title">Edit theme</div>' +
      '<div class="skin-fields">' +
        '<label><span class="field-label">Name</span><input class="field-input" id="skin-name" maxlength="60" value="' + esc(s.name) + '"></label>' +
        '<label><span class="field-label">Background</span><input type="file" id="skin-bg-file" accept="image/png,image/jpeg,image/gif,image/webp,video/mp4,video/webm">' +
          '<span class="field-hint">' + (s.background ? esc(s.background) + ' · <a href="#" id="skin-bg-remove" style="color:var(--accent)">Remove</a>' : 'A picture, GIF or short video, up to 10 MB.') + '</span></label>' +
        '<label><span class="field-label">Background fit</span><select class="field-select" id="skin-fit">' + options(FITS, s.fit) + '</select></label>' +
        '<label><span class="field-label">Phone picture</span><input type="file" id="skin-phone-file" accept="image/png,image/jpeg,image/gif,image/webp">' +
          '<span class="field-hint">' + (s.phoneBackground ? esc(s.phoneBackground) + ' · <a href="#" id="skin-phone-remove" style="color:var(--accent)">Remove</a>' : 'A tall picture for your phone. Without one, the phone shows the middle of the background. Or ask your agent for a phone version.') + '</span></label>' +
        soundsField(s) +
      '</div><div class="skin-fields">' +
        slider('skin-opacity', 'Panels: see-through to solid', 15, 100, Math.round(s.opacity * 100), 'How much of the background shows through the sidebars and message box.') +
        slider('skin-blur', 'Background blur', 0, 40, s.blur) +
        slider('skin-dim', 'Background dim', 0, 90, Math.round(s.dim * 100), 'Fades the background so text stays easy to read.') +
        '<label class="skin-color"><input type="checkbox" id="skin-graphic"' + (window.laxSkin.showsGraphic(s) ? ' checked' : '') + '>Show the LAX graphic behind the chat</label>' +
      '</div><div class="skin-fields">' +
        COLORS.map(function (c) {
          var has = !!s.colors[c[0]];
          return '<label class="skin-color"><input type="checkbox" data-skin-use="' + c[0] + '"' + (has ? ' checked' : '') + '>' +
            '<input type="color" data-skin-color="' + c[0] + '" value="#' + (has ? esc(s.colors[c[0]]).toLowerCase() : '888888') + '">' + c[1] + '</label>';
        }).join('') +
      '</div><div class="field-hint">Tick a color to use your own; unticked ones come from the theme chosen above. Text and the chat\'s emphasis colors (bold to inline code) need a panel or background color with them, and are adjusted until they are readable.</div>' +
      '<div class="skin-fields">' +
        '<label><span class="field-label">Moving layer</span><select class="field-select" id="skin-fx">' + options(kinds, fx.kind) + '</select></label>' +
        slider('skin-fx-density', 'Amount', 20, 300, Math.round(fx.density * 100)) +
        slider('skin-fx-speed', 'Speed', 20, 300, Math.round(fx.speed * 100)) +
        slider('skin-fx-size', 'Size', 50, 300, Math.round(fx.size * 100)) +
        '<label class="skin-color"><input type="checkbox" id="skin-fx-reactive"' + (fx.reactive ? ' checked' : '') + '>Grows as the chat\'s context fills</label>' +
      '</div>' +
      (s.style ? '<div class="field-hint">This theme has its own styling (' + esc(s.style) + '), set by the agent. Ask your agent to change it.</div>' : '') +
      '<div class="btn-row"><button type="button" class="action-btn secondary" id="skin-close">Done</button>' +
      '<button type="button" class="action-btn secondary" id="skin-share">Share this theme</button>' +
      '<button type="button" class="action-btn danger" id="skin-delete">Delete theme</button></div>';
  }
  /** The theme's notification sounds (src/skins/skin-files.ts): up to 10, one
   *  played at random when the notification sound is set to the theme's. */
  function soundsField(s) {
    var sounds = s.sounds || [];
    var listed = sounds.map(function (f) {
      return esc(f.replace(/^sound-/, '')) + ' <a href="#" data-skin-sound="' + esc(f) + '" style="color:var(--accent)">Remove</a>';
    }).join(' · ');
    return '<label><span class="field-label">Notification sounds</span>' +
      (sounds.length < 10 ? '<input type="file" id="skin-sound-file" multiple accept="audio/*,.mp3,.wav,.ogg,.oga,.opus,.m4a,.aac,.flac,.webm">' : '') +
      '<span class="field-hint">' + (listed || 'Up to 10 short sounds, up to 2 MB each. One plays at random when a notification pops up, if your notification sound is set to the theme\'s.') + '</span></label>';
  }
  function closeEditor() { editing = ''; var ed = $('skin-editor'); if (ed) { ed.style.display = 'none'; ed.innerHTML = ''; } }

  /** The theme as the editor's fields now read. */
  function draft() {
    var s = current();
    var colors = {};
    COLORS.forEach(function (c) {
      var use = document.querySelector('[data-skin-use="' + c[0] + '"]'), color = document.querySelector('[data-skin-color="' + c[0] + '"]');
      // "" clears a color on the server; the layer reads it as not set.
      colors[c[0]] = use && use.checked ? color.value.replace('#', '').toUpperCase() : '';
    });
    var kind = $('skin-fx').value;
    return {
      name: $('skin-name').value.trim() || (s && s.name) || 'My theme',
      fit: $('skin-fit').value,
      opacity: +$('skin-opacity').value / 100, blur: +$('skin-blur').value, dim: +$('skin-dim').value / 100,
      colors: colors,
      graphic: $('skin-graphic').checked,
      effect: kind ? { kind: kind, density: +$('skin-fx-density').value / 100, speed: +$('skin-fx-speed').value / 100, size: +$('skin-fx-size').value / 100, reactive: $('skin-fx-reactive').checked } : null
    };
  }
  /** Repaint from the fields at once; the save follows a moment later. */
  function changed() {
    var s = current();
    if (!s || s.builtin) return;
    var d = draft(), shown = Object.assign({}, s, d, { colors: {}, effect: d.effect || undefined });
    Object.keys(d.colors).forEach(function (k) { if (d.colors[k]) shown.colors[k] = d.colors[k]; });
    window.laxSkin.draft(shown);
    clearTimeout(saveTimer);
    saveTimer = setTimeout(save, 400);
  }
  async function save() {
    clearTimeout(saveTimer); saveTimer = null;
    if (!editing || (current() || {}).builtin) return;
    if (await post('/api/skins/save', { ref: editing, skin: draft() }, 'Saved.')) await window.laxSkin.load();
  }

  async function open(slug) {
    if (saveTimer) await save();
    window.laxSkin.use(slug);
    editing = slug;
    var s = current();
    if (s) renderEditor(s); else closeEditor();
    renderList();
  }
  async function create() {
    var taken = skins().map(function (s) { return s.name.toLowerCase(); }), name = 'My theme';
    for (var i = 2; taken.indexOf(name.toLowerCase()) >= 0; i++) name = 'My theme ' + i;
    var r = await post('/api/skins/save', { skin: { name: name } }, 'Made ' + name + '. Pick a background or colors below.');
    if (!r) return;
    await window.laxSkin.load();
    open(r.skin.slug);
  }
  /** Upload a file through /api/upload; its url there, for a theme call to copy in. */
  async function upload(file) {
    var form = new FormData();
    form.append('file', file, file.name);
    var r = await apiFetch('/api/upload', { method: 'POST', body: form });
    var data = await r.json();
    if (!r.ok || !data.files || !data.files[0]) throw new Error(data.error || 'Upload failed');
    return data.files[0].url;
  }
  async function setBackground(file, screen) {
    if (saveTimer) await save();
    status('Uploading ' + file.name + '…');
    try {
      var url = await upload(file);
      var said = screen === 'phone' ? 'Phone picture set.' : 'Background set.';
      if (await post('/api/skins/background', { skin: editing, upload: url, name: file.name, screen: screen || 'window' }, said)) { await window.laxSkin.load(); open(editing); }
    } catch (e) { status(e.message); }
  }
  /** Add each picked file as one of the theme's sounds; one that is refused says why and the rest still go in. */
  async function addSounds(files) {
    if (saveTimer) await save();
    var added = 0;
    for (var i = 0; i < files.length; i++) {
      status('Adding ' + files[i].name + '…');
      try {
        var url = await upload(files[i]);
        if (await post('/api/skins/sound', { skin: editing, upload: url, name: files[i].name }, files[i].name + ' added.')) added++;
        else break;
      } catch (e) { status(files[i].name + ': ' + e.message); break; }
    }
    if (added) { await window.laxSkin.load(); open(editing); if (added > 1) status('Added ' + added + ' sounds.'); }
  }

  /** Save the theme as one .laxtheme file, pictures, fonts and sounds included, to send to a friend. */
  async function share() {
    if (saveTimer) await save();
    status('Packing the theme…');
    try {
      var r = await apiFetch('/api/skins/export?skin=' + encodeURIComponent(editing));
      if (!r.ok) { status(((await r.json().catch(function () { return {}; })).error) || 'That theme could not be shared.'); return; }
      var blob = await r.blob(), a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = editing + '.laxtheme';
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(function () { URL.revokeObjectURL(a.href); }, 10000);
      status('Saved ' + a.download + '. Send it to a friend; they add it with Import a theme.');
    } catch (e) { status(e.message); }
  }
  /** Add a theme someone shared, beside your own, and turn it on. */
  async function importTheme(file) {
    status('Importing ' + file.name + '…');
    try {
      var url = await upload(file);
      var made = await post('/api/skins/import', { upload: url }, 'Imported ' + file.name + '.');
      if (made) { await window.laxSkin.load(); open(made.skin.slug); status('Imported as ' + made.skin.name + '. It is on now.'); }
    } catch (e) { status(e.message); }
  }

  function wire() {
    var list = $('skin-list'), ed = $('skin-editor');
    if (!list || !ed) return;
    $('skin-new').addEventListener('click', create);
    $('skin-import').addEventListener('click', function () { $('skin-import-file').click(); });
    $('skin-import-file').addEventListener('change', function (ev) {
      var file = ev.target.files[0];
      ev.target.value = '';
      if (file) importTheme(file);
    });
    list.addEventListener('click', function (ev) {
      var btn = ev.target.closest('[data-skin]');
      if (btn) open(btn.getAttribute('data-skin'));
    });
    var grid = $('theme-grid');
    if (grid) grid.addEventListener('click', function (ev) {
      var btn = ev.target.closest('[data-builtin-skin]');
      if (!btn) return;
      var slug = btn.getAttribute('data-skin');
      // A second click on the theme that is on goes back to the built-in look.
      open(window.laxSkin.active() === slug ? '' : slug);
    });
    ed.addEventListener('input', function (ev) { if (ev.target.type !== 'file') changed(); });
    ed.addEventListener('change', function (ev) {
      if (ev.target.id === 'skin-bg-file' && ev.target.files[0]) setBackground(ev.target.files[0], 'window');
      if (ev.target.id === 'skin-phone-file' && ev.target.files[0]) setBackground(ev.target.files[0], 'phone');
      if (ev.target.id === 'skin-sound-file' && ev.target.files.length) addSounds(Array.prototype.slice.call(ev.target.files));
    });
    ed.addEventListener('click', async function (ev) {
      var id = ev.target.id;
      var sound = ev.target.getAttribute && ev.target.getAttribute('data-skin-sound');
      if (sound) {
        ev.preventDefault();
        if (await post('/api/skins/remove-sound', { skin: editing, sound: sound }, 'Sound removed.')) { await window.laxSkin.load(); open(editing); }
        return;
      }
      if (id === 'skin-close') { if (saveTimer) await save(); closeEditor(); }
      else if (id === 'skin-share') share();
      else if (id === 'skin-copy') {
        var made = await post('/api/skins/copy', { skin: editing }, 'Made your own copy. Change anything below.');
        if (made) { await window.laxSkin.load(); open(made.skin.slug); }
      }
      else if (id === 'skin-bg-remove') {
        ev.preventDefault();
        if (await post('/api/skins/remove-background', { skin: editing }, 'Background removed.')) { await window.laxSkin.load(); open(editing); }
      } else if (id === 'skin-phone-remove') {
        ev.preventDefault();
        if (await post('/api/skins/remove-background', { skin: editing, screen: 'phone' }, 'Phone picture removed.')) { await window.laxSkin.load(); open(editing); }
      } else if (id === 'skin-delete') {
        var s = current();
        if (!s || !confirm('Delete the ' + s.name + ' theme? Its folder goes to the trash, where you can restore it, and it is removed from your other synced computers.')) return;
        clearTimeout(saveTimer); saveTimer = null;
        if (await post('/api/skins/remove', { skin: editing }, 'Deleted ' + s.name + '.')) { closeEditor(); await window.laxSkin.load(); }
      }
    });
    document.addEventListener('lax-skins-loaded', renderList);
    document.addEventListener('lax-effect-error', function (ev) { status('This theme\'s moving layer stopped: ' + ev.detail); });
    renderList();
  }

  document.addEventListener('DOMContentLoaded', wire);
}());
