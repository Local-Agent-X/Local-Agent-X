// ── A theme's overlay, on top of the app in one corner ─────────────────────
// What a theme draws over the panels: a game's minimap and gauges, a status
// plate (src/skins/skin-overlay.ts holds the rules and the saved shape). Its
// code runs in a sandboxed frame made by skin-effect-frame.js, the same as the
// moving layer's: no origin, no network, nothing of this page but the state
// posted to it. So it can draw and nothing else.
//
// Over the app, three rules keep it from being used against the user:
//   • the frame never takes a click (pointer-events none);
//   • the click spots are buttons made here from the theme's list, each doing
//     one fixed thing from ACTIONS below, never the theme's code;
//   • while an approval card or a threat consent button is waiting, the whole
//     overlay is hidden (skin-style.js decides when), so it can never cover
//     or imitate Approve and Deny.
// Off on narrow (phone) windows, as the moving layer is.
//
// The state is the moving layer's (skin-effects.js frameState) plus usage:
// the subscription's windows from GET /api/usage/limits, [{ label, used,
// resetsIn }], empty when the provider has reported none.
(function () {
  var USAGE_EVERY_MS = 60000;
  var ACTIONS = {
    settings: function () { if (window.openSettings) window.openSettings(); },
    themes: function () { if (window.openSettings) window.openSettings('appearance'); },
    new_chat: function () { if (typeof newChat === 'function') newChat(); },
    toggle_sidebar: function () { if (typeof toggleSidePanel === 'function') toggleSidePanel('left'); },
    toggle_agents: function () { if (typeof toggleSidePanel === 'function') toggleSidePanel('right'); }
  };
  var box = null, sandbox = null, shownKey = '', failedKey = '', codeOf = {};
  var usage = [], usageTimer = 0;

  function token() { return (typeof AUTH_TOKEN === 'string' && AUTH_TOKEN) || new URLSearchParams(location.search).get('token') || localStorage.getItem('lax_token') || ''; }

  async function readUsage() {
    try {
      var r = await fetch('/api/usage/limits', { headers: { Authorization: 'Bearer ' + token() } });
      if (!r.ok) return;
      var newest = ((await r.json()).providers || [])[0];
      var now = Date.now();
      usage = newest ? newest.windows.map(function (w) {
        return { label: w.label, used: w.usedFraction, resetsIn: w.resetsAt ? Math.max(0, Math.round((w.resetsAt - now) / 1000)) : null };
      }) : [];
    } catch (e) { /* offline: the last numbers stay */ }
  }

  function state() {
    var s = window.laxEffects && window.laxEffects.frameState ? window.laxEffects.frameState() : {};
    s.usage = usage;
    return s;
  }

  function guard() {
    if (box) box.style.visibility = window.laxApprovalWaiting && window.laxApprovalWaiting() ? 'hidden' : '';
  }

  function remove() {
    if (sandbox) sandbox.stop();
    if (box) box.remove();
    if (usageTimer) { clearInterval(usageTimer); usageTimer = 0; }
    box = null; shownKey = '';
  }

  function place(o) {
    box = document.createElement('div');
    box.id = 'skin-overlay';
    var v = o.corner.split('-');
    box.style[v[0]] = o.offsetY + 'px';
    box.style[v[1]] = o.offsetX + 'px';
    box.style.width = o.width + 'px';
    box.style.height = o.height + 'px';
    o.spots.forEach(function (spot) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'skin-overlay-spot';
      b.title = spot.label;
      b.setAttribute('aria-label', spot.label);
      b.style.left = spot.x + 'px'; b.style.top = spot.y + 'px';
      b.style.width = spot.w + 'px'; b.style.height = spot.h + 'px';
      b.addEventListener('click', function () { if (Object.prototype.hasOwnProperty.call(ACTIONS, spot.action)) ACTIONS[spot.action](); });
      box.appendChild(b);
    });
    document.body.appendChild(box);
  }

  async function show(skin) {
    var o = skin && skin.overlay;
    var key = o && window.laxSkin ? skin.slug + '@' + (skin.updatedAt || '') : '';
    if (key === shownKey) return;
    remove();
    if (!key || key === failedKey || window.innerWidth < 768 || !window.laxSandboxFrame) return;
    shownKey = key;
    if (!(key in codeOf)) {
      try {
        var r = await fetch(window.laxSkin.fileUrl(skin, o.code), { headers: { Authorization: 'Bearer ' + token() } });
        codeOf[key] = r.ok ? await r.text() : '';
      } catch (e) { codeOf[key] = ''; }
    }
    if (shownKey !== key || !codeOf[key]) return;
    place(o);
    if (!sandbox) sandbox = window.laxSandboxFrame('skin-overlay-frame', 'lax-overlay-error');
    sandbox.start(codeOf[key], state, box);
    readUsage();
    usageTimer = setInterval(readUsage, USAGE_EVERY_MS);
    guard();
  }

  var current = null;
  document.addEventListener('lax-skin-painted', function (ev) { current = ev.detail; show(current); });
  document.addEventListener('lax-approval-waiting', guard);
  // Its code threw: off until the theme changes (skin-effect-frame.js already removed the frame).
  document.addEventListener('lax-overlay-error', function () { failedKey = shownKey; remove(); });
  window.addEventListener('resize', function () {
    var fits = window.innerWidth >= 768;
    if (fits && !box && current) show(current);
    else if (!fits && box) remove();
  });
})();
