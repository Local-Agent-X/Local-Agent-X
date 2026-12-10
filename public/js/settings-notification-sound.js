// Settings → Appearance → Notification sound. The desktop app owns the setting
// and the sound files (desktop/src/notification-sound.ts); this card only shows
// it and changes it, so it stays hidden in a plain browser tab, where the
// toasts are not the app's. "My sounds" can only be picked once a sound has
// been added: adding one turns it on. With more than one, a notification plays
// one of them at random. "The theme's sounds" plays those of the theme that is
// on (skin-sounds.js); a theme without any plays the system sound meanwhile.
(function () {
  function $(id) { return document.getElementById(id); }
  function bridge() { return window.desktop && window.desktop.notificationSound; }
  function esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }

  function render(state) {
    if (!state) return;
    var names = state.fileNames || [];
    var select = $('notif-sound-select');
    var mine = select.querySelector('option[value="custom"]');
    mine.textContent = names.length > 1 ? 'My sounds (' + names.length + ', one at random)' : names.length ? 'My sound: ' + names[0] : 'My sounds';
    mine.disabled = !names.length;
    var themed = select.querySelector('option[value="theme"]');
    themed.textContent = state.themeSounds ? 'The theme\'s sounds (' + state.themeName + ', ' + state.themeSounds + ')'
      : 'The theme\'s sounds (' + (state.themeName ? state.themeName + ' has none' : 'no theme on') + ')';
    select.value = state.choice;
    $('notif-sound-list').innerHTML = names.map(function (n) {
      return '<span class="field-hint" style="display:inline-flex;align-items:center;gap:4px;border:1px solid var(--border);border-radius:12px;padding:2px 8px">' + esc(n) +
        ' <button type="button" class="update-dismiss" data-remove-sound="' + esc(n) + '" title="Remove ' + esc(n) + '" aria-label="Remove ' + esc(n) + '">&times;</button></span>';
    }).join('');
    var choose = $('notif-sound-choose');
    choose.disabled = names.length >= state.max;
    choose.textContent = names.length >= state.max ? 'Up to ' + state.max + ' sounds' : names.length ? 'Add more sounds…' : 'Add sounds…';
    $('notif-sound-status').textContent = state.error || (names.length ? names.length + ' of ' + state.max : '');
  }

  async function run(call) {
    try { render(await call()); }
    catch (e) { $('notif-sound-status').textContent = e.message; }
  }

  function init() {
    var api = bridge();
    var card = $('notif-sound-card');
    if (!api || !card) return;
    card.style.display = '';
    $('notif-sound-select').addEventListener('change', function () {
      var choice = this.value;
      run(function () { return api.set(choice); });
    });
    $('notif-sound-choose').addEventListener('click', function () { run(api.choose); });
    $('notif-sound-list').addEventListener('click', function (ev) {
      var btn = ev.target.closest('[data-remove-sound]');
      if (!btn || typeof api.remove !== 'function') return;
      var name = btn.getAttribute('data-remove-sound');
      run(function () { return api.remove(name); });
    });
    $('notif-sound-test').addEventListener('click', function () {
      api.test();
      $('notif-sound-status').textContent = 'Sent a test notification.';
    });
    // The theme's name and sounds change when another theme is turned on.
    // skin-sounds.js, loaded earlier, has told the app already: its listener
    // runs first and main answers the two calls in the order they were sent.
    document.addEventListener('lax-skin-painted', function () { run(api.get); });
    run(api.get);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
