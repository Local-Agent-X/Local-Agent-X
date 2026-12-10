// ── A theme's notification sounds ──
// A theme can ship up to 10 sounds (src/skins/skin-files.ts). When the user's
// notification sound is "the theme's" (desktop/src/notification-sound.ts), the
// desktop app keeps the toast quiet and asks this window to play one: it says
// which by its place in the theme's list, picked at random there. So the app
// is told, each time skin.js paints a theme, its name and how many sounds it
// has. The sound is fetched from the theme's folder like its background
// (laxSkin.fileUrl) and cut off after a few seconds, as the user's own are.
// In a plain browser tab there is no desktop app to tell, and nothing runs.
(function () {
  var api = window.desktop && window.desktop.notificationSound;
  if (!api || typeof api.theme !== 'function' || typeof api.onPlayThemeSound !== 'function') return;

  var MAX_PLAY_MS = 8000;
  var MIME = { mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', m4a: 'audio/mp4', aac: 'audio/aac', flac: 'audio/flac', webm: 'audio/webm' };
  var theme = null, reported = '', stopCurrent = null;

  function token() { return (typeof AUTH_TOKEN === 'string' && AUTH_TOKEN) || new URLSearchParams(location.search).get('token') || localStorage.getItem('lax_token') || ''; }

  document.addEventListener('lax-skin-painted', function (ev) {
    theme = ev.detail;
    var sounds = theme && Array.isArray(theme.sounds) ? theme.sounds.length : 0;
    var info = { name: theme ? theme.name : '', sounds: sounds };
    var key = JSON.stringify(info);
    if (key === reported) return; // a draft repaint while editing changes nothing here
    reported = key;
    api.theme(info);
  });

  api.onPlayThemeSound(async function (index) {
    var file = theme && Array.isArray(theme.sounds) ? theme.sounds[index] : null;
    if (!file || !window.laxSkin) return;
    try {
      var r = await fetch(window.laxSkin.fileUrl(theme, file), { headers: { Authorization: 'Bearer ' + token() } });
      if (!r.ok) return;
      var ext = (file.split('.').pop() || '').toLowerCase();
      var url = URL.createObjectURL(new Blob([await r.arrayBuffer()], { type: MIME[ext] || 'audio/mpeg' }));
      if (stopCurrent) stopCurrent();
      var audio = new Audio(url);
      var timer = setTimeout(stop, MAX_PLAY_MS);
      function stop() {
        clearTimeout(timer);
        audio.pause();
        URL.revokeObjectURL(url);
        if (stopCurrent === stop) stopCurrent = null;
      }
      stopCurrent = stop;
      audio.onended = stop;
      audio.play().catch(stop);
    } catch (e) { /* the toast is already shown; a sound that cannot load stays quiet */ }
  });
})();
