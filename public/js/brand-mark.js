// ── The app's own mark: its icon and "Local Agent X", top left ────────────
// A theme restyles the window with a stylesheet of its own (skin-style.js)
// and can draw over it (skin-overlay.js). The icon and the name are the one
// part no theme changes, covers or removes, whoever wrote it. The server's
// check cannot promise that (any selector may match them, `*` included), so
// they are kept where a theme's CSS does not reach:
//   • a closed shadow root, whose `!important` rules win over every rule of
//     the page, `!important` and inline ones too (the cascade puts the inner
//     tree's important declarations last), so nothing outside restyles them;
//   • the browser's top layer (a popover), above every z-index, so nothing a
//     theme paints covers them;
//   • a child of <html>, not of <body>, so hiding, fading or shrinking the
//     body or the title bar leaves them. <html> is the one ancestor left, and
//     the properties that would take them with it are held on it below.
// The bar behind them is still the theme's: the mark sits on the bar's own
// color (shared-theme.js hands it over with the native buttons' color), and
// the name is written in whichever of two inks reads better on it.
//
// Windows and Linux desktop only, where the app draws its own title bar.
(function () {
  var LIGHT = [224, 224, 232], DARK = [26, 26, 46];
  // On <html>, each of these would hide or move the mark with everything else.
  var HELD_ON_ROOT = {
    display: 'block', opacity: '1', filter: 'none', zoom: '1', transform: 'none', translate: 'none', rotate: 'none',
    scale: 'none', 'clip-path': 'none', 'mask-image': 'none', 'mix-blend-mode': 'normal', 'content-visibility': 'visible',
    contain: 'none', perspective: 'none'
  };
  // system-ui is a keyword, not a font name, so a theme's @font-face cannot take it over.
  var CSS = [
    ':host{all:initial !important;direction:ltr !important;unicode-bidi:normal !important;',
    'display:flex !important;align-items:center !important;box-sizing:border-box !important;',
    'position:fixed !important;top:0 !important;left:0 !important;width:124px !important;height:32px !important;',
    'padding:0 0 0 8px !important;gap:8px !important;overflow:hidden !important;white-space:nowrap !important;',
    'font:600 12px/32px system-ui,sans-serif !important;letter-spacing:.01em !important;user-select:none !important;',
    '-webkit-app-region:drag !important}',
    ':host::before,:host::after,:host::backdrop{content:none !important;display:none !important}',
    'img{width:16px;height:16px;flex:none}'
  ].join('');
  var plate = null, paper = [18, 18, 26];

  function luminance(c) {
    var v = c.map(function (n) { n /= 255; return n <= 0.03928 ? n / 12.92 : Math.pow((n + 0.055) / 1.055, 2.4); });
    return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2];
  }
  function contrast(a, b) {
    var x = luminance(a), y = luminance(b);
    return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
  }
  function css(c) { return 'rgb(' + c.join(',') + ')'; }

  function paint() {
    if (!plate) return;
    var ink = contrast(LIGHT, paper) >= contrast(DARK, paper) ? LIGHT : DARK;
    plate.textContent = ':host{background:' + css(paper) + ' !important;color:' + css(ink) + ' !important}';
  }

  function show() {
    var root = document.documentElement;
    Object.keys(HELD_ON_ROOT).forEach(function (name) { root.style.setProperty(name, HELD_ON_ROOT[name], 'important'); });
    var host = document.createElement('div');
    host.id = 'app-brand';
    host.setAttribute('popover', 'manual');
    var shadow = host.attachShadow({ mode: 'closed' });
    var rules = document.createElement('style');
    rules.textContent = CSS;
    plate = document.createElement('style');
    var icon = document.createElement('img');
    icon.src = '/favicon.png';
    icon.alt = '';
    var name = document.createElement('span');
    name.textContent = 'Local Agent X';
    shadow.append(rules, plate, icon, name);
    paint();
    root.appendChild(host);
    host.showPopover();
  }

  /** The title bar's color as [r, g, b], each time a theme or mode changes it. */
  window.laxBrandMark = { paintOn: function (rgb) { paper = rgb; paint(); } };

  // With the rest of the shell, once it is built (the boot reveal gate, app.css).
  function ready() {
    var has = document.body.classList;
    if (!has.contains('platform-win') || !has.contains('app-ready')) return false;
    show();
    return true;
  }
  if (!ready()) {
    var gate = new MutationObserver(function () { if (ready()) gate.disconnect(); });
    gate.observe(document.body, { attributes: true, attributeFilter: ['class'] });
  }
})();
