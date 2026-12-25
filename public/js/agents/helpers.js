// Shared formatting helpers for the Agents page. esc/timeAgo/formatDuration
// are pure, no DOM/state — kept here so every tab module can import without
// pulling the rest of the page.

// Safe in text and inside a quoted attribute value. Not inside the script of an
// inline on* handler: the parser turns &#39; back into a quote before it runs.
export function esc(s) {
  const d = document.createElement('div');
  d.textContent = s || '';
  return d.innerHTML.replace(/'/g, '&#39;').replace(/"/g, '&quot;');
}

export function timeAgo(ts) {
  if (!ts) return '';
  const diff = Date.now() - ts;
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return mins + 'm ago';
  const hours = Math.floor(mins / 60);
  if (hours < 24) return hours + 'h ago';
  return Math.floor(hours / 24) + 'd ago';
}

export function formatDuration(ms) {
  if (!ms || ms < 0) return '0s';
  const s = Math.floor(ms / 1000);
  if (s < 60) return s + 's';
  const m = Math.floor(s / 60);
  if (m < 60) return m + 'm ' + (s % 60) + 's';
  return Math.floor(m / 60) + 'h ' + (m % 60) + 'm';
}
