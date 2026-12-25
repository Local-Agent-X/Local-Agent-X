// ── Keyboard Shortcuts & Command Palette ──

// Command palette state
let commandPaletteOpen = false;

// All available commands
function getCommands() {
  const cmds = [
    { id: 'new-chat', label: 'New Chat', shortcut: '', action: () => newChat() },
    { id: 'settings', label: 'Open Settings', shortcut: '', action: () => openSettings() },
    { id: 'secrets', label: 'Open Secrets Vault', shortcut: '', action: () => openSettings('secrets') },
    { id: 'protocols', label: 'Open Protocols', shortcut: '', action: () => openSettings('protocols') },
    { id: 'cron', label: 'Open Cron Jobs', shortcut: '', action: () => navigate('cron') },
    { id: 'chat', label: 'Go to Chat', shortcut: '', action: () => navigate('chat') },
    { id: 'theme-toggle', label: 'Toggle Theme', shortcut: '', action: () => toggleTheme() },
    { id: 'voice-toggle', label: 'Toggle Voice Mode', shortcut: '', action: () => toggleMic() },
    { id: 'tts-toggle', label: 'Toggle TTS', shortcut: '', action: () => toggleTTS() },
    { id: 'focus-input', label: 'Focus Message Input', shortcut: '/', action: () => focusMessageInput() },
    { id: 'search-chats', label: 'Search Chats', shortcut: '', action: () => openGlobalSearch() },
  ];
  // Add recent chats
  if (typeof chats !== 'undefined') {
    chats.slice(0, 10).forEach(c => {
      cmds.push({ id: 'chat-' + c.id, label: 'Open: ' + (c.title || 'Untitled'), shortcut: '', action: () => selectChat(c.id) });
    });
  }
  return cmds;
}

// What "/" and the palette's "Focus Message Input" both do. False, with nothing
// done, while the message box is not on screen (another page is open).
function focusMessageInput() {
  const input = document.getElementById('msg-input');
  if (!input || !input.checkVisibility()) return false;
  input.focus();
  return true;
}

function openCommandPalette() {
  if (commandPaletteOpen) return;
  commandPaletteOpen = true;
  let overlay = document.getElementById('cmd-palette-overlay');
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.id = 'cmd-palette-overlay';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-label', 'Command palette');
    overlay.innerHTML = `
      <div id="cmd-palette">
        <input id="cmd-search" type="text" placeholder="Type a command..." autocomplete="off" aria-label="Search commands" />
        <div id="cmd-results" role="listbox"></div>
      </div>
    `;
    overlay.addEventListener('click', (e) => { if (e.target === overlay) closeCommandPalette(); });
    document.body.appendChild(overlay);
  }
  overlay.classList.add('visible');
  // Spring entrance for the palette dialog
  const palette = document.getElementById('cmd-palette');
  if (palette && typeof Spring !== 'undefined') {
    Spring.fadeIn(palette, { preset: 'stiff', scale: true, scaleFrom: 0.92 });
  }
  const input = document.getElementById('cmd-search');
  input.value = '';
  input.focus();
  renderCommandResults('');

  input.oninput = () => renderCommandResults(input.value);
  input.onkeydown = (e) => {
    if (e.key === 'Escape') { closeCommandPalette(); return; }
    if (e.key === 'ArrowDown') { e.preventDefault(); moveCmdSelection(1); }
    if (e.key === 'ArrowUp') { e.preventDefault(); moveCmdSelection(-1); }
    if (e.key === 'Enter') { e.preventDefault(); executeCmdSelection(); }
  };
}

function closeCommandPalette() {
  commandPaletteOpen = false;
  const overlay = document.getElementById('cmd-palette-overlay');
  if (overlay) overlay.classList.remove('visible');
}

let cmdSelectedIdx = 0;
let cmdFilteredList = [];

