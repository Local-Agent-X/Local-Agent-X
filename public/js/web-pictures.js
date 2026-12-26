// ── Chat: a reply's picture at a web address, shown as the app's saved copy ──
//
// md() writes a picture on another site as a link, `a.web-picture`
// (webPictureHtml, shared-escape.js): the page loads pictures from this app
// only, so it never fetches one from the web itself. For a link in the open
// chat, this asks the
// server for a copy (POST /api/chat/reply-picture, src/routes/reply-pictures.ts).
// The server fetches the picture and keeps it only when the address came from
// outside the model (the owner typed it, or a web search returned it); then
// the link is replaced by the copy, which is a chat picture like any other
// (the viewer, the right-click menu). On any other answer the link stays a
// link, and a click opens the address in the browser.
//
// When it asks: once the reply is finished. While a reply is still being
// written its turn is not in the stored chat, which is what the server reads,
// and a picture arriving mid-sentence moves the text being read.
//
// External deps (resolved at call time): apiPost (shared-api.js), activeChat
// (app-state.js), ChatStreamStore (chat-stream-store.js), AUTH_TOKEN (shared.js).

(function () {
  var copies = new Map();    // "<chat>\n<address>" -> the copy's served address
  var refusedAt = new Map(); // same key -> how many messages the chat had when the server said no
  var asking = new Map();    // same key -> the ask under way
  var broken = new Set();    // keys whose copy did not draw: left as links
  var waiting = false;       // a link was left for when its reply finishes

  function openChat(link) {
    var chat = typeof activeChat !== 'undefined' ? activeChat : null;
    return chat && chat.id && link.closest('#messages') ? chat : null;
  }

  function isBeingWritten(chatId) {
    return typeof ChatStreamStore !== 'undefined' && ChatStreamStore.isStreaming(chatId);
  }

  function withToken(src) {
    return src + ((typeof AUTH_TOKEN === 'string' && AUTH_TOKEN) ? '?token=' + encodeURIComponent(AUTH_TOKEN) : '');
  }

  function draw(link, key, src) {
    if (!link.isConnected || broken.has(key)) return;
    var img = document.createElement('img');
    img.className = 'inline-chat-img';
    img.alt = link.textContent || 'image';
    // A copy that will not draw (deleted from the workspace since) leaves the link.
    img.addEventListener('error', function () {
      broken.add(key);
      if (img.isConnected) img.replaceWith(link);
    });
    img.src = withToken(src);
    link.replaceWith(img);
  }

  function askFor(chatId, address) {
    return apiPost('/api/chat/reply-picture', { session: chatId, url: address }).then(
      function (d) { return d && typeof d.src === 'string' && d.src.indexOf('/images/') === 0 ? d.src : null; },
      function () { return null; }
    );
  }

  function resolveWebPicture(link) {
    var chat = openChat(link);
    var address = link.getAttribute('href');
    if (!chat || !/^https?:\/\//i.test(address || '') || typeof apiPost !== 'function') return;
    var key = chat.id + '\n' + address;
    if (copies.has(key)) { draw(link, key, copies.get(key)); return; }
    if (isBeingWritten(chat.id)) { waiting = true; return; }
    var length = Array.isArray(chat.messages) ? chat.messages.length : 0;
    if (refusedAt.get(key) === length) return;
    var ask = asking.get(key);
    if (!ask) {
      ask = askFor(chat.id, address).then(function (src) {
        asking.delete(key);
        if (src) copies.set(key, src); else refusedAt.set(key, length);
        return src;
      });
      asking.set(key, ask);
    }
    ask.then(function (src) { if (src) draw(link, key, src); });
  }

  function resolveWebPictures(root) {
    if (!root || root.nodeType !== 1) return;
    if (root.matches('a.web-picture')) resolveWebPicture(root);
    var links = root.querySelectorAll('a.web-picture');
    for (var i = 0; i < links.length; i++) resolveWebPicture(links[i]);
  }
  window.resolveWebPictures = resolveWebPictures;

  function start() {
    resolveWebPictures(document.body);
    new MutationObserver(function (changes) {
      for (var i = 0; i < changes.length; i++) {
        var added = changes[i].addedNodes;
        for (var j = 0; j < added.length; j++) resolveWebPictures(added[j]);
      }
    }).observe(document.body, { childList: true, subtree: true });
    // A reply that finished: the links left while it was being written.
    if (typeof ChatStreamStore !== 'undefined' && ChatStreamStore.subscribeAll) {
      ChatStreamStore.subscribeAll(function (chatId) {
        if (!waiting || isBeingWritten(chatId)) return;
        waiting = false;
        setTimeout(function () { resolveWebPictures(document.getElementById('messages')); }, 0);
      });
    }
  }

  if (typeof MutationObserver === 'undefined') return;
  // After every page script has run: ChatStreamStore loads later than this file.
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
