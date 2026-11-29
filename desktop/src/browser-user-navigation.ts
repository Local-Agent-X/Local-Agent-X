/**
 * Page loads the USER started in a tab: an address typed into the pane's
 * address bar, or its reload / back / forward buttons.
 *
 * The loopback carve-out (browser-loopback-policy.ts) lets a user's own tab
 * open a local server, but a tab an agent is driving counts as the agent's,
 * so the owner typing his app's address (127.0.0.1:5173) into the tab the
 * build had been using was refused like an agent probing his machine (Shop
 * Helper, 2026-11-29). The owner's ruling: a local address he clicks or types
 * himself opens; an agent navigating there on its own stays under the strict
 * policy.
 *
 * Each button press is good for ONE load of the page it named, in that tab,
 * started within a few seconds, and for that load's redirect hops (Chromium
 * keeps one request id across a redirect chain). A load the agent starts
 * afterwards in the same tab is the agent's again.
 *
 * Pure module (no electron imports) so the rule is unit-testable.
 */

const WINDOW_MS = 10_000;
const CHAIN_CAP = 64;

interface Pending { origin: string; until: number }

const pending = new Map<number, Pending>();
const chains = new Set<number>();

function originOf(url: string): string | null {
	try { return new URL(url).origin; } catch { return null; }
}

/** The user asked this tab to load `url` (browser-ipc.ts). */
export function noteUserNavigation(webContentsId: number, url: string, now = Date.now()): void {
	const origin = originOf(url);
	if (origin && origin !== "null") pending.set(webContentsId, { origin, until: now + WINDOW_MS });
}

/** Whether this top-level request is the load the user asked for, or a
 *  redirect hop of it. The first match uses the user's press up. */
export function isUserNavigation(req: { webContentsId?: number; url: string; requestId: number }, now = Date.now()): boolean {
	if (chains.has(req.requestId)) return true;
	if (req.webContentsId === undefined) return false;
	const p = pending.get(req.webContentsId);
	if (!p) return false;
	if (now > p.until) {
		pending.delete(req.webContentsId);
		return false;
	}
	if (originOf(req.url) !== p.origin) return false;
	pending.delete(req.webContentsId);
	if (chains.size >= CHAIN_CAP) {
		const oldest = chains.values().next().value;
		if (oldest !== undefined) chains.delete(oldest);
	}
	chains.add(req.requestId);
	return true;
}

/** Test seam. */
export function _resetUserNavigationForTest(): void {
	pending.clear();
	chains.clear();
}