function renderCommandResults(query) {
  const el = document.getElementById('cmd-results');
  if (!el) return;
  const q = query.toLowerCase().trim();
  cmdFilteredList = getCommands().filter(c => !q || c.label.toLowerCase().includes(q));
  cmdSelectedIdx = 0;
  el.innerHTML = cmdFilteredList.map((c, i) => `
    <div class="cmd-item${i === 0 ? ' selected' : ''}" data-idx="${i}" role="option"
         onmouseenter="highlightCmd(${i})" onclick="executeCmdAt(${i})">
      <span class="cmd-label">${esc(c.label)}</span>
      ${c.shortcut ? `<span class="cmd-shortcut">${esc(c.shortcut)}</span>` : ''}
    </div>
  `).join('') || '<div class="cmd-empty">No matching commands</div>';
}

function highlightCmd(idx) {
  cmdSelectedIdx = idx;
  document.querySelectorAll('.cmd-item').forEach((el, i) => el.classList.toggle('selected', i === idx));
}

function moveCmdSelection(dir) {
  if (cmdFilteredList.length === 0) return;
  cmdSelectedIdx = (cmdSelectedIdx + dir + cmdFilteredList.length) % cmdFilteredList.length;
  document.querySelectorAll('.cmd-item').forEach((el, i) => el.classList.toggle('selected', i === cmdSelectedIdx));
  const selected = document.querySelector('.cmd-item.selected');
  if (selected) selected.scrollIntoView({ block: 'nearest' });
}

function executeCmdSelection() {
  if (cmdFilteredList[cmdSelectedIdx]) {
    closeCommandPalette();
    cmdFilteredList[cmdSelectedIdx].action();
  }
}

function executeCmdAt(idx) {
  if (cmdFilteredList[idx]) {
    closeCommandPalette();
    cmdFilteredList[idx].action();
  }
}

// ── Global keyboard shortcuts ──
const TYPING_FIELDS = 'input,textarea,select,[contenteditable]:not([contenteditable="false"])';
const DIALOG_BACKDROPS = '.window-overlay,.settings-overlay,.app-modal-overlay,.collab-card,#onboarding-overlay,#cmd-palette-overlay,#global-search-overlay';

// A plain "/" that nothing else has a use for: not typed into a field, not taken
// by another handler, and no dialog covering the message box. Shift is allowed,
// since some keyboard layouts need it to type "/".
function isFreeSlash(e) {
  if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey) return false;
  if (e.isComposing || e.repeat || e.defaultPrevented) return false;
  if ([e.target, document.activeElement].some(el => el?.closest?.(TYPING_FIELDS))) return false;
  return ![...document.querySelectorAll(DIALOG_BACKDROPS)].some(el => el.checkVisibility({ visibilityProperty: true }));
}

