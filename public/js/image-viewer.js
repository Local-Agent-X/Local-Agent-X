// ── The picture viewer ──
//
// A picture in the chat opens here, inside the app's own window and as large
// as the window allows, instead of in a small window of its own (a generated
// picture's preview was a link that opened one, 2026-12-25). It closes on
// Escape (shortcuts.js), on its close button, and on a click anywhere outside
// the picture.
//
// Every picture a message shows opens from the one listener at the bottom: a
// photo the user sent, a picture in a reply, a picture a tool made. The markup
// carries no click handler of its own (sanitizeHtml strips them from a reply).

// A small picture is enlarged to fill the window, but no further than this:
// past it a thumbnail is only blur.
var IMAGE_VIEWER_MAX_ENLARGE = 2;
// The room kept clear around the picture, in px each side (.image-viewer).
var IMAGE_VIEWER_MARGIN = 24;

// Pure: the size a picture is shown at so it fills the room it is given,
// keeping its shape. Null while either is unknown (not loaded, not laid out).
function fitImageSize(naturalW, naturalH, roomW, roomH) {
  if (!(naturalW > 0 && naturalH > 0 && roomW > 0 && roomH > 0)) return null;
  var scale = Math.min(roomW / naturalW, roomH / naturalH, IMAGE_VIEWER_MAX_ENLARGE);
  return { width: Math.round(naturalW * scale), height: Math.round(naturalH * scale) };
}

function _sizeViewerImage() {
  var lb = document.getElementById('img-preview-overlay');
  var img = lb && lb.querySelector('.image-viewer-img');
  if (!img || lb.style.display === 'none') return;
  var size = fitImageSize(img.naturalWidth, img.naturalHeight,
    lb.clientWidth - 2 * IMAGE_VIEWER_MARGIN, lb.clientHeight - 2 * IMAGE_VIEWER_MARGIN);
  if (!size) return;
  img.style.width = size.width + 'px';
  img.style.height = size.height + 'px';
}

function closeLightbox() {
  var lb = document.getElementById('img-preview-overlay');
  if (lb) lb.style.display = 'none';
}

function openLightbox(src) {
  var lb = document.getElementById('img-preview-overlay');
  if (!lb) {
    lb = document.createElement('div');
    lb.id = 'img-preview-overlay';
    lb.className = 'window-overlay image-viewer';
    lb.setAttribute('role', 'dialog');
    lb.setAttribute('aria-modal', 'true');
    lb.setAttribute('aria-label', 'Picture');
    // Outside the picture only: a click on it, or a right-click's menu, keeps it open.
    lb.addEventListener('click', function (e) { if (e.target === lb) closeLightbox(); });
    document.body.appendChild(lb);
  }
  lb.textContent = '';
  var close = document.createElement('button');
  close.type = 'button';
  close.className = 'image-viewer-close';
  close.setAttribute('aria-label', 'Close');
  close.title = 'Close (Esc)';
  close.textContent = '\u00d7';
  close.addEventListener('click', closeLightbox);
  var img = document.createElement('img');
  img.className = 'image-viewer-img';
  img.alt = '';
  img.addEventListener('load', _sizeViewerImage);
  img.src = src;
  lb.appendChild(img);
  lb.appendChild(close);
  lb.style.display = 'flex';
  _sizeViewerImage();
}

window.addEventListener('resize', _sizeViewerImage);

// The pictures a message shows: what the user sent, what a reply embeds, what a
// tool made, and the picture of a card (a product, a place; chat-cards.js). One
// inside a link keeps the link's own click.
var CHAT_PICTURE = '.msg-attachments img, .inline-chat-img, .tool-media-preview img, .chat-card-image img';
function chatPictureFrom(target) {
  var img = target && target.closest ? target.closest(CHAT_PICTURE) : null;
  return img && !img.closest('a') ? img : null;
}

document.addEventListener('click', function (e) {
  if (e.defaultPrevented || e.button) return;
  var img = chatPictureFrom(e.target);
  if (img) openLightbox(img.currentSrc || img.src);
});
