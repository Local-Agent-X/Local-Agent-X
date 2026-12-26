// ── Open file location ──
//
// Shows a file in its folder (Explorer / Finder / the file manager), selected:
// a picture in the chat (chat-image-menu.js), a row of the Artifacts panel
// (chat-artifacts.js). The page names the file by the address it was served
// from or by its artifact row; the server finds it on disk and has the desktop
// app show it (src/routes/artifact-location.ts). No path leaves this page.
//
// Only the desktop app can do it, on the machine that holds the file. A browser
// tab or a phone is never offered it: canOpenFileLocation() is false there, and
// until the server has said its desktop app is listening.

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

// Pure: the address this app serves a picture or file from (/images, /videos,
// /uploads, /files), which is how the server is told which file. Null for
// anything else: another site's picture, one not sent yet (a data: URL).
function servedFileRef(src, origin) {
  var url;
  try { url = new URL(src, origin); } catch (e) { return null; }
  if (url.origin !== new URL(origin).origin) return null;
  return /^\/(?:images|videos|uploads|files)\/./.test(url.pathname) ? url.pathname : null;
}

// `ref` is a served address or an artifact row's ref; `sessionId` is the chat
// whose artifact list holds the row (not needed for a served address). A
// refusal is shown with the server's reason, never swallowed.
function openFileLocation(ref, sessionId, name) {
  var tell = function (reason) {
    if (typeof showControlErrorToast === 'function') showControlErrorToast("Couldn't open the location of " + name + ': ' + reason);
  };
  return apiPost('/api/artifacts/reveal', { ref: ref, session: sessionId || '' }).then(
    function (d) { if (!d || !d.ok) tell((d && d.error) || 'the server did not say why'); },
    function (err) { tell(err && err.message ? err.message : String(err)); }
  );
}
