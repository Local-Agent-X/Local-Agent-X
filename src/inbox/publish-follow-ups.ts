// Follow-ups a publish left: the pre-publish review's red and amber findings
// on a push or deploy that went out anyway (tool-execution/
// publish-review-gate.ts). They used to live only on the approval card and
// under one reply, and were forgotten once the card closed (the owner,
// 2026-11-30). Here each publish's findings become one pinned item that stays
// until the user clears it, and a chat working in that repository is shown
// the open ones (canonical-loop/turn-loop/situational-awareness.ts) so the
// agent raises or fixes them.
//
// The repository is in the item's key, which never leaves the server; the
// body is one line per finding, which is what the chat is shown.

import { isAbsolute, relative, resolve } from "node:path";
import { inboxStore, postToInbox } from "./index.js";
import { clip } from "./producers.js";

const KEY_PREFIX = "publish-followups:";
const LINE_CHARS = 400;

export interface PublishFollowUp {
  severity: string;
  location: string;
  problem: string;
  fix: string;
}

function repoKey(repoRoot: string): string {
  const abs = resolve(repoRoot).replace(/\\/g, "/");
  return process.platform === "win32" ? abs.toLowerCase() : abs;
}

/** One pinned item per published change set; a retry of the same one updates it. */
export function inboxPublishFollowUps(p: {
  repoRoot: string;
  fingerprint: string;
  /** What was published, in words: "1 commit, 3 files — git push from …". */
  summary: string;
  findings: PublishFollowUp[];
  sessionId?: string;
}): boolean {
  if (p.findings.length === 0) return false;
  const name = p.repoRoot.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || p.repoRoot;
  const n = p.findings.length;
  return postToInbox({
    kind: "notice",
    title: `${n} follow-up${n === 1 ? "" : "s"} from publishing ${name}`,
    body: [
      ...p.findings.map((f) => clip(`${f.severity} ${f.location}: ${f.problem} Fix: ${f.fix}`, LINE_CHARS)),
      "",
      `Published: ${p.summary}. Clear this once they are done; until then, chats in this project are reminded of them.`,
    ].join("\n"),
    needsYou: true,
    key: `${KEY_PREFIX}${repoKey(p.repoRoot)}:${p.fingerprint.slice(0, 16)}`,
    ...(p.sessionId ? { link: { sessionId: p.sessionId } } : {}),
  }) !== null;
}

function contains(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!isAbsolute(rel) && !rel.split(/[\\/]/).includes(".."));
}

/** The finding lines of every open follow-up item for a repository that holds
 *  one of `paths` (a chat's work root, the files it edited). Never throws. */
export function openPublishFollowUps(paths: readonly string[]): string[] {
  if (paths.length === 0) return [];
  try {
    const wanted = paths.map((p) => repoKey(p));
    return inboxStore().list()
      .filter((item) => item.key?.startsWith(KEY_PREFIX) && !item.dismissedAt && !item.resolvedAt)
      .filter((item) => {
        const repo = item.key!.slice(KEY_PREFIX.length, item.key!.lastIndexOf(":"));
        return wanted.some((p) => contains(repo, p));
      })
      .flatMap((item) => item.body.split("\n\n")[0].split("\n").filter(Boolean));
  } catch {
    // An unreadable inbox costs the chat a reminder, never its turn.
    return [];
  }
}
