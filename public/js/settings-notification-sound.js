// Settings → Appearance → Notification sound. The desktop app owns the setting
// and the sound file (desktop/src/notification-sound.ts); this card only shows
// it and changes it, so it stays hidden in a plain browser tab, where the
// toasts are not the app's. "My sound" can only be picked once a file has
// been chosen: choosing one turns it on.
(function () {
  function $(id) { return document.getElementById(id); }
  function bridge() { return window.desktop && window.desktop.notificationSound; }

  function render(state) {
    if (!state) return;
    var select = $('notif-sound-select');
    var mine = select.querySelector('option[value="custom"]');
    mine.textContent = state.fileName ? 'My sound: ' + state.fileName : 'My sound';
    mine.disabled = !state.fileName;
    select.value = state.choice;
    $('notif-sound-choose').textContent = state.fileName ? 'Choose another file…' : 'Choose sound file…';
    $('notif-sound-status').textContent = state.error || '';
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
    $('notif-sound-test').addEventListener('click', function () {
      api.test();
      $('notif-sound-status').textContent = 'Sent a test notification.';
    });
    run(api.get);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
