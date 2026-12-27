/** A page-wide esc() that leaves quotes alone, as source to run in a test's
 *  window after the page's own scripts, so it is the one in force. No shipped
 *  script declares one (page-wide-esc-single-owner.test.ts); protocols.js did
 *  until 2026-12-26. Tests draw hostile stored values under it to prove a row
 *  stays safe by its own quoting, whatever the page's esc() does. */
export const WEAK_PAGE_ESC =
	"function esc(s) { const d = document.createElement('div'); d.textContent = String(s ?? ''); return d.innerHTML; }";
