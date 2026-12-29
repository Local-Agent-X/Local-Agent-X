// ── What asks, in the server's words ──
//
// Which actions ask, run or are refused under a setting is the server's to
// say: it works the words out from the rules themselves (GET
// /api/autonomy/texts, src/autonomy/asking-rules-text.ts). A settings script
// writes none of its own; it puts the server's into its page with this.
//
// put(node, pick) fills `node` once the texts are here; load() hands them over,
// or null when they can't be read, or have not come after WAIT_MS. Only turning
// a freedom ON may wait for them: turning one off never does.
//
// External deps: apiFetch (shared-api.js).
window.laxAskTexts = (function () {
  var UNREAD = 'Could not load what this does. Open the settings again.';
  var WAIT_MS = 10000;
  var loading = null;

  function load() {
    if (!loading) {
      var late = new Promise(function (resolve) { setTimeout(function () { resolve(null); }, WAIT_MS); });
      var read = apiFetch('/api/autonomy/texts')
        .then(function (res) { return res && res.ok ? res.json() : null; })
        .catch(function () { return null; });
      loading = Promise.race([read, late])
        .then(function (texts) { if (!texts) loading = null; return texts; });
    }
    return loading;
  }

  function put(node, pick) {
    node.textContent = '\u2026';
    load().then(function (texts) {
      var text = null;
      try { text = texts && pick(texts); } catch { /* a server without this one */ }
      node.textContent = text || UNREAD;
    });
    return node;
  }

  return { load: load, put: put };
})();
