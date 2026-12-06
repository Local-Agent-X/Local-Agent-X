/**
 * Up/Down in the chat box recalls the messages you sent in this chat, like a
 * terminal's history.
 *
 * - Up in an EMPTY box fills it with the last message you sent; Up again goes
 *   further back, Down comes forward, and Down past the newest empties it.
 * - A draft is never replaced: Up does nothing once you've typed something.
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

  const UPLOAD_PREFIX = /^Attached files:\n(?:- .*\n)*\n/;

  let input = null;
  let index = -1;      // -1: not browsing; 0: newest sent message; 1: the one before...
  let shown = null;    // the text we put in the box, to notice edits
  let chatId = null;   // the chat the browsing started in

  function sentMessages() {
    const chat = window.activeChat;
    const messages = (chat && Array.isArray(chat.messages)) ? chat.messages : [];
    const out = [];
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (!m || m.role !== "user" || typeof m.content !== "string") continue;
      const text = m.content.replace(UPLOAD_PREFIX, "").trim();
      if (text && text !== out[out.length - 1]) out.push(text);
    }
    return out;
  }

  function stopBrowsing() { index = -1; shown = null; chatId = null; }

  function browsing() {
    if (index < 0) return false;
    const current = window.activeChat ? window.activeChat.id : null;
    // Typing, sending or switching chats ends it.
    if (input.value !== shown || current !== chatId) { stopBrowsing(); return false; }
    return true;
  }

  function show(text) {
    input.value = text;
    shown = text;
    input.setSelectionRange(text.length, text.length);
    // Same sizing the box's own input listener applies (chat-uploads.js).
    input.style.height = "auto";
    if (text) input.style.height = Math.min(input.scrollHeight, 216) + "px";
  }

  const onFirstLine = () => input.value.lastIndexOf("\n", input.selectionStart - 1) === -1;
  const onLastLine = () => input.value.indexOf("\n", input.selectionEnd) === -1;

  function onKeydown(e) {
    if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
    if (e.isComposing || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const active = browsing();

    if (e.key === "ArrowUp") {
      if (!active && input.value !== "") return;
      if (!onFirstLine()) return;
      const history = sentMessages();
      if (index + 1 >= history.length) return;
      e.preventDefault();
      if (!active) chatId = window.activeChat ? window.activeChat.id : null;
      index += 1;
      show(history[index]);
      return;
    }

    if (!active || !onLastLine()) return;
    e.preventDefault();
    index -= 1;
    if (index < 0) { show(""); stopBrowsing(); return; }
    show(sentMessages()[index] || "");
  }

  function init() {
    input = document.getElementById("msg-input");
    if (!input) return;
    input.addEventListener("keydown", onKeydown, true);
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
