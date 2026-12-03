// GENERATED from src/desktop-contract/browser-view-ids.ts by scripts/check-desktop-contract.mjs --sync. Do not edit.
// How a browser view's id names the chat it belongs to. Read on both sides of
// the server↔desktop channel: the server attributes a view's requests and
// downloads to a session by it, and the desktop decides which chat's pane a
// view shows in by it.
//
// An AGENT view is minted `view-<sessionId>-shared` for a session's first tab
// and `view-<sessionId>-shared-tN` for its later ones (browser/instance.ts
// inAppViewId, browser/in-app-tabs.ts). A tab a PAGE opened from an agent view
// (a target=_blank link, a window.open asking for a tab) is minted by the
// desktop as `view-<sessionId>-shared-pN`: a letter of its own, so the
// desktop's numbers never collide with the server's. A USER view's id
// (`foreground`, `home-…`, `user-N`) names no session: which chat it belongs
// to is on the desktop's record (BrowserViewInfo.ownerSessionId).

/** The tab suffix an agent view may carry after `-shared`. */
const AGENT_TAB_SUFFIX = /-[tp]\d+$/;

/** An agent view's first-tab id (`view-<sessionId>-shared`), the base every
 *  later tab of that session is minted from; undefined for any other id. */
export function agentBaseViewId(viewId: unknown): string | undefined {
  if (typeof viewId !== "string" || !viewId.startsWith("view-")) return undefined;
  const base = viewId.replace(AGENT_TAB_SUFFIX, "");
  return base.endsWith("-shared") && base.length > "view--shared".length ? base : undefined;
}

/** The session an agent view's id names, or undefined for any other id. The
 *  fixed `-shared` suffix makes the parse exact: a session id may itself
 *  contain hyphens. */
export function sessionIdFromViewId(viewId: unknown): string | undefined {
  const base = agentBaseViewId(viewId);
  return base === undefined ? undefined : base.slice("view-".length, -"-shared".length);
}
