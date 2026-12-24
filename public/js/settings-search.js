// ── Settings: Settings Search ──
//
// In-page search across the settings tabs — filters .field elements by
// label/id substring match. Tiny, but here for completeness.

// ── Settings Search ──

// The search marks the cards it hides with an attribute of its own and never touches
// style.display, which other code uses to hide cards (an editor with nothing chosen, a
// desktop-only card). Both can apply at once, and clearing the search removes only its mark.
// !important so the mark also hides a card whose inline style sets a display.
const SETTINGS_SEARCH_MARK = 'data-settings-search-hidden';
const settingsSearchStyle = document.createElement('style');
settingsSearchStyle.textContent = `.section-card[${SETTINGS_SEARCH_MARK}]{display:none!important}`;
document.head.appendChild(settingsSearchStyle);

// While a query is active, a card other code shows, hides or redraws loses its mark at once,
// so Edit on another theme is seen even if the search had filtered the open editor out. The
// next keystroke filters it again. Redraws are watched as well as style because reopening an
// open editor sets display to the value it already has, which is no change to report. Only a
// card's own children count: a list or status refreshing deeper inside does not reveal it.
const settingsSearchObserver = new MutationObserver(changes => {
  changes.forEach(change => change.target.removeAttribute(SETTINGS_SEARCH_MARK));
});

function searchSettings(query) {
  const q = query.toLowerCase().trim();
  settingsSearchObserver.disconnect();
  document.querySelectorAll('.settings-content .section-card').forEach(c => {
    // A card other code has hidden needs no mark.
    const filteredOut = q && c.style.display !== 'none' && !c.textContent.toLowerCase().includes(q);
    c.toggleAttribute(SETTINGS_SEARCH_MARK, !!filteredOut);
    if (q) settingsSearchObserver.observe(c, { attributes: true, attributeFilter: ['style'], childList: true });
  });
}

// Simple mode removed — all features visible to all users

