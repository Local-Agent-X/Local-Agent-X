/**
 * laxAskText(message, defaultValue): ask for one line of text in an in-page
 * dialog. Use it instead of window.prompt(): the desktop app (Electron 20+)
 * turns prompt() off, so it returns null at once and any button that relied
 * on it silently did nothing.
 *
 * Same contract as prompt(), but async: resolves with the text as typed (not
 * trimmed) on OK or Enter, and with null on Cancel, Escape or a click outside.
 */
(function () {
  "use strict";

  function laxAskText(message, defaultValue) {
    return new Promise((resolve) => {
      const overlay = document.createElement("div");
      overlay.className = "lax-ask-overlay";
      overlay.setAttribute("role", "dialog");
      overlay.setAttribute("aria-modal", "true");
      overlay.style.cssText = "position:fixed;inset:0;background:rgba(0,0,0,.5);z-index:10000;display:flex;align-items:center;justify-content:center";

      const box = document.createElement("div");
      box.style.cssText = "background:var(--bg);border:1px solid var(--border);border-radius:12px;padding:20px;max-width:480px;width:90%;box-shadow:0 20px 60px rgba(0,0,0,.4)";

      const label = document.createElement("div");
      label.style.cssText = "font-size:.85rem;color:var(--text);line-height:1.5;margin-bottom:10px";
      label.textContent = String(message == null ? "" : message);

      const input = document.createElement("input");
      input.type = "text";
      input.className = "field-input lax-ask-input";
      input.autocomplete = "off";
      input.style.cssText = "width:100%";
      input.setAttribute("aria-label", label.textContent);
      input.value = defaultValue == null ? "" : String(defaultValue);

      const row = document.createElement("div");
      row.style.cssText = "display:flex;gap:8px;justify-content:flex-end;margin-top:14px";
      const cancel = document.createElement("button");
      cancel.type = "button";
      cancel.className = "action-btn lax-ask-cancel";
      cancel.textContent = "Cancel";
      const ok = document.createElement("button");
      ok.type = "button";
      ok.className = "action-btn primary lax-ask-ok";
      ok.textContent = "OK";
      row.append(cancel, ok);

      box.append(label, input, row);
      overlay.append(box);

      let settled = false;
      function finish(value) {
        if (settled) return;
        settled = true;
        overlay.remove();
        resolve(value);
      }

      ok.addEventListener("click", () => finish(input.value));
      cancel.addEventListener("click", () => finish(null));
      overlay.addEventListener("click", (e) => { if (e.target === overlay) finish(null); });
      overlay.addEventListener("keydown", (e) => {
        if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); finish(null); }
        else if (e.key === "Enter" && e.target === input) { e.preventDefault(); finish(input.value); }
      });

      document.body.append(overlay);
      input.focus();
      input.select();
    });
  }

  window.laxAskText = laxAskText;
})();
