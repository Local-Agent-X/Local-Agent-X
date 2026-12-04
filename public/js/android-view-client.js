// Android device mirror — draws frames pushed from the desktop main process
// (desktop/src/android-view.ts) into a <canvas>. Frames are plain PNG bytes
// polled server-side via adb screencap (src/android/frame-stream.ts); there
// is no live view to attach here, just images to blit.
//
// The canvas is also the owner's hand on the device: a click taps, a drag
// swipes, the wheel scrolls and typing types. Each goes to `send(action, args)`
// as one of the agent's own `android` input actions (tap, swipe, type_text,
// key_event), in device pixels, which is what a screencap frame measures.

// How far a press may move and still be a tap, in device pixels.
var ANDROID_TAP_SLOP = 12;
// Typed characters wait this long for the next one, so a word is one call.
var ANDROID_TYPE_FLUSH_MS = 150;
// One wheel notch scrolls this share of the screen height.
var ANDROID_WHEEL_SHARE = 0.25;
// Keys that are a device key, not text.
var ANDROID_KEYS = { Enter: 'enter', Backspace: 'delete', Escape: 'back', Tab: 'tab' };

// viewId: the device serial to draw, or a function returning it (the tab's
// device can change while it is attached); frames of any other device are
// dropped, so two devices with a live feed never take turns on one canvas.
// send: optional; without it the canvas only shows.
function attachAndroidView(canvas, viewId, send) {
  if (!window.desktop || !window.desktop.android) return () => {};
  const ctx = canvas.getContext('2d');
  const img = new Image();
  img.onload = () => {
    if (canvas.width !== img.width) canvas.width = img.width;
    if (canvas.height !== img.height) canvas.height = img.height;
    ctx.drawImage(img, 0, 0);
  };
  window.desktop.android.onFrame((frame) => {
    const wanted = typeof viewId === 'function' ? viewId() : viewId;
    if (wanted && frame.viewId !== wanted) return;
    img.src = 'data:image/png;base64,' + frame.pngBase64;
  });
  const detachInput = typeof send === 'function' ? attachAndroidInput(canvas, send) : () => {};
  return () => { img.onload = null; detachInput(); };
}

// The canvas is drawn at the device's size and shown scaled to the pane: map
// a point on screen back to the device pixel under it. Null before the first
// frame (no size yet) or outside the picture.
function androidDevicePoint(canvas, clientX, clientY) {
  const rect = canvas.getBoundingClientRect();
  if (!canvas.width || !canvas.height || !rect.width || !rect.height) return null;
  const x = (clientX - rect.left) * canvas.width / rect.width;
  const y = (clientY - rect.top) * canvas.height / rect.height;
  if (x < 0 || y < 0 || x > canvas.width || y > canvas.height) return null;
  return { x: Math.round(x), y: Math.round(y) };
}

function attachAndroidInput(canvas, send) {
  let press = null;
  let typed = '';
  let typeTimer = null;
  if (canvas.tabIndex < 0) canvas.tabIndex = 0;
  if (canvas.style) canvas.style.cursor = 'pointer';

  const flushTyped = () => {
    if (typeTimer) { clearTimeout(typeTimer); typeTimer = null; }
    if (typed) { send('type_text', { text: typed }); typed = ''; }
  };
  const onDown = (e) => {
    const at = androidDevicePoint(canvas, e.clientX, e.clientY);
    if (!at) return;
    press = { at, t: Date.now() };
    if (canvas.focus) canvas.focus();
    if (canvas.setPointerCapture && e.pointerId !== undefined) canvas.setPointerCapture(e.pointerId);
    e.preventDefault();
  };
  const onUp = (e) => {
    if (!press) return;
    const from = press.at;
    const held = Date.now() - press.t;
    press = null;
    const to = androidDevicePoint(canvas, e.clientX, e.clientY) || from;
    flushTyped();
    if (Math.hypot(to.x - from.x, to.y - from.y) <= ANDROID_TAP_SLOP) send('tap', { x: from.x, y: from.y });
    else send('swipe', { x: from.x, y: from.y, x2: to.x, y2: to.y, duration_ms: Math.max(100, Math.min(held, 2000)) });
  };
  const onWheel = (e) => {
    const at = androidDevicePoint(canvas, e.clientX, e.clientY);
    if (!at || !e.deltaY) return;
    e.preventDefault();
    // Wheel down reads further down the page: the finger moves up.
    const dy = Math.round(canvas.height * ANDROID_WHEEL_SHARE) * (e.deltaY > 0 ? -1 : 1);
    const y2 = Math.max(0, Math.min(canvas.height, at.y + dy));
    send('swipe', { x: at.x, y: at.y, x2: at.x, y2, duration_ms: 200 });
  };
  const onKey = (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (ANDROID_KEYS[e.key]) {
      flushTyped();
      send('key_event', { key: ANDROID_KEYS[e.key] });
    } else if (e.key && e.key.length === 1) {
      typed += e.key;
      if (typeTimer) clearTimeout(typeTimer);
      typeTimer = setTimeout(flushTyped, ANDROID_TYPE_FLUSH_MS);
    } else {
      return;
    }
    e.preventDefault();
  };
  canvas.addEventListener('pointerdown', onDown);
  canvas.addEventListener('pointerup', onUp);
  canvas.addEventListener('wheel', onWheel, { passive: false });
  canvas.addEventListener('keydown', onKey);
  return () => {
    flushTyped();
    canvas.removeEventListener('pointerdown', onDown);
    canvas.removeEventListener('pointerup', onUp);
    canvas.removeEventListener('wheel', onWheel);
    canvas.removeEventListener('keydown', onKey);
  };
}
