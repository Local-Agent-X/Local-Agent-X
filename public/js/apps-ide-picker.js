// ── App IDE — click-to-edit element picker (the shell's half) ──
// Toggle a picker, click any element in the preview iframe, and a description
// of it gets dropped into the chat input so the user can describe what to
// change about it.
//
// The preview is an agent-built page on its app's own origin
// (src/server/agent-origin.ts), so the shell cannot reach into its document.
// The page runs the picker itself (apps-ide-frame-bridge.js, which the server
// injects); the shell turns it on and off by postMessage addressed to that
// origin, and takes picks only from a preview frame's own window at that
// origin. Nothing on disk is modified.
//
// Two surfaces show an app's preview and share this picker: the App IDE, and
// the right panel's Preview tab (preview-tab.js), whose picks go into the main
// chat's composer. Each names its frame, the input a pick fills and its button.
//
// The page is not trusted: a script in it can post a pick nobody clicked. So a
// pick counts only while the user has the picker on for that surface, its
// preview is on screen, and it still shows the app the picker was turned on
// for; it turns the picker off, and its words are flattened to one plain line.

const PICKER_SURFACES = {
  ide: { frame: 'ide-preview-frame', input: 'ide-chat-input', button: '.ide-topbar-btn[onclick*="ideTogglePicker"]' },
  preview: { frame: 'preview-tab-frame', input: 'msg-input', button: '#preview-picker-btn' },
};
const _pickerOn = { ide: false, preview: false };
// The app origin each picker was turned on for; '' while that app is still loading.
const _pickerOrigin = { ide: '', preview: '' };
const _pickerHideWatch = { ide: null, preview: null };

// The page (apps-ide-frame-bridge.js) sends up to three elements of three
// classes, uncut; bracket classes take honest ones past 400 characters. A cut
// selector names another element, so a longer one drops the whole pick.
const PICK_SELECTOR_MAX = 4000;
const PICK_TEXT_MAX = 60; // the page's own cut

function togglePicker(surface, on = !_pickerOn[surface]) {
  on = on && _previewVisible(surface);
  _pickerOn[surface] = on;
  _pickerOrigin[surface] = on ? _previewOriginOf(surface) : '';
  _watchPreviewHidden(surface, on);
  const btn = document.querySelector(PICKER_SURFACES[surface].button);
  if (btn) { btn.classList.toggle('active', on); btn.setAttribute('aria-pressed', String(on)); }
  _postPicker(surface, on);
}

function ideTogglePicker() { togglePicker('ide'); }

/** Turn a surface's picker off if it is on: its preview is being left or given another app. */
function pickerOff(surface) {
  if (_pickerOn[surface]) togglePicker(surface, false);
}

/** Whether a surface's preview is on screen: no part of the page around it is
 *  hidden, and the right panel (.collapsed when closed) is open. */
function _previewVisible(surface) {
  const frame = document.getElementById(PICKER_SURFACES[surface].frame);
  if (!frame || !frame.isConnected) return false;
  for (let el = frame; el; el = el.parentElement) {
    if (el.classList.contains('collapsed') || getComputedStyle(el).display === 'none') return false;
  }
  return true;
}

// Whatever hides the preview (leaving the IDE or its page, closing the right
// panel, switching its tab) does it by class or style on the frame or something
// around it, so the picker goes off with it, not back on when it is shown again.
function _watchPreviewHidden(surface, on) {
  if (_pickerHideWatch[surface]) _pickerHideWatch[surface].disconnect();
  _pickerHideWatch[surface] = null;
  if (!on) return;
  const watch = new MutationObserver(() => { if (!_previewVisible(surface)) pickerOff(surface); });
  for (let el = document.getElementById(PICKER_SURFACES[surface].frame); el; el = el.parentElement) {
    watch.observe(el, { attributes: true, attributeFilter: ['class', 'style'] });
  }
  _pickerHideWatch[surface] = watch;
}

function _previewWindowOf(surface) {
  const frame = document.getElementById(PICKER_SURFACES[surface].frame);
  return frame ? frame.contentWindow : null;
}

/** The origin a surface's preview frame was loaded from, when that is an app's
 *  own origin as the server named it (shared-md.js); '' otherwise. */
