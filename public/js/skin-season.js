// ── The seasonal theme's one-time notice ────────────────────────────────
// When the app turns a seasonal theme on by itself (src/skins/seasonal-skin.ts)
// the user is told once, here, with a way straight back to what they had.
// Either answer is remembered on the server, so the notice never returns for
// that season, in this window or any other. Until it is answered it shows on
// every load: closing the window is not an answer.
(function () {
  var el = null;

  function token() { return (typeof AUTH_TOKEN === 'string' && AUTH_TOKEN) || new URLSearchParams(location.search).get('token') || localStorage.getItem('lax_token') || ''; }
  function hide() { if (el) { el.remove(); el = null; } }

  async function answer(keep) {
    hide();
    try {
      await fetch('/api/skins/season', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token() },
        body: JSON.stringify({ keep: keep })
      });
    } catch (e) { /* offline: it is asked again on the next load */ }
    if (window.laxSkin) window.laxSkin.load();
  }

  function button(label, cls, keep) {
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'action-btn ' + cls;
    b.textContent = label;
    b.addEventListener('click', function () { answer(keep); });
    return b;
  }

  function show(notice) {
    if (el) return;
    el = document.createElement('div');
    el.className = 'skin-season-notice';
    el.setAttribute('role', 'status');
    var text = document.createElement('div');
    text.className = 'skin-season-text';
    var title = document.createElement('strong');
    title.textContent = 'The ' + notice.name + ' theme is on for the season.';
    var more = document.createElement('span');
    more.textContent = ' It switches itself back when the season ends. You can change it any time in Settings → Appearance.';
    text.appendChild(title);
    text.appendChild(more);
    var row = document.createElement('div');
    row.className = 'btn-row';
    row.appendChild(button('Keep it', 'primary', true));
    row.appendChild(button('Switch back', 'secondary', false));
    el.appendChild(text);
    el.appendChild(row);
    document.body.appendChild(el);
  }

  document.addEventListener('lax-skins-loaded', function () {
    var notice = window.laxSkin && window.laxSkin.notice();
    if (notice) show(notice); else hide();
  });
}());
