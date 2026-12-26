// ── Right-click on a picture in the chat (desktop app) ──
//
// Copy image, and Open file location, for a picture a message shows and for
// the one open in the viewer (image-viewer.js). The desktop app has no menu of
// its own for a picture; a browser does (copy, save, open), so in a browser tab
// this module stands down and that menu stays.
//
// Copy puts the picture itself on the clipboard, not its address: the desktop
// copies the image under the pointer (desktop/src/copy-image.ts), which works
// for a picture from any origin. Open file location is offered only for a
// picture that is a file this app serves, when the server can show it
// (file-location.js).
(function () {
	var desktop = window.desktop;
	if (!desktop || !desktop.isDesktop) return;

	function pictureFrom(target) {
		var viewed = target && target.closest ? target.closest('.image-viewer-img') : null;
		return viewed || chatPictureFrom(target);
	}

	document.addEventListener('contextmenu', function (e) {
		var img = pictureFrom(e.target);
		if (!img) return;
		var x = e.clientX, y = e.clientY;
		var items = [];
		if (desktop.copyImageAt) {
			items.push(contextMenuItem('Copy image', function () { desktop.copyImageAt(x, y); }));
		}
		var ref = servedFileRef(img.currentSrc || img.src, location.origin);
		if (ref && canOpenFileLocation()) {
			var name = ref.split('/').pop();
			try { name = decodeURIComponent(name); } catch (err) { /* shown as written */ }
			items.push(contextMenuItem('Open file location', function () { openFileLocation(ref, '', name); }));
		}
		if (items.length) showContextMenu(e, 'Picture actions', items);
	});
})();
