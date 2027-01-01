// Follow-ups a publish left: the pre-publish review's red and amber findings
// on a push or deploy that went out anyway. They used to live only on the
// approval card and under one reply, and were forgotten once the card closed
// (the owner, 2026-11-30). Here each publish's findings become one pinned item,
// and a chat working in that repository is shown the open ones
// (canonical-loop/turn-loop/situational-awareness.ts) so the agent raises or
// fixes them.
//
// It closes by itself when the fix is OUT, never when it is only on this machine
// (the owner, 2027-01-01): each finding keeps the places its problem went to, and a
// place is taken off when the fix is shown to have gone there. What shows that is
// worked out by tool-execution/publish-follow-ups-settle.ts; this module holds the
// record and what each fact does to it. The user can clear an item at any time.
//
// The repository is in the item's key and record, which never leave the server;
// the body is one line per finding, which is what the chat is shown.

import { isAbsolute, relative, resolve } from "node:path";
import type { PublishPlace } from "../publish-review/change-set-types.js";
import { amendInboxItem, inboxStore, postToInbox } from "./index.js";
import { clip } from "./producers.js";
import type { PublishFollowUpFinding, PublishFollowUpRecord, StoredInboxItem } from "./types.js";

const KEY_PREFIX = "publish-followups:";
const LINE_CHARS = 400;
/** One field as kept for the reviewer who checks it later. */
const FIELD_CHARS = 600;

export type PublishFollowUp = Pick<PublishFollowUpFinding, "severity" | "location" | "problem" | "fix"> & { out?: PublishPlace[] };

/** One open finding, by an id that stays its own while the item is open. */
export interface OpenPublishFollowUp extends PublishFollowUpFinding {
  id: string;
  foundAt: string | null;
}

/** What a publish, or its review, showed about one finding. */
export interface FollowUpChange {
  id: string;
  /** The commit it was found fixed in; null when the newest one still has it. */
  fixedAt?: string | null;
  /** Places the problem has now gone to. */
  wentTo?: PublishPlace[];
  /** Places (by id) the fix has now gone to. */
  fixOutAt?: string[];
}

function repoKey(repoRoot: string): string {
  const abs = resolve(repoRoot).replace(/\\/g, "/");
  return process.platform === "win32" ? abs.toLowerCase() : abs;
}

const lineOf = (f: PublishFollowUp): string => clip(`${f.severity} ${f.location}: ${f.problem} Fix: ${f.fix}`, LINE_CHARS);

const places = (findings: readonly PublishFollowUpFinding[]): string => [...new Set(findings.flatMap((f) => f.out.map((p) => p.label)))].join(", ");

/** How one item reads, from its record alone. */
function wording(record: PublishFollowUpRecord): { title: string; body: string } {
  const name = record.repoRoot.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || record.repoRoot;
  const open = record.findings.filter((f) => !f.closed);
  const shown = open.length > 0 ? open : record.findings;
  const count = `${shown.length} follow-up${shown.length === 1 ? "" : "s"} from publishing ${name}`;
  const waiting = open.length > 0 && open.every((f) => f.fixedAt);
  const ending = open.length === 0
    ? "Fixed, and the fix is published."
    : "This closes by itself once a publish is shown to have sent the fix everywhere the problem went. Clear it if you fixed or published it another way; until then, chats in this project are reminded of it.";
  return {
    title: waiting ? `Fixed, not published yet: ${count}` : count,
    body: [
      ...shown.map((f) => lineOf(f) + (!f.closed && f.fixedAt ? ` (Fixed in the code${f.out.length ? `; not yet shown to be out at ${places([f])}` : ""}.)` : "")),
      "",
      `Published: ${record.summary}. ${ending}`,
    ].join("\n"),
  };
}

/** One pinned item per published change set; a retry of the same one updates it. */
export function inboxPublishFollowUps(p: {
  repoRoot: string;
  fingerprint: string;
  /** What was published, in words: "1 commit, 3 files — git push from …". */
  summary: string;
  findings: PublishFollowUp[];
  foundAt?: string | null;
  sessionId?: string;
}): boolean {
  if (p.findings.length === 0) return false;
  const record: PublishFollowUpRecord = {
    repoRoot: p.repoRoot, summary: p.summary, foundAt: p.foundAt ?? null,
    findings: p.findings.map(({ severity, location, problem, fix, out }) => ({
      severity, location: clip(location, FIELD_CHARS), problem: clip(problem, FIELD_CHARS), fix: clip(fix, FIELD_CHARS), out: out ?? [],
    })),
  };
  return postToInbox({
    kind: "notice",
    ...wording(record),
    needsYou: true,
    key: `${KEY_PREFIX}${repoKey(p.repoRoot)}:${p.fingerprint.slice(0, 16)}`,
    publishFollowUps: record,
    ...(p.sessionId ? { link: { sessionId: p.sessionId } } : {}),
  }) !== null;
}

/** The open findings of every item for this repository, oldest first. An item from
 *  before the record was kept is left out: only the user closes it. */
export function publishFollowUpsOf(repoRoot: string): OpenPublishFollowUp[] {
  const repo = repoKey(repoRoot);
  return inboxStore().list()
    .filter((item) => !item.resolvedAt && item.publishFollowUps && repoKey(item.publishFollowUps.repoRoot) === repo)
    .sort((a, b) => a.createdAt - b.createdAt)
    .flatMap((item) => item.publishFollowUps!.findings.flatMap((f, i) => (f.closed ? [] : [{ ...f, id: `${item.id}#${i}`, foundAt: item.publishFollowUps!.foundAt }])));
}

function changed(finding: PublishFollowUpFinding, change: FollowUpChange): PublishFollowUpFinding {
  const { fixedAt: was, ...rest } = finding;
  const fixedAt = change.fixedAt === undefined ? was : change.fixedAt ?? undefined;
  const gone = new Set(change.fixOutAt ?? []);
  const added = (change.wentTo ?? []).filter((p) => !finding.out.some((o) => o.id === p.id));
  const out = [...finding.out, ...added].filter((p) => !gone.has(p.id));
  // One whose places were never known is the user's to close.
  const closed = finding.out.length > 0 && out.length === 0;
  return { ...rest, out, ...(fixedAt ? { fixedAt } : {}), ...(closed ? { closed: true as const } : {}) };
}

/** Apply what a publish showed. Returns how many findings closed. */
export function updatePublishFollowUps(changes: readonly FollowUpChange[]): number {
  const byItem = new Map<string, FollowUpChange[]>();
  for (const change of changes) {
    const item = change.id.slice(0, change.id.lastIndexOf("#"));
    byItem.set(item, [...(byItem.get(item) ?? []), change]);
  }
  let closed = 0;
  for (const [itemId, all] of byItem) {
    amendInboxItem(itemId, (item: StoredInboxItem) => {
      const record = item.publishFollowUps;
      if (!record) return null;
      const findings = record.findings.map((f, i) => {
        const change = f.closed ? undefined : all.find((c) => c.id === `${itemId}#${i}`);
        return change ? changed(f, change) : f;
      });
      closed += findings.filter((f, i) => f.closed && !record.findings[i].closed).length;
      const next = { ...record, findings };
      return { ...wording(next), publishFollowUps: next, ...(findings.every((f) => f.closed) ? { resolved: true } : {}) };
    });
  }
  return closed;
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
