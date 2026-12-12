// askText: the app's own one-line text prompt, in place of window.prompt().
//
// Electron turned window.prompt() off: it returns null at once, without showing
// anything, so every button built on it (Rename chat, New project, renaming a
// voice or a mailbox, forking a protocol, naming an agent's role) did nothing.
//
// askText(message, defaultValue) resolves with the trimmed text on OK or Enter
// ('' when left empty), and with null on Cancel, Escape or a click outside.
(function () {
  function askText(message, defaultValue) {
    return new Promise((resolve) => {
      const overlay = document.createElement('div');
      overlay.className = 'app-modal-overlay visible';
      overlay.innerHTML =
        '<div class="app-modal" role="dialog" aria-modal="true" style="max-width:420px">' +
        '<p class="text-prompt-message" style="margin:0 0 12px;white-space:pre-wrap"></p>' +
        '<input class="field-input text-prompt-input" style="width:100%" autocomplete="off"/>' +
        '<div class="btn-row" style="margin-top:16px;justify-content:flex-end">' +
        '<button type="button" class="action-btn text-prompt-cancel">Cancel</button>' +
        '<button type="button" class="action-btn primary text-prompt-ok">OK</button>' +
        '</div></div>';
      overlay.querySelector('.text-prompt-message').textContent = message || '';
      const input = overlay.querySelector('.text-prompt-input');
      input.value = defaultValue == null ? '' : String(defaultValue);

      let done = false;
      const finish = (value) => {
        if (done) return;
        done = true;
        overlay.remove();
        resolve(value == null ? null : value.trim());
      };
      overlay.querySelector('.text-prompt-ok').addEventListener('click', () => finish(input.value));
      overlay.querySelector('.text-prompt-cancel').addEventListener('click', () => finish(null));
      overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) finish(null); });
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); finish(input.value); }
        else if (e.key === 'Escape') { e.preventDefault(); finish(null); }
      });

      document.body.appendChild(overlay);
      setTimeout(() => { input.focus(); input.select(); }, 0);
    });
  }
  window.askText = askText;
})();
