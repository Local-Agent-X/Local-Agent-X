/**
 * Slash-command autocomplete popup for the chat input, and in a room the
 * same popup for `@`: the agents to ask (rooms.js `mentionable`, the room's
 * members first, then the user's other agents, who join when mentioned).
 *
 * Behavior matches Claude Code's affordance: typing `/` at the start of
 * any word (first char, or after whitespace) opens a popup listing
 * available commands. Filters as the user types more characters after the
 * slash, and selecting replaces just that token. Arrow keys navigate;
 * Enter selects; Escape dismisses. Clicking an item also selects.
 *
 * Commands are fetched from `/api/protocols` on init (every protocol
 * the agent knows — typed packs + bundled SKILL.md + user-imported).
 * Falls back to a hardcoded list of the three bundled prompt-style
 * protocols if the fetch fails (e.g., user not authenticated yet).
 *
 * The popup is capped via CSS (max-height:280px; overflow-y:auto) so a
 * long list scrolls. Arrow navigation calls scrollIntoView so the
 * active row stays visible even when the list overflows.
 *
 * Wiring:
 *   - One input listener on #msg-input (textarea) — opens/updates/hides
 *   - One keydown listener (capture phase) on #msg-input — handles
 *     ArrowUp/Down/Enter/Escape when popup is open. Uses
 *     stopImmediatePropagation so the inline onkeydown="handleInputKeydown"
 *     in app.html doesn't also fire Enter as "send".
 *   - One click listener on the popup — selects on click.
 *
 * Single file, no DOM until the popup actually opens. Cheap.
 */

