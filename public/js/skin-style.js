// ── A theme's own stylesheet (src/skins/skin-style.ts) ────────────────────
// skin.js paints colors, the background and the moving layer; a theme can
// also carry a stylesheet with its own pictures and fonts (stone panels, a
// game font, picture buttons). This puts it after the app's CSS when the
// theme is painted (lax-skin-painted) and takes it out when it is not.
//
// The server checks the sheet as it serves it (/api/skins/style): it names
// only the theme's own files, by bare name. Each url(name) is pointed at that
// file here, with the token the file route needs.
//
// While an approval card or a threat consent button is waiting, the sheet is
// set aside (media "not all"), so Approve and Deny always look like the app's
// own, whatever a shared theme says. It comes back once they are answered.
// The theme's overlay (skin-overlay.js) is set aside by the same check:
// laxApprovalWaiting(), and the lax-approval-waiting event when it changes.
(function () {
  var styleEl = null, shownKey = '', textOf = {}, wasWaiting = false;
  var WAITING = '.approval-card:not(.approved):not(.denied), .threat-consent-action:not(:disabled)';

  function token() { return (typeof AUTH_TOKEN === 'string' && AUTH_TOKEN) || new URLSearchParams(location.search).get('token') || localStorage.getItem('lax_token') || ''; }

  function waiting() { return !!document.querySelector(WAITING); }
  function guard() {
    var now = waiting();
    if (styleEl) styleEl.media = now ? 'not all' : 'all';
    if (now !== wasWaiting) { wasWaiting = now; document.dispatchEvent(new CustomEvent('lax-approval-waiting', { detail: now })); }
  }
  window.laxApprovalWaiting = waiting;

  function remove() {
    if (styleEl) styleEl.remove();
    styleEl = null; shownKey = '';
  }

  async function show(skin) {
    if (!skin || !skin.style || !window.laxSkin) return remove();
    var key = skin.slug + '@' + (skin.updatedAt || '');
    if (key === shownKey) return;
    shownKey = key;
    if (!(key in textOf)) {
      try {
        var r = await fetch('/api/skins/style?skin=' + encodeURIComponent(skin.slug), { headers: { Authorization: 'Bearer ' + token() } });
        textOf[key] = r.ok ? await r.text() : '';
      } catch (e) { textOf[key] = ''; }
    }
    if (shownKey !== key) return;     // another theme was painted while this one loaded
    var css = textOf[key].replace(/\b(url|src)\(\s*["']?([A-Za-z0-9][A-Za-z0-9._-]*)["']?\s*\)/gi, function (m, fn, name) {
      return fn + '("' + window.laxSkin.fileUrl(skin, name) + '")';
    });
    if (!css) return remove();
    if (!styleEl) {
      styleEl = document.createElement('style');
      styleEl.id = 'skin-style';
    }
    styleEl.textContent = css;
    // Last in <head>, so the theme's rules come after the app's own.
    document.head.appendChild(styleEl);
    guard();
  }

  document.addEventListener('lax-skin-painted', function (ev) { show(ev.detail); });
  new MutationObserver(guard).observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'disabled'] });
})();
