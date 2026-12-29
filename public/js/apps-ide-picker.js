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
// preview is on screen with nothing drawn over it, and it still shows the app
// the picker was turned on for; it turns the picker off, and its words are
// flattened to one plain line.

const PICKER_SURFACES = {
  ide: { frame: 'ide-preview-frame', input: 'ide-chat-input', button: '.ide-topbar-btn[onclick*="ideTogglePicker"]' },
  preview: { frame: 'preview-tab-frame', input: 'msg-input', button: '#preview-picker-btn' },
};
const _pickerOn = { ide: false, preview: false };
// The app origin each picker was turned on for; '' while that app is still loading.
const _pickerOrigin = { ide: '', preview: '' };
// What turns each picker off when its preview is hidden or covered: { observer, timer }.
const _pickerHideWatch = { ide: null, preview: null };
const PICKER_COVER_CHECK_MS = 250;

// Shown on the Select button when it cannot turn on: the title until it does,
// the label for a moment. Holds the button's own words meanwhile.
const PICKER_COVERED_TITLE = 'Close what is covering the preview, or give it more room, then try again';
const PICKER_COVERED_LABEL = 'Preview covered';
const PICKER_COVERED_LABEL_MS = 2500;
const _pickerHint = { ide: null, preview: null };

// The page (apps-ide-frame-bridge.js) sends up to three elements of three
// classes, uncut; bracket classes take honest ones past 400 characters. A cut
// selector names another element, so a longer one drops the whole pick.
const PICK_SELECTOR_MAX = 4000;
const PICK_TEXT_MAX = 60; // the page's own cut

function togglePicker(surface, on = !_pickerOn[surface]) {
  const wanted = on && _previewVisible(surface);
  on = wanted && _previewUncovered(surface);
  _pickerOn[surface] = on;
  _pickerOrigin[surface] = on ? _previewOriginOf(surface) : '';
  _watchPreviewHidden(surface, on);
  const btn = document.querySelector(PICKER_SURFACES[surface].button);
  if (btn) { btn.classList.toggle('active', on); btn.setAttribute('aria-pressed', String(on)); }
  _setPickerHint(surface, btn, wanted && !on);
  _postPicker(surface, on);
}

