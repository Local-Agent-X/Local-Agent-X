// ── The small menu a right-click opens ──
//
// One menu at a time, at the pointer, kept inside the window. A chat link, a
// file link (chat-link-open.js) and a picture (chat-image-menu.js) each open it
// with their own items. It closes on a click or right-click anywhere else, on
// Escape, and when the window loses focus.

var _contextMenuEl = null;

function dismissContextMenu() {
	if (_contextMenuEl) { _contextMenuEl.remove(); _contextMenuEl = null; }
}

// One row of the menu: its label, and what choosing it does.
function contextMenuItem(label, fn) {
	var d = document.createElement('div');
	d.className = 'link-menu-item';
	d.setAttribute('role', 'menuitem');
	d.textContent = label;
	d.addEventListener('click', function (e) { e.stopPropagation(); dismissContextMenu(); fn(); });
	return d;
}

// The menu at the right-click `e`, which it claims so no native menu opens.
function showContextMenu(e, label, items) {
	e.preventDefault();
	dismissContextMenu();
	var menu = _contextMenuEl = document.createElement('div');
	menu.className = 'composer-pop link-menu';
	menu.setAttribute('role', 'menu');
	menu.setAttribute('aria-label', label);
	items.forEach(function (el) { menu.appendChild(el); });
	document.body.appendChild(menu);
	// Clamp to the viewport so a menu near an edge stays fully visible.
	var x = Math.min(e.clientX, window.innerWidth - menu.offsetWidth - 8);
	var y = Math.min(e.clientY, window.innerHeight - menu.offsetHeight - 8);
	menu.style.left = Math.max(8, x) + 'px';
	menu.style.top = Math.max(8, y) + 'px';
}

document.addEventListener('click', dismissContextMenu);
document.addEventListener('contextmenu', function (e) {
	// A right-click anywhere else drops the open menu. The opening event itself
	// bubbles here too: it is the one showContextMenu already claimed
	// (preventDefault), so it must not dismiss its own menu.
	if (e.defaultPrevented) return;
	if (_contextMenuEl && !_contextMenuEl.contains(e.target)) dismissContextMenu();
});
// Escape closes the menu and nothing under it (a picture open in the viewer
// stays open): heard first, and kept from the page's other Escape handlers.
document.addEventListener('keydown', function (e) {
	if (e.key !== 'Escape' || !_contextMenuEl) return;
	e.stopPropagation();
	dismissContextMenu();
}, true);
window.addEventListener('blur', dismissContextMenu);