document.addEventListener('keydown', (e) => {
  // Ctrl+K — Command palette
  if ((e.ctrlKey || e.metaKey) && e.key === 'k') {
    e.preventDefault();
    if (commandPaletteOpen) closeCommandPalette();
    else openCommandPalette();
    return;
  }

  // Ctrl+Enter — Send message
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
    const input = document.getElementById('msg-input');
    if (document.activeElement === input || document.activeElement?.closest('#input-area')) {
      e.preventDefault();
      if (typeof sendMessage === 'function') sendMessage();
    }
    return;
  }

  // Ctrl+N — New chat
  if ((e.ctrlKey || e.metaKey) && e.key === 'n') {
    e.preventDefault();
    if (typeof newChat === 'function') newChat();
    return;
  }

  // Ctrl+J — Navigate to agents
  if ((e.ctrlKey || e.metaKey) && e.key === 'j') {
    e.preventDefault();
    if (typeof navigate === 'function') navigate('agents');
    return;
  }

  // Ctrl+Shift+A — Toggle agents panel
  if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key === 'A') {
    e.preventDefault();
    if (typeof toggleAgentFeeds === 'function') toggleAgentFeeds();
    return;
  }

  // Ctrl+, — Settings
  if ((e.ctrlKey || e.metaKey) && e.key === ',') {
    e.preventDefault();
    if (typeof openSettings === 'function') openSettings();
    return;
  }

  // / — Focus the message box. The key only moves the focus; it is not typed.
  if (isFreeSlash(e)) {
    if (focusMessageInput()) e.preventDefault();
    return;
  }

  // ? — Show keyboard shortcuts (only when not typing in an input)
  if (e.key === '?' && !e.ctrlKey && !e.metaKey && !['INPUT','TEXTAREA','SELECT'].includes(document.activeElement?.tagName)) {
    e.preventDefault();
    const overlay = document.getElementById('shortcuts-overlay');
    if (overlay) {
      const showing = overlay.style.display !== 'flex';
      if (showing) {
        overlay.style.display = 'flex';
        const dialog = overlay.querySelector('div');
        if (dialog && typeof Spring !== 'undefined') Spring.fadeIn(dialog, { preset: 'stiff', scale: true, scaleFrom: 0.92 });
      } else {
        overlay.style.display = 'none';
      }
    }
    return;
  }

  // Escape — Close modals/overlays
  if (e.key === 'Escape') {
    const setOv = document.getElementById('settings-modal-overlay');
    if (setOv && setOv.classList.contains('visible')) { closeSettings(); return; }
    const so = document.getElementById('shortcuts-overlay');
    if (so && so.style.display === 'flex') { so.style.display = 'none'; return; }
    if (commandPaletteOpen) { closeCommandPalette(); return; }
    // Close lightbox
    const lb = document.getElementById('img-preview-overlay');
    if (lb && lb.style.display !== 'none') { lb.style.display = 'none'; return; }
    // Close secret modal
    const sm = document.getElementById('secret-modal-overlay');
    if (sm && sm.classList.contains('visible')) { cancelSecret(); return; }
    // Close install modal
    const im = document.getElementById('install-modal');
    if (im) { im.remove(); return; }
    // Close onboarding
    const ob = document.getElementById('onboarding-overlay');
    if (ob) { ob.remove(); return; }
    // Close mobile sidebar
    const sidebar = document.getElementById('sidebar');
    if (sidebar && sidebar.classList.contains('mobile-open')) {
      sidebar.classList.remove('mobile-open');
      const backdrop = document.getElementById('sidebar-backdrop');
      if (backdrop) backdrop.remove();
      return;
    }
  }
});

// ── Browser Notifications (feature 96) ──
let notificationsEnabled = false;
const LONG_TASK_THRESHOLD = 10000; // 10 seconds

function requestNotificationPermission() {
  if (!('Notification' in window)) return;
  if (Notification.permission === 'granted') { notificationsEnabled = true; return; }
  if (Notification.permission !== 'denied') {
    Notification.requestPermission().then(p => { notificationsEnabled = (p === 'granted'); });
  }
}

function notifyTaskComplete(title, chatId) {
  if (document.hasFocus()) return;
  // The stream store's start of this chat's turn, whoever sent it; it outlives
  // the turn's end, until the chat's next turn sets its own.
  const turn = ChatStreamStore.get(chatId);
  if (!turn || !turn.turnStartedMs || Date.now() - turn.turnStartedMs < LONG_TASK_THRESHOLD) return;
  // In the desktop app the toast is the app's own: a click on it restores and
  // raises the window. A web Notification's click can only call window.focus(),
  // which neither un-minimizes the window nor brings it in front of another app.
  if (window.desktop && typeof window.desktop.showNotification === 'function') {
    window.desktop.showNotification('Agent X — Task Complete', title || 'Your agent has finished responding.', chatId);
    return;
  }
  if (!notificationsEnabled) return;
  const n = new Notification('Agent X — Task Complete', {
    body: title || 'Your agent has finished responding.',
    icon: '/favicon.ico',
    tag: 'lax-complete'
  });
  n.onclick = () => {
    window.focus();
    n.close();
    if (chatId && typeof window.selectChat === 'function' && !(activeChat && activeChat.id === chatId)) window.selectChat(chatId);
  };
}

// Hook into streaming lifecycle
const _origSendMessage = typeof sendMessage === 'function' ? sendMessage : null;
document.addEventListener('DOMContentLoaded', () => {
  requestNotificationPermission();
});
// Called as a turn ends, by chat-send-ws.js and chat-send-http.js.
window.notifyTaskComplete = notifyTaskComplete;
window.taskStartTime = 0;