function _setPickerHint(surface, btn, covered) {
  const shown = _pickerHint[surface];
  if (shown) {
    clearTimeout(shown.timer);
    shown.btn.title = shown.title;
    shown.btn.textContent = shown.label;
    _pickerHint[surface] = null;
  }
  if (!covered || !btn) return;
  const { title, textContent: label } = btn;
  btn.title = PICKER_COVERED_TITLE;
  btn.textContent = PICKER_COVERED_LABEL;
  const timer = setTimeout(() => { btn.textContent = label; }, PICKER_COVERED_LABEL_MS);
  _pickerHint[surface] = { btn, title, label, timer };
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

/** Whether `el` draws anything: an opacity of 0 hides all inside it, while a
 *  child can be visible inside a hidden parent, so only its own visibility counts. */
function _isDrawn(el) {
  if (getComputedStyle(el).visibility === 'hidden') return false;
  for (let at = el; at; at = at.parentElement) {
    if (getComputedStyle(at).opacity === '0') return false;
  }
  return true;
}

/** Whether the user can see a surface's preview: the topmost thing drawn is the
 *  frame at the centre of its part on screen and at three of that part's corners
 *  (one may sit under a badge or a menu). An overlay (Settings, search, a dialog)
 *  is no ancestor of the frame, so only a hit test finds it, and the hit test also
 *  returns layers that take clicks but draw nothing: those are looked through.
 *  Under 40px either way, or with no layout, counts as covered. */
function _previewUncovered(surface) {
  const frame = document.getElementById(PICKER_SURFACES[surface].frame);
  let { left, top, right, bottom } = frame.getBoundingClientRect();
  const clipTo = (box) => {
    left = Math.max(left, box.left); top = Math.max(top, box.top);
    right = Math.min(right, box.right); bottom = Math.min(bottom, box.bottom);
  };
  clipTo({ left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight });
  for (let el = frame.parentElement; el && el !== document.body; el = el.parentElement) {
    if (getComputedStyle(el).overflow !== 'visible') clipTo(el.getBoundingClientRect());
  }
  if (right - left < 40 || bottom - top < 40) return false;
  const seenAt = (x, y) => document.elementsFromPoint(x, y).find(_isDrawn) === frame;
  const inset = 12; // clear of the resize handles along a panel's edge
  const corners = [
    [left + inset, top + inset], [right - inset, top + inset],
    [left + inset, bottom - inset], [right - inset, bottom - inset],
  ];
  return seenAt((left + right) / 2, (top + bottom) / 2) && corners.filter(([x, y]) => seenAt(x, y)).length >= 3;
}

// Whatever hides the preview (leaving the IDE or its page, closing the right
// panel, switching its tab) does it by class or style on the frame or something
// around it, so the picker goes off with it, not back on when it is shown again.
// An overlay changes nothing around the frame, so that is looked for on a timer.
function _watchPreviewHidden(surface, on) {
  const running = _pickerHideWatch[surface];
  if (running) { running.observer.disconnect(); clearInterval(running.timer); }
  _pickerHideWatch[surface] = null;
  if (!on) return;
  const observer = new MutationObserver(() => { if (!_previewVisible(surface)) pickerOff(surface); });
  for (let el = document.getElementById(PICKER_SURFACES[surface].frame); el; el = el.parentElement) {
    observer.observe(el, { attributes: true, attributeFilter: ['class', 'style'] });
  }
  const timer = setInterval(() => {
    // Dragging a divider lets every hit through the frames (app.css): nothing can be told.
    if (document.body.classList.contains('ide-resizing')) return;
    if (!_previewUncovered(surface)) pickerOff(surface);
  }, PICKER_COVER_CHECK_MS);
  _pickerHideWatch[surface] = { observer, timer };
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

// The invisible characters a pick's words lose. A selector must name the element
// exactly, so it keeps a zero-width joiner or non-joiner (emoji and Persian class
// names have them) directly between two characters that stay: alone there, it
// neither hides nor reorders anything. The quoted text is only a hint: it loses all.
const PICK_TEXT_INVISIBLE = /\p{Cf}/gu;
const PICK_SELECTOR_INVISIBLE = /(?!(?<=[^\s\p{Cc}\p{Cf}`])[\u200C\u200D][^\s\p{Cc}\p{Cf}`])\p{Cf}/gu;

// Half of a surrogate pair without its other half (`u` reads a whole pair as one
// character, which this does not match).
const PICK_UNPAIRED_SURROGATE = /\p{Cs}/gu;

/** A value from the page as one line that cannot close the backticks around it
 *  or reorder what is shown: `invisible` format characters (bidi overrides,
 *  zero-width) go; whitespace, control characters and backticks become a space.
 *  Unpaired surrogates go first: taking out what stands between two of them
 *  would join them into a character nothing here has looked at. */
function _plainPickValue(value, invisible) {
  return value.replace(PICK_UNPAIRED_SURROGATE, '').replace(invisible, '').replace(/[\s\p{Cc}`]+/gu, ' ').trim();
}

/** What a pick puts ahead of the user's own words; '' for one that names no usable element. */
function _pickPrefix(d) {
  if (typeof d.selector !== 'string' || d.selector.length > PICK_SELECTOR_MAX) return '';
  const selector = _plainPickValue(d.selector, PICK_SELECTOR_INVISIBLE);
  if (!selector) return '';
  // The cut can fall inside a pair, so the half it leaves goes too.
  const words = typeof d.text === 'string'
    ? _plainPickValue(d.text, PICK_TEXT_INVISIBLE).replace(/"/g, "'").slice(0, PICK_TEXT_MAX).replace(PICK_UNPAIRED_SURROGATE, '') : '';
  const text = words ? ` ("${words}")` : '';
  const dims = typeof d.dims === 'string' && /^\d{1,6}x\d{1,6}px$/.test(d.dims) ? ` (${d.dims})` : '';
  return pageWrittenText('Edit this element on the page: `' + selector + '`' + text + dims + '. ');
}

/** Whether a pick may move the focus to `input`: not out of a field the user is typing in elsewhere. */
function _pickMayTakeFocus(surface, input) {
  const { frame, button } = PICKER_SURFACES[surface];
  const at = document.activeElement;
  return !at || [document.body, input, document.getElementById(frame), document.querySelector(button)].includes(at);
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
  const wanted = _pickerOrigin[surface] === e.origin && _previewVisible(surface) && _previewUncovered(surface);
  // The page's picker stops at its first click, so this one goes off with it,
  // whether or not the pick is taken.
  pickerOff(surface);
  const prefix = wanted ? _pickPrefix(d) : '';
  const input = document.getElementById(PICKER_SURFACES[surface].input);
  if (!prefix || !input) return;
  // Before anything the user already started typing. The element's words are the
  // previewed page's, not the user's (chat-input-history/own-words.js).
  if (!window.laxOwnWords || !window.laxOwnWords.writePageText(input.id, prefix)) input.value = prefix + (input.value || '');
  // The composer sizes itself on input events.
  input.dispatchEvent(new Event('input', { bubbles: true }));
  if (!_pickMayTakeFocus(surface, input)) return;
  input.focus();
  try { input.setSelectionRange(input.value.length, input.value.length); } catch {}
});

window.togglePicker = togglePicker;
window.pickerOff = pickerOff;
window.pickerOnPreviewLoad = pickerOnPreviewLoad;
window.ideTogglePicker = ideTogglePicker;
window._ideOnPreviewLoad = _ideOnPreviewLoad;
