// ── A file's location: open it, copy it ──
//
// For a picture in the chat (chat-image-menu.js) and a row of the Artifacts
// panel (chat-artifacts.js). The page names the file by the address it was
// served from or by its artifact row; the server finds it on disk
// (src/routes/artifact-location.ts). The page never names a path.
//
// Open shows the file in its folder (Explorer / Finder / the file manager),
// selected. Only the desktop app can do it, on the machine that holds the file.
// A browser tab or a phone is never offered it: canOpenFileLocation() is false
// there, and until the server has said its desktop app is listening.
//
// Copy puts the file's full path on the clipboard, to paste into another
// program. The server answers the path and this page copies it, so it needs no
// desktop app: canCopyFileLocation() is false only where a page may not write
// to the clipboard (one served over plain http from another machine).

var _fileLocationAvailable = false;
// Settles once the server has answered; true when a location can be opened.
var fileLocationReady = (function () {
  if (!(window.desktop && window.desktop.isDesktop) || typeof apiJson !== 'function') return Promise.resolve(false);
  return apiJson('/api/artifacts/reveal').then(function (d) {
    _fileLocationAvailable = !!(d && d.available);
    return _fileLocationAvailable;
  }).catch(function () { return false; });
})();

function canOpenFileLocation() { return _fileLocationAvailable; }

function canCopyFileLocation() {
  return !!(navigator.clipboard && navigator.clipboard.writeText);
}

// Pure: the address this app serves a picture or file from (/images, /videos,
// /uploads, /files), which is how the server is told which file. Null for
// anything else: another site's picture, one not sent yet (a data: URL).
function servedFileRef(src, origin) {
  var url;
  try { url = new URL(src, origin); } catch (e) { return null; }
  if (url.origin !== new URL(origin).origin) return null;
  return /^\/(?:images|videos|uploads|files)\/./.test(url.pathname) ? url.pathname : null;
}

// A refusal is shown with its reason, never swallowed. `did` is what was asked
// for: "open" or "copy".
function _fileLocationRefused(did, name, reason) {
  if (typeof showControlErrorToast === 'function') showControlErrorToast("Couldn't " + did + ' the location of ' + name + ': ' + reason);
}

function _fileLocationReason(err) { return err && err.message ? err.message : String(err); }

// `ref` is a served address or an artifact row's ref; `sessionId` is the chat
// whose artifact list holds the row (not needed for a served address).
function openFileLocation(ref, sessionId, name) {
  return apiPost('/api/artifacts/reveal', { ref: ref, session: sessionId || '' }).then(
    function (d) { if (!d || !d.ok) _fileLocationRefused('open', name, (d && d.error) || 'the server did not say why'); },
    function (err) { _fileLocationRefused('open', name, _fileLocationReason(err)); }
  );
}

// Same naming as openFileLocation. Resolves true once the path is on the
// clipboard, false after saying why it is not.
function copyFileLocation(ref, sessionId, name) {
  var refused = function (reason) { _fileLocationRefused('copy', name, reason); return false; };
  return apiPost('/api/artifacts/path', { ref: ref, session: sessionId || '' }).then(function (d) {
    if (!d || !d.path) return refused((d && d.error) || 'the server did not say why');
    return navigator.clipboard.writeText(d.path).then(
      function () { return true; },
      function () { return refused('this window was not allowed to copy'); }
    );
  }, function (err) { return refused(_fileLocationReason(err)); });
}
