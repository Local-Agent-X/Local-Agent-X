// Which successful reads put the user's private content in front of the model:
// an email body, a page in the user's browser, a document from the user's
// own folders (Documents, Desktop, Downloads, OneDrive), or a reply from
// another Agent X this machine paired with that marked it private. The agent's workspace is excluded even when
// it sits inside Documents, as it does in the packaged app: those are the
// agent's working files, and counting them would prompt on every deploy.
// Recorded by fingerprint into data-lineage/private-content.ts; the send-side
// check is private-content-gate.ts.

import { homedir } from "node:os";
import type { ToolResult } from "../types.js";
import { addressesIn, bareHost, recordPrivateRead, type PrivateRead } from "../data-lineage/private-content.js";
import { lastBrowserPageUrl } from "../browser/site-provenance.js";
import { BROWSER_LIST_ACTIONS } from "../tools/browser-tools/action-tables.js";
import { declaredPaths, outputOf, pathSpecsForCall } from "../tool-registry.js";
import { fileOpened } from "../tools/shared/media-path.js";
import { resolveAgentPath } from "../workspace/paths.js";
import { workspaceRoot } from "../config.js";
import { pathIsWithin, userContentDirs } from "../security/layer/file-access.js";
import { isPairedMachineTool, mcpToolFacts } from "../mcp-client/tool-facts.js";

/** The user's own document a read named, or null. Respects action-scoped path specs. */
function personalDocumentRead(toolName: string, args: Record<string, unknown>, sessionId: string): string | null {
  for (const spec of pathSpecsForCall(toolName, args)) {
    if (spec.action !== "read" || spec.json) continue;
    for (const raw of declaredPaths(args, spec) ?? []) {
      const path = raw && fileOpened(spec, raw, sessionId);
      const doc = path && personalDocumentPath(path, sessionId);
      if (doc) return doc;
    }
  }
  return null;
}

/** The resolved path when `raw` names a document in the user's own folders
 *  (outside the agent's workspace), or null. Also how a send's attachments
 *  are judged: attaching a document sends it whether or not it was read. */
export function personalDocumentPath(raw: unknown, sessionId: string): string | null {
  if (typeof raw !== "string" || !raw) return null;
  const path = resolveAgentPath(raw, sessionId);
  if (pathIsWithin(workspaceRoot(), path)) return null;
  return userContentDirs(homedir()).some((dir) => pathIsWithin(dir, path)) ? path : null;
}

export function recordPrivateReadFromResult(
  sessionId: string,
  toolName: string,
  args: Record<string, unknown>,
  result: ToolResult | undefined,
  deliveredChars: number,
): void {
  if (!result || result.isError || typeof result.content !== "string" || !result.content) return;
  const content = result.content.slice(0, deliveredChars);
  if (result.metadata?.peerPrivate === true && isPairedMachineTool(toolName)) {
    // Another Agent X this machine paired with marked its reply as carrying
    // its owner's private content (the owner's answer to Q3: the mark travels
    // with the reply), so the reply is private here too, a source of its own.
    recordPrivateRead(sessionId, { label: `a reply from your other Agent X (${mcpToolFacts(toolName)?.serverName ?? toolName})` }, content);
    return;
  }
  if (outputOf(toolName) === "mailbox") {
    // Only a single message names who already holds it; a search or inbox
    // listing mixes many senders, and trusting all of them would trust the
    // sender of an injected email too.
    const correspondents = toolName === "email_read_message" ? addressesIn(content) : [];
    recordPrivateRead(sessionId, { label: "an email you read", correspondents }, content);
    return;
  }
  if (outputOf(toolName) === "browser-page") {
    recordPrivateRead(sessionId, browserRead(sessionId, args), content);
    return;
  }
  const doc = personalDocumentRead(toolName, args, sessionId);
  if (doc) recordPrivateRead(sessionId, { label: doc, key: doc }, content);
}

/** The source key of the browser's own lists: its history, bookmarks and open tabs. */
export const BROWSER_LISTS_KEY = "browser:lists";

/**
 * What a browser result showed. Every page counts, signed in or not (the
 * owner's call, 2026-11-28): the browser carries the user's sign-ins, so a
 * page it reads may be their webmail, bank or CRM, and nothing on a page says
 * which. One site is one source: a yes for a destination covers that site's
 * pages for the chat. The host is the page the result ended on, which the
 * browser tool records before this runs (site-provenance.ts).
 */
function browserRead(sessionId: string, args: Record<string, unknown>): PrivateRead {
  if (BROWSER_LIST_ACTIONS.has(String(args.action ?? "").toLowerCase())) {
    return { label: "your browser's history, bookmarks and open tabs", key: BROWSER_LISTS_KEY, page: {} };
  }
  let host = "";
  try { host = bareHost(new URL(lastBrowserPageUrl(sessionId)).hostname); } catch { /* no page on record */ }
  return host
    ? { label: `a page on ${host} open in the browser`, key: `page:${host}`, page: { host } }
    : { label: "a page open in the browser", key: "page:", page: {} };
}