(function () {
  "use strict";

  // Fallback list if the /api/protocols fetch fails. Mirrors the three
  // prompt-style bundles in protocols/bundled/ so the popup still works
  // for an unauthenticated user or during a transient API outage.
  let COMMANDS = [
    { name: "app-build", description: "Plan a new app spec-first (drives the directed-build conversation)", category: "Developer" },
    { name: "senior-engineer", description: "Apply senior-engineer discipline (root cause, smallest correct change)", category: "Developer" },
    { name: "vibe-code", description: "Vibe-code a leaf feature responsibly (PM-for-the-model methodology)", category: "Developer" },
  ];

  // Category sort: pinned tier first, then alphabetical. "General" is a
  // catch-all so it sinks to the bottom.
  const CATEGORY_ORDER = ["Developer", "Social Media", "Communication", "Research", "Documents", "Smart Home"];
  function categoryRank(cat) {
    const i = CATEGORY_ORDER.indexOf(cat);
    if (i >= 0) return i;
    if (cat === "General") return 99;
    return 50; // unknown categories sit between pinned and "General"
  }

  let popupEl = null;
  let highlightedIdx = 0;
  let currentMatches = [];
  let textareaEl = null;
  // Index of the `/` (or `@`) being completed (start of a word at the cursor)
  // so selectCurrent replaces just that token, not the whole input.
  let slashStart = 0;
  // What is being completed: "/" a command, "@" an agent in a room.
  let trigger = "/";

  function init() {
    textareaEl = document.getElementById("msg-input");
    if (!textareaEl) return;

    // Populate from /api/protocols in the background. Same endpoint the
    // Protocols browser uses — one source for both UIs. Fetch is async so
    // the popup is usable immediately via the hardcoded fallback; the
    // first time a user types `/`, they'll see the full list if the
    // fetch landed.
    loadCommandsFromServer();

    textareaEl.addEventListener("input", onInput);
    textareaEl.addEventListener("keydown", onKeydown, true); // capture phase so we win over inline onkeydown
    textareaEl.addEventListener("blur", () => {
      // Delay so a click on the popup can register before we close.
      setTimeout(closePopup, 120);
    });
  }

  async function loadCommandsFromServer() {
    try {
      // /api/protocols is bearer-auth gated. Use the shared apiFetch
      // wrapper (defined in shared.js) when available — it injects the
      // Authorization header from window.AUTH_TOKEN. Plain fetch would
      // 401 and silently leave us with the hardcoded fallback.
      const doFetch = (typeof window.apiFetch === "function")
        ? () => window.apiFetch("/api/protocols")
        : () => fetch("/api/protocols", { credentials: "same-origin" });
      const resp = await doFetch();
      if (!resp.ok) return;
      const data = await resp.json();
      if (!data || !Array.isArray(data.protocols) || data.protocols.length === 0) return;
      COMMANDS = data.protocols.map((p) => ({
        name: String(p.name || ""),
        description: String(p.description || ""),
        category: String(p.category || "General"),
      })).filter((c) => c.name);
    } catch { /* keep fallback */ }
  }

  function onInput() {
    // Match a `/command` token at the START OF A WORD ending at the cursor —
    // i.e. `/` is either the first char or follows whitespace/newline. Only the
    // text before the cursor is considered so trailing words don't block it.
    // Underscore allowed for typed protocol names like `instagram_post`.
    const beforeCursor = textareaEl.value.slice(0, textareaEl.selectionStart);
    const match = beforeCursor.match(/(^|\s)\/([a-zA-Z0-9_-]*)$/) || beforeCursor.match(/(^|\s)@([^\s@]*)$/);
    if (!match) { closePopup(); return; }

    slashStart = match.index + match[1].length; // index of the `/` or `@` itself
    trigger = beforeCursor.charAt(slashStart);
    const prefix = match[2].toLowerCase();
    const choices = trigger === "@" ? mentionable() : COMMANDS;
    currentMatches = inDisplayOrder(choices.filter(c => c.name.toLowerCase().startsWith(prefix)));
    if (currentMatches.length === 0) { closePopup(); return; }

    highlightedIdx = 0;
    renderPopup();
  }

  function onKeydown(e) {
    // CRITICAL: must check the popup is actually VISIBLE, not just present in DOM.
    // popupEl persists in the DOM after first open (we just toggle display:none on
    // close). Without this check, every Enter press AFTER the popup was ever opened
    // gets intercepted, selectCurrent() fires with stale state, and the send never
    // happens. Live-failure pattern: user types real message, hits Enter, input
    // resets to "/app-build " and nothing sends.
    if (!popupEl || popupEl.style.display !== "block") return;

    if (e.key === "ArrowDown") {
      e.preventDefault();
      e.stopImmediatePropagation();
      highlightedIdx = (highlightedIdx + 1) % currentMatches.length;
      renderPopup();
      scrollActiveIntoView();
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      e.stopImmediatePropagation();
      highlightedIdx = (highlightedIdx - 1 + currentMatches.length) % currentMatches.length;
      renderPopup();
      scrollActiveIntoView();
      return;
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      e.stopImmediatePropagation();
      selectCurrent();
      return;
    }
    if (e.key === "Tab") {
      e.preventDefault();
      e.stopImmediatePropagation();
      selectCurrent();
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopImmediatePropagation();
      closePopup();
      return;
    }
  }

  /** In a room, the agents an `@` can ask; anywhere else, none (an @ is just text). */
  function mentionable() {
    const chat = window.activeChat;
    if (!chat || !window.laxRooms || !window.laxRooms.isRoomChat(chat.id)) return [];
    return window.laxRooms.mentionable(chat.id);
  }

  function selectCurrent() {
    const choice = currentMatches[highlightedIdx];
    if (!choice) return;
    // Replace just the `/<prefix>` token at the cursor with "/<name> " (trailing
    // space lets the user type the arg immediately), preserving any text before
    // the slash and after the cursor — so mid-sentence completions don't wipe input.
    const value = textareaEl.value;
    const before = value.slice(0, slashStart);
    const after = value.slice(textareaEl.selectionStart);
    const insert = `${trigger}${choice.name} `;
    textareaEl.value = before + insert + after;
    textareaEl.focus();
    const pos = before.length + insert.length;
    textareaEl.setSelectionRange(pos, pos);
    closePopup();
  }

  // The order rows are SHOWN in, which is also the order highlightedIdx
  // counts in. Matches are grouped by category (CATEGORY_ORDER first), keeping
  // the API's order inside a group. Grouping only at render time let the
  // highlighted row and the selected row differ: `/sen` showed
  // /senior-engineer (Developer) highlighted on top while Enter picked
  // currentMatches[0], /send_email, the API's first (2026-10-26).
  function inDisplayOrder(matches) {
    const groups = new Map();
    for (const cmd of matches) {
      const cat = cmd.category || "General";
      if (!groups.has(cat)) groups.set(cat, []);
      groups.get(cat).push(cmd);
    }
    const orderedCats = [...groups.keys()].sort((a, b) => {
      const r = categoryRank(a) - categoryRank(b);
      return r !== 0 ? r : a.localeCompare(b);
    });
    return orderedCats.flatMap((cat) => groups.get(cat));
  }

  function renderPopup() {
    if (!popupEl) {
      popupEl = document.createElement("div");
      popupEl.id = "slash-popup";
      popupEl.setAttribute("role", "listbox");
      document.body.appendChild(popupEl);
    }

    popupEl.setAttribute("aria-label", trigger === "@" ? "Agents to ask" : "Slash commands");
    popupEl.innerHTML = "";
    const header = document.createElement("div");
    header.className = "slash-popup-header";
    header.textContent = trigger === "@" ? "Ask an agent" : "Slash Commands";
    popupEl.appendChild(header);

    // currentMatches is already in display order (inDisplayOrder), so a row's
    // index here is its index for selection. A category header goes in front
    // of each run of one category; with a single category it would be empty
    // chrome, so it is skipped.
    const showCategoryHeaders = new Set(currentMatches.map((c) => c.category || "General")).size > 1;
    let lastCat = null;
    currentMatches.forEach((cmd, idx) => {
      const cat = cmd.category || "General";
      if (showCategoryHeaders && cat !== lastCat) {
        const catHeader = document.createElement("div");
        catHeader.className = "slash-popup-category";
        catHeader.textContent = cat;
        popupEl.appendChild(catHeader);
      }
      lastCat = cat;
      const item = document.createElement("div");
      item.className = "slash-popup-item" + (idx === highlightedIdx ? " active" : "");
      item.setAttribute("role", "option");
      item.setAttribute("aria-selected", idx === highlightedIdx ? "true" : "false");
      item.addEventListener("mousedown", (ev) => {
        // mousedown (not click) so we beat the textarea blur close.
        ev.preventDefault();
        highlightedIdx = idx;
        selectCurrent();
      });
      item.addEventListener("mouseenter", () => {
        highlightedIdx = idx;
        // refresh just the active class without rebuilding
        Array.from(popupEl.querySelectorAll(".slash-popup-item")).forEach((el, i) => {
          el.classList.toggle("active", i === highlightedIdx);
          el.setAttribute("aria-selected", i === highlightedIdx ? "true" : "false");
        });
      });

      const name = document.createElement("div");
      name.className = "slash-popup-name";
      name.textContent = `${trigger}${cmd.name}`;
      item.appendChild(name);

      const desc = document.createElement("div");
      desc.className = "slash-popup-desc";
      desc.textContent = cmd.description;
      item.appendChild(desc);

      popupEl.appendChild(item);
    });

    positionPopup();
    popupEl.style.display = "block";
  }

  function positionPopup() {
    if (!popupEl || !textareaEl) return;
    const rect = textareaEl.getBoundingClientRect();
    // Place ABOVE the textarea (popup grows upward, anchored at textarea top).
    // popup width = textarea width; max height capped via CSS so long lists scroll.
    popupEl.style.left = rect.left + "px";
    popupEl.style.width = rect.width + "px";
    // Use bottom anchor so popup sits ABOVE the input.
    popupEl.style.bottom = (window.innerHeight - rect.top + 6) + "px";
    popupEl.style.top = "auto";
  }

  function closePopup() {
    if (popupEl) {
      popupEl.style.display = "none";
    }
  }

  function scrollActiveIntoView() {
    if (!popupEl) return;
    const active = popupEl.querySelector(".slash-popup-item.active");
    if (active && typeof active.scrollIntoView === "function") {
      // "nearest" avoids jarring jumps when the active item is already
      // visible — only scrolls when it's out of view.
      active.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }

  // For the chat box's history (chat-input-history/boot.js): the arrows are the
  // popup's while it shows, and a chat switch closes it.
  window.laxSlashPopup = Object.freeze({
    isOpen: () => !!(popupEl && popupEl.style.display === "block"),
    close: closePopup,
  });

  // Reposition on window resize so popup tracks the textarea.
  window.addEventListener("resize", () => { if (popupEl && popupEl.style.display === "block") positionPopup(); });

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
