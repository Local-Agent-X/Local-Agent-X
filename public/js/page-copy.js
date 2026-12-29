// ── Edit by hand, for a page that already exists ──
// A mockup the agent wrote opens straight in the hand editor (mockup-editor.js).
// An app that is already built cannot: its page is drawn by its scripts, and
// what the editor saves is the document as it stands. So the page on screen is
// copied as it looks now, the copy is saved as a mockup of its own
// (src/routes/apps-hand-copy.ts) and opened in the same editor, and Save and
// send tells the agent to make the edits in the real source. The app itself is
// never written here.
//
// Two places show a page, so two buttons start this:
//   Preview       an app opened with Edit. The page copies itself: the frame
//                 bridge runs page-freeze.js in it and posts the document back.
//   Browser pane  whatever page of this computer the pane shows, which is how
//                 a project outside the apps folder is seen at all. The desktop
//                 runs the same page-freeze.js in that view
//                 (desktop/src/browser-freeze-page.ts); it is not offered where
//                 there is no desktop app, nor for a page from the internet.
//
// The page is not trusted. Its answer counts only from the preview frame's own
// window and origin, for the one press that asked (a one-time number), and the
// server cleans what it sent before anything is written.

(function() {
  const SURFACE = 'preview';
  const ANSWER_MS = 20000;
  const LOCAL_PAGE = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i;

  // The one copy being made: which chat pressed, from where, and for the
  // Preview the number its answer must carry.
  let making = null;
  let browserAddress = '';

  function el(id) { return document.getElementById(id); }
  function chatId() { return typeof activeChat !== 'undefined' && activeChat && activeChat.id ? activeChat.id : ''; }
  function desktopBrowser() { return window.desktop && window.desktop.browser && typeof window.desktop.browser.freezePage === 'function' ? window.desktop.browser : null; }

  function say(where, words) {
    const at = el(`${where}-copy-status`);
    if (at) at.textContent = words;
  }

  function draw() {
    const button = el('browser-edit-by-hand-btn');
    if (!button) return;
    const local = LOCAL_PAGE.test(browserAddress);
    button.style.display = desktopBrowser() ? '' : 'none';
    button.disabled = !!making || !local;
    button.title = local ? 'Copy this page as it looks now and change the copy yourself. Your edits go to the agent to make in the app.'
      : 'Only a page this computer serves (localhost) can be edited by hand.';
  }

  function begin(where) {
    if (making) return null;
    const chat = chatId();
    if (!chat) { say(where, 'Open a chat first: your edits are sent to it.'); return null; }
    making = { where, chat, nonce: '', origin: '', app: '', timer: 0 };
    say(where, 'Copying the page…');
    draw();
    return making;
  }

  function finish(mine, words) {
    if (making !== mine) return;
    clearTimeout(mine.timer);
    making = null;
    say(mine.where, words);
    draw();
  }

  /** Save what the page sent as a copy, and open the copy in the editor. */
  async function keep(mine, page, from) {
    let status = 0, data = {};
    try {
      const r = await fetch(`${API}/api/apps/hand-copy`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${AUTH_TOKEN}` },
        body: JSON.stringify({ html: page.html, title: page.title, from, sessionId: mine.chat }),
      });
      status = r.status;
      data = await r.json().catch(() => ({}));
    } catch (e) { data = { error: e.message }; }
    if (making !== mine) return;
    if (status !== 200 || !data.ok || typeof data.app !== 'string') {
      finish(mine, `Not copied. ${data.error || `The server answered ${status || 'nothing'}.`}`);
      return;
    }
    finish(mine, '');
    if (window.laxMockupEditor) window.laxMockupEditor.editCopy(mine.chat, data.app, mine.where === 'browser' ? 'browser' : '');
  }

  // ── From the Preview ──

  function fromPreview(app) {
    const page = _previewWindowOf(SURFACE);
    const origin = _previewOriginOf(SURFACE);
    if (!app || !page || !origin) return;
    const mine = begin('preview');
    if (!mine) return;
    mine.app = app;
    mine.origin = origin;
    mine.nonce = crypto.randomUUID();
    mine.timer = setTimeout(() => finish(mine, 'The page did not answer. Reload it and try again.'), ANSWER_MS);
    page.postMessage({ type: 'lax-page-freeze', nonce: mine.nonce }, origin);
  }

  window.addEventListener('message', (e) => {
    const mine = making;
    if (!mine || mine.where !== 'preview' || !mine.nonce || _pickerSurfaceOf(e) !== SURFACE || e.origin !== mine.origin) return;
    const d = e.data;
    if (!d || d.type !== 'lax-page-copy' || d.nonce !== mine.nonce) return;
    // One press takes one document.
    mine.nonce = '';
    clearTimeout(mine.timer);
    if (typeof d.html !== 'string' || !d.html) { finish(mine, 'The page could not be copied. Reload it and try again.'); return; }
    keep(mine, { html: d.html, title: typeof d.title === 'string' ? d.title : '' }, { app: mine.app });
  });

  // ── From the Browser pane ──

  async function fromBrowser() {
    const browser = desktopBrowser();
    if (!browser) return;
    const mine = begin('browser');
    if (!mine) return;
    let got = null;
    try { got = await browser.freezePage(); } catch (e) { got = { error: e.message }; }
    if (making !== mine) return;
    if (!got || typeof got.html !== 'string' || !got.html) {
      finish(mine, `Not copied. ${(got && got.error) || 'The page did not answer.'}`);
      return;
    }
    keep(mine, { html: got.html, title: typeof got.title === 'string' ? got.title : '' }, { url: got.url });
  }

  window.laxPageCopy = {
    fromPreview, fromBrowser,
    /** The Browser pane's shown view is at `url` (browser-tab.js). */
    browserAt: (url) => { browserAddress = typeof url === 'string' ? url : ''; draw(); },
  };

  // browser-tab.js may have heard where the pane is before this file loaded.
  const browser = desktopBrowser();
  if (browser && browser.getNavState) Promise.resolve(browser.getNavState()).then((s) => { if (s && !browserAddress) window.laxPageCopy.browserAt(s.url); }).catch(() => {});
  draw();
})();
