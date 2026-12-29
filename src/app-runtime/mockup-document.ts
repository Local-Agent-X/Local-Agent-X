/**
 * A mockup: one self-contained HTML page the user may edit by hand in the
 * preview before the app is built from it.
 *
 * It is a workspace app like any other (workspace/apps/<id>/index.html, served
 * and listed the same way), told apart by one meta tag the open_mockup_editor
 * tool puts in its head. The tag stays through every save and goes when the
 * finished app's page is written over it, so nothing else has to remember
 * which apps are mockups.
 *
 * A mockup holds no scripts. What the user edits is the live document, and
 * what is saved is that document: elements a script had built would be saved
 * beside the script that builds them again. It also means every script in the
 * page when it is saved is one the server put there while serving it, some of
 * them carrying a capability token (workspace-app-serving.ts), and all of them go.
 */
import { createHash } from "node:crypto";
import { join } from "node:path";
import { confineToDir } from "../security/layer/index.js";

const MARKER = `<meta name="lax-mockup" content="1">`;
const MARKER_RE = /<meta\b[^>]*\bname\s*=\s*["']?lax-mockup\b/i;
const SCRIPT_RE = /<script\b[^>]*>[\s\S]*?<\/script\s*>/gi;
const OVERLAY_RE = /<lax-mockup-overlay\b[^>]*>[\s\S]*?<\/lax-mockup-overlay\s*>/gi;

/** The most a mockup may weigh, in bytes: room for inlined pictures, and as
 *  JSON still under the request body limit (config maxRequestBodyBytes). */
export const MOCKUP_BYTES_MAX = 6 * 1024 * 1024;

export function isMockupPage(html: string): boolean {
  return MARKER_RE.test(html);
}

/** `html` with the mockup tag in its head; as it was when it has one. */
export function markAsMockup(html: string): string {
  if (isMockupPage(html)) return html;
  const at = /<head\b[^>]*>/i.exec(html) ?? /<html\b[^>]*>/i.exec(html) ?? /^\s*<!doctype[^>]*>/i.exec(html);
  const cut = at ? at.index + at[0].length : 0;
  return `${html.slice(0, cut)}\n${MARKER}${html.slice(cut)}`;
}

export function holdsScripts(html: string): boolean {
  return /<script\b/i.test(html.replace(/<!--[\s\S]*?-->/g, ""));
}

/** What the page sent, as a file: no scripts and nothing the editor drew. The
 *  page took them out already; it is not trusted to have. */
export function cleanMockup(html: string): string {
  return html.replace(SCRIPT_RE, "").replace(OVERLAY_RE, "").replace(/\r\n/g, "\n").trim() + "\n";
}

/** The page's bytes in short, to tell whether it changed since it was opened. */
export function mockupVersion(html: string): string {
  return createHash("sha256").update(html).digest("hex").slice(0, 16);
}

export const MOCKUP_APP_ID = /^[a-zA-Z0-9_-]{1,64}$/;

/** The page file of app `appId`, resolved through links and held inside the
 *  workspace; null for a name that is not an app's or a path that leaves it. */
export function mockupFileOf(workspaceDir: string, appId: string): string | null {
  return MOCKUP_APP_ID.test(appId) ? confineToDir(workspaceDir, join("apps", appId, "index.html")) : null;
}
