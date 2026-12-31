// The empty chat screen: the wordmark, one line that greets the user by name,
// and an example request in the composer.
//
// The static #empty in app.html is what first paint shows, so it carries the
// same skeleton as emptyHTML() with the greeting left blank; this file fills it
// (test/home-empty-state-parity.test.ts holds the two together).
(function () {
  var NAME_KEY = 'lax_greeting_name';
  var DEFAULT_PLACEHOLDER = 'Message Agent X...';

  // Each line is [before the name, after the name]. Slot 0 is the time of day.
  var LINES = [
    null,
    ["What's next", '?'],
    ['Back at it', ''],
    ['Where were we', '?'],
    ['Ready when you are', ''],
    ['What are we making', '?'],
  ];

  // What the app can be asked for, shown one at a time where the user types.
  var EXAMPLES = [
    'Research a question, with sources...',
    'Build an app from an idea...',
    'Schedule a job that runs every morning...',
    'Open one of your apps and keep going...',
    'Ask about a file on this computer...',
  ];

  function timeOfDay(date) {
    var h = date.getHours();
    if (h >= 5 && h < 12) return 'Good morning';
    if (h >= 12 && h < 17) return 'Good afternoon';
    return 'Good evening';
  }

  /** The name to greet with: the first word of the one the profile gives. */
  function firstName(full) {
    var word = String(full || '').trim().split(/\s+/)[0] || '';
    return word.length > 24 ? '' : word;
  }

  /** Which line this app open greets with: the time of day half the time. */
  function pickSlot(random) {
    if (random() < 0.5) return 0;
    return 1 + Math.min(LINES.length - 2, Math.floor(random() * (LINES.length - 1)));
  }

  /** The greeting for a slot. With no name the line stands without one. */
  function greetingText(slot, name, date) {
    var line = LINES[slot];
    var said = name ? ', ' + name : '';
    if (!line) return timeOfDay(date) + said;
    return line[0] + said + line[1];
  }

  // Chosen once per app open, so the line does not change under the reader on
  // every chat switch. The time of day is still read when it is drawn.
  var slot = pickSlot(Math.random);
  var exampleAt = Math.floor(Math.random() * EXAMPLES.length);

  function savedName() {
    try { return localStorage.getItem(NAME_KEY) || ''; } catch { return ''; }
  }

  function emptyHTML() {
    return '<div id="empty"><div class="home-hero">'
      + '<h2>LOCAL AGENT X</h2><p class="home-greeting"></p>'
      + '</div></div>';
  }

  function paintGreeting() {
    var el = document.querySelector('#empty .home-greeting');
    if (el) el.textContent = greetingText(slot, firstName(savedName()), new Date());
  }

  // The composer shows an example only on the empty screen, and only in place
  // of its own default or an earlier example: a room's hint is left alone.
  function paintComposerHint() {
    var input = document.getElementById('msg-input');
    if (!input) return;
    var ours = input.placeholder === DEFAULT_PLACEHOLDER || EXAMPLES.indexOf(input.placeholder) !== -1;
    if (!ours) return;
    input.placeholder = document.getElementById('empty') ? EXAMPLES[exampleAt] : DEFAULT_PLACEHOLDER;
  }

  /**
   * How far to move the hero sideways so it sits on the middle of the window,
   * for a column at `left` that is `width` wide. It stops at the column's edge:
   * the words never slide under a sidebar.
   */
  function artShift(windowWidth, left, width, heroWidth) {
    var want = windowWidth / 2 - (left + width / 2);
    var room = Math.max(0, (width - heroWidth) / 2);
    return Math.round(Math.max(-room, Math.min(room, want)));
  }

  // A theme's picture fills the whole window (#skin-bg, skin.js), so the hero
  // is centred on the window to stay on it whichever sidebars are open. The
  // app's own art fills the chat column, where the hero already is.
  function centerOnArt() {
    var empty = document.getElementById('empty');
    var hero = empty && empty.querySelector('.home-hero');
    if (!hero) return;
    var shift = 0;
    if (document.querySelector('#skin-bg .skin-media')) {
      var box = empty.getBoundingClientRect();
      shift = artShift(window.innerWidth, box.left, box.width, hero.offsetWidth);
    }
    hero.style.setProperty('--art-shift', shift + 'px');
  }

  window.renderEmptyInto = function (el) {
    el.innerHTML = emptyHTML();
    exampleAt = (exampleAt + 1) % EXAMPLES.length;
    paintGreeting();
    paintComposerHint();
    centerOnArt();
  };

  // The name is the one the profile gives (USER.md, read by /api/memory/identity).
  // It is kept for the next open so the greeting is right at first paint.
  async function refreshName() {
    if (typeof apiJson !== 'function') return;
    try {
      var profile = await apiJson('/api/memory/identity');
      var fields = (profile && profile.user && profile.user.fields) || [];
      var field = fields.find(function (f) { return f.label === 'Name'; });
      var name = field ? String(field.value || '') : '';
      if (name === savedName()) return;
      try { localStorage.setItem(NAME_KEY, name); } catch { /* storage is off: greet without a name next open */ }
      paintGreeting();
      centerOnArt();
    } catch { /* no profile to read: the greeting stands without a name */ }
  }

  function start() {
    paintGreeting();
    paintComposerHint();
    // The first send removes #empty (chat-send.js); the hint leaves with it.
    var messages = document.getElementById('messages');
    if (messages && typeof MutationObserver === 'function') {
      new MutationObserver(paintComposerHint).observe(messages, { childList: true });
    }
    // The column moves when a sidebar opens, closes or is dragged, and the
    // picture comes and goes with the theme.
    centerOnArt();
    // #chat-main is watched as well as the list: the list can keep its width
    // and still move when the column around it grows or shrinks.
    if (typeof ResizeObserver === 'function') {
      var moved = new ResizeObserver(centerOnArt);
      [messages, document.getElementById('chat-main')].forEach(function (el) { if (el) moved.observe(el); });
    }
    window.addEventListener('resize', centerOnArt);
    document.addEventListener('lax-skin-painted', centerOnArt);
    refreshName();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }

  window.homeGreeting = { firstName: firstName, pickSlot: pickSlot, greetingText: greetingText, artShift: artShift, lineCount: LINES.length };
})();
