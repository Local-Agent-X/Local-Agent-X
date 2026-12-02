// ── Chat: a message another Agent X or an approved app sent ──
//
// A peer's `ask` (src/mcp-serve/peer-turn.ts) starts a turn in a `peer-`
// thread with the peer's words as the chat's "user" row, wrapped as outside
// content under the name the owner confirmed (`peerMessage`: source
// `peer:<name>`). Drawn as the owner's bubble, it read as if the owner had
// typed another machine's request. A row in a peer thread whose content is
// that wrap is drawn as from the peer instead: its name as the label, its
// words alone as the body, set as text, never as markup. The owner's own
// messages in the thread are plain and stay theirs.
//
// The wrap's boundaries carry an id the peer cannot know, and the wrap strips
// boundary markers from what it holds, so only the app's own wrap is read.

var laxPeerMessage = (function () {
  var WRAP = /^<<<EXTERNAL_UNTRUSTED_CONTENT id="([^"]+)">>>\n<metadata>\nsource: peer:([^\n]+)\n[\s\S]*?<\/metadata>[\s\S]*?\n<content>\n([\s\S]*)\n<\/content>\n<<<END_EXTERNAL_UNTRUSTED_CONTENT id="([^"]+)">>>/;

  /** The peer's name and words, for a row of a peer thread the app wrapped; null for anything else. */
  function of(sessionId, text) {
    if (typeof sessionId !== 'string' || sessionId.indexOf('peer-') !== 0 || typeof text !== 'string') return null;
    var m = WRAP.exec(text);
    if (!m || m[1] !== m[4]) return null;
    return { name: m[2], text: m[3] };
  }

  /** Turn the user row `node` (from addMessageEl) into the peer's row. */
  function apply(node, peer) {
    var body = node && node.querySelector ? node.querySelector('.msg-body') : null;
    if (!body) return node;
    node.classList.remove('user');
    node.classList.add('peer-message');
    node.setAttribute('aria-label', 'Message from ' + peer.name);
    var label = node.querySelector('.msg-label');
    if (label) label.textContent = peer.name;
    node.title = 'Sent by ' + peer.name + ', not by you';
    body.textContent = peer.text;
    return node;
  }

  return { of: of, apply: apply };
})();