function _previewOriginOf(surface) {
  const frame = document.getElementById(PICKER_SURFACES[surface].frame);
  let origin = '';
  try { origin = frame && frame.src ? new URL(frame.src).origin : ''; } catch { /* not a URL: no origin */ }
  return origin && isLaxAppOrigin(origin) ? origin : '';
}

/** The surface whose preview frame sent `e`, from the origin of the app it shows; null for any other window. */
function _pickerSurfaceOf(e) {
  for (const surface of Object.keys(PICKER_SURFACES)) {
    const preview = _previewWindowOf(surface);
    const origin = _previewOriginOf(surface);
    if (preview && origin && e.source === preview && e.origin === origin) return surface;
  }
  return null;
}

// The test every message from the App IDE's preview passes: sent by that
// frame's own window, from the agent origin. A pinned app, a page nested inside
// the preview, or any other window is ignored. apps-ide-errors.js shares it.
function ideMessageFromPreview(e) {
  return _pickerSurfaceOf(e) === 'ide';
}

function _postPicker(surface, on) {
  const preview = _previewWindowOf(surface);
  const origin = _previewOriginOf(surface);
  if (preview && origin) preview.postMessage({ type: 'lax-ide-picker', on }, origin);
}

// Called after a preview iframe's load event: the new document starts with the
// picker off, so turn it back on if the user left it on (edits reload the
// preview). Turned on while the app was still loading, it is now on for that
// app; a frame that now shows another app turns it off.
function pickerOnPreviewLoad(surface) {
  if (!_pickerOn[surface]) return;
  const origin = _previewOriginOf(surface);
  if (!_pickerOrigin[surface]) _pickerOrigin[surface] = origin;
  if (_pickerOrigin[surface] === origin) _postPicker(surface, true);
  else pickerOff(surface);
}
function _ideOnPreviewLoad() { pickerOnPreviewLoad('ide'); }

/** A value from the page as one line that cannot close the backticks around it
 *  or reorder what is shown: invisible format characters (bidi overrides,
 *  zero-width) go; whitespace, control characters and backticks become a space. */
function _plainPickValue(value) {
  return value.replace(/\p{Cf}/gu, '').replace(/[\s\p{Cc}`]+/gu, ' ').trim();
}

/** What a pick puts ahead of the user's own words; '' for one that names no usable element. */
function _pickPrefix(d) {
  if (typeof d.selector !== 'string' || d.selector.length > PICK_SELECTOR_MAX) return '';
  const selector = _plainPickValue(d.selector);
  if (!selector) return '';
  const words = typeof d.text === 'string' ? _plainPickValue(d.text).replace(/"/g, "'").slice(0, PICK_TEXT_MAX) : '';
  const text = words ? ` ("${words}")` : '';
  const dims = typeof d.dims === 'string' && /^\d{1,6}x\d{1,6}px$/.test(d.dims) ? ` (${d.dims})` : '';
  return 'Edit this element on the page: `' + selector + '`' + text + dims + '. ';
}

window.addEventListener('message', (e) => {
  const surface = _pickerSurfaceOf(e);
  if (!surface) return;
  const d = e.data;
  if (!d) return;
  // Escape in the preview stopped its picker; turn the button off to match.
  if (d.type === 'lax-ide-pick-cancel') {
    pickerOff(surface);
    return;
  }
  if (d.type !== 'lax-ide-pick' || !_pickerOn[surface]) return;
  const wanted = _pickerOrigin[surface] === e.origin && _previewVisible(surface);
  // The page's picker stops at its first click, so this one goes off with it,
  // whether or not the pick is taken.
  pickerOff(surface);
  const prefix = wanted ? _pickPrefix(d) : '';
  const input = document.getElementById(PICKER_SURFACES[surface].input);
  if (!prefix || !input) return;
  // Preserve anything the user already started typing
  const existing = input.value || '';
  input.value = prefix + existing;
  // The composer sizes itself on input events.
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.focus();
  try { input.setSelectionRange(input.value.length, input.value.length); } catch {}
});

window.togglePicker = togglePicker;
window.pickerOff = pickerOff;
window.pickerOnPreviewLoad = pickerOnPreviewLoad;
window.ideTogglePicker = ideTogglePicker;
window._ideOnPreviewLoad = _ideOnPreviewLoad;
