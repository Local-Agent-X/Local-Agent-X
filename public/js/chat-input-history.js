/**
 * Up/Down in the chat box recalls the messages you sent in this chat, like a
 * terminal's history.
 *
 * - Up in an EMPTY box fills it with the last message you sent; Up again goes
 *   further back, Down comes forward, and Down past the newest empties it.
 * - A draft is never replaced: Up does nothing once you've typed something or
 *   attached a file.
 * - A recalled message brings back its attached files that the server still
 *   has (an uploaded file's `/uploads/<f>` url, or a desktop file's path), so
 *   sending it again sends them too.
 * - Inside a recalled multi-line message, Up only steps back from the first
 *   line and Down only steps forward from the last, so the arrows still move
 *   the cursor between its lines.
 * - The history is this chat's own sent messages (activeChat.messages), so it
 *   is per chat and survives a reload with no store of its own.
 *
 * Wiring: one capture-phase keydown listener on #msg-input. This file loads
 * after chat-slash-popup.js, whose capture listener is added first and stops
 * the event while its popup is open, so the arrows keep driving the popup.
 */

(function () {
  "use strict";

  let input = null;
  let index = -1;      // -1: not browsing; 0: newest sent message; 1: the one before...
  let shown = null;    // the text we put in the box, to notice edits
  let shownFiles = null; // the attachment list we put in the box, and its length
  let shownCount = 0;
  let chatId = null;   // the chat the browsing started in

  // The open chat. `activeChat` (app-state.js) is the one the app sends into;
  // window.activeChat is only a copy of it, which the background session sync
  // does not refresh when it swaps the open chat for a new object.
  function currentChat() {
    // eslint-disable-next-line no-undef
    return typeof activeChat !== "undefined" ? activeChat : window.activeChat;
  }

  // The files waiting to go with the next message (chat-uploads.js, chat.js).
  const uploads = () => (window.__uploadContexts && window.__uploadContexts.main) || null;
  function pendingFiles() { const u = uploads(); return (u && u.getState()) || []; }
  function setPendingFiles(files) {
    const u = uploads();
    if (!u) return;
    u.setState(files);
    if (typeof renderUploadPreviews === "function") renderUploadPreviews();
  }

  // What the user typed, without the "Attached files:" preamble the send adds
  // (chat-message-echo.js).
  const typed = (content) => (typeof _echoComparable === "function" ? _echoComparable(content) : String(content).trim());

  // A sent file the server can still read: uploaded (`url`) or on this
  // computer (`localPath`). One whose upload failed has neither and is left out.
  function resendable(attachments) {
    if (!Array.isArray(attachments)) return [];
    return attachments
      .filter((a) => a && (a.url || a.localPath))
      .map((a) => ({ name: a.name, size: a.size, type: a.type, isImage: !!a.isImage, url: a.url || null, dataUrl: null, localPath: a.localPath || null, _uploadPromise: null }));
  }

  function sentMessages() {
    const chat = currentChat();
    const messages = (chat && Array.isArray(chat.messages)) ? chat.messages : [];
    const out = [];
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (!m || m.role !== "user" || typeof m.content !== "string") continue;
      const text = typed(m.content);
      const files = resendable(m.attachments);
      const prev = out[out.length - 1];
      if (!text && !files.length) continue;
      if (prev && prev.text === text && !files.length && !prev.files.length) continue;
      out.push({ text, files });
    }
    return out;
  }

  function stopBrowsing() { index = -1; shown = null; shownFiles = null; shownCount = 0; chatId = null; }

  function browsing() {
    if (index < 0) return false;
    const chat = currentChat();
    const files = pendingFiles();
    // Typing, attaching or removing a file, sending, or switching chats ends it.
    const edited = input.value !== shown || files !== shownFiles || files.length !== shownCount;
    if (edited || (chat ? chat.id : null) !== chatId) { stopBrowsing(); return false; }
    return true;
  }

  function show(entry) {
    const text = entry ? entry.text : "";
    input.value = text;
    shown = text;
    input.setSelectionRange(text.length, text.length);
    // Same sizing the box's own input listener applies (chat-uploads.js).
    input.style.height = "auto";
    if (text) input.style.height = Math.min(input.scrollHeight, 216) + "px";
    shownFiles = entry ? entry.files.slice() : [];
    shownCount = shownFiles.length;
    setPendingFiles(shownFiles);
  }

  const onFirstLine = () => input.value.lastIndexOf("\n", input.selectionStart - 1) === -1;
  const onLastLine = () => input.value.indexOf("\n", input.selectionEnd) === -1;

  function onKeydown(e) {
    if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
    if (e.isComposing || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const active = browsing();

    if (e.key === "ArrowUp") {
      if (!active && (input.value !== "" || pendingFiles().length)) return;
      if (!onFirstLine()) return;
      const history = sentMessages();
      if (index + 1 >= history.length) return;
      e.preventDefault();
      if (!active) { const chat = currentChat(); chatId = chat ? chat.id : null; }
      index += 1;
      show(history[index]);
      return;
    }

    if (!active || !onLastLine()) return;
    e.preventDefault();
    index -= 1;
    if (index < 0) { show(null); stopBrowsing(); return; }
    show(sentMessages()[index] || null);
  }

  function init() {
    input = document.getElementById("msg-input");
    if (!input) return;
    input.addEventListener("keydown", onKeydown, true);
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
