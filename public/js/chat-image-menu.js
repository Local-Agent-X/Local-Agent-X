// ── Right-click on a picture in the chat (desktop app) ──
//
// Copy image, Open file location and Copy file location, for a picture a
// message shows and for the one open in the viewer (image-viewer.js). The desktop app has no menu of
// its own for a picture; a browser does (copy, save, open), so in a browser tab
// this module stands down and that menu stays.
//
// Copy puts the picture itself on the clipboard, not its address: the desktop
// copies the image under the pointer (desktop/src/copy-image.ts), which works
// for a picture from any origin. The two location items are offered only for
// a picture that is a file this app serves: opening it when the server can
// show it, copying its path when this window may copy (file-location.js).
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
		if (ref) {
			var name = ref.split('/').pop();
			try { name = decodeURIComponent(name); } catch (err) { /* shown as written */ }
			if (canOpenFileLocation()) items.push(contextMenuItem('Open file location', function () { openFileLocation(ref, '', name); }));
			if (canCopyFileLocation()) items.push(contextMenuItem('Copy file location', function () { copyFileLocation(ref, '', name); }));
		}
		if (items.length) showContextMenu(e, 'Picture actions', items);
	});
})();
