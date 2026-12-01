/**
 * Looking for what a job's trigger waits for (agents/job-triggers.ts decides
 * when to look and what to start). Each look answers "anything new since
 * last time?", with the new things in words the run is told, and where the
 * next look starts. The first look only sets that mark: a trigger added today
 * does not fire on yesterday's mail or on the page as it already was.
 *
 * Reading goes through the owners that already read these things: a page
 * through canonicalFetch (tools/web-egress.ts: no home-network addresses, the
 * redirects re-checked), a mailbox through email-imap.ts with the mail
 * watcher's reader. Nothing here writes, sends or signs in: a page is fetched
 * as a stranger would see it.
 */
import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { canonicalFetch } from "../tools/web-egress.js";
import { htmlToText } from "../app-renderer/sanitize.js";
import { findMailbox, getImapConfig, listMailboxes } from "../tools/email-config.js";
import { withSession } from "../tools/email-imap.js";
import { readNewMail } from "../server/background-jobs/mail-watch-mail.js";
import type { MailCheckpoint } from "../server/background-jobs/mail-watch-state.js";
import type { JobTrigger } from "./types.js";

/** What one look found. `events` is empty when nothing is new. */
export interface Look<Mark> {
  events: string[];
  mark: Mark;
}

/** A look that could not be made, and whether the place asked to be left alone. */
export class LookFailed extends Error {
  constructor(message: string, readonly backOff: boolean) { super(message); }
}

const PAGE_TIMEOUT_MS = 20_000;
const PAGE_MAX_BYTES = 2_000_000;
const EXCERPT_CHARS = 1500;

/** The watched part of a page's text: between the two phrases when given. */
export function watchedPart(text: string, after?: string, before?: string): string {
  let part = text;
  if (after) {
    const at = part.toLowerCase().indexOf(after.toLowerCase());
    part = at === -1 ? "" : part.slice(at + after.length);
  }
  if (before) {
    const at = part.toLowerCase().indexOf(before.toLowerCase());
    if (at !== -1) part = part.slice(0, at);
  }
  return part.replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n").trim();
}

/** The lines of `now` that were not in `before`, as the run is told them. */
export function newLines(before: string, now: string): string {
  const seen = new Set(before.split("\n").map((line) => line.trim()));
  const added = now.split("\n").map((line) => line.trim()).filter((line) => line && !seen.has(line));
  const text = added.join("\n") || "(text was removed or reordered; nothing new was added)";
  return text.length > EXCERPT_CHARS ? `${text.slice(0, EXCERPT_CHARS)}…` : text;
}

export interface PageMark { hash: string; text: string }

export type PageFetch = (url: string) => Promise<{ status: number; text: string }>;

const fetchPage: PageFetch = async (url) => {
  const r = await canonicalFetch(url, { timeoutMs: PAGE_TIMEOUT_MS, headers: { accept: "text/html,text/plain;q=0.9,*/*;q=0.5" } });
  const body = await r.text();
  return { status: r.status, text: body.length > PAGE_MAX_BYTES ? body.slice(0, PAGE_MAX_BYTES) : body };
};

export async function lookAtPage(trigger: Extract<JobTrigger, { kind: "page" }>, prior: PageMark | undefined, fetch: PageFetch = fetchPage): Promise<Look<PageMark>> {
  let page: { status: number; text: string };
  try { page = await fetch(trigger.url); } catch (e) { throw new LookFailed(`could not load ${trigger.url}: ${(e as Error).message}`, false); }
  if (page.status === 429 || page.status === 403 || page.status === 503) throw new LookFailed(`${trigger.url} answered ${page.status}: it is asking to be checked less often`, true);
  if (page.status >= 400) throw new LookFailed(`${trigger.url} answered ${page.status}`, false);
  const text = watchedPart(/<[a-z!]/i.test(page.text) ? htmlToText(page.text) : page.text, trigger.after, trigger.before);
  const mark = { hash: createHash("sha256").update(text).digest("hex"), text: text.slice(0, 200_000) };
  if (!prior || prior.hash === mark.hash) return { events: [], mark };
  return { events: [`The page ${trigger.url} changed. New on it:\n${newLines(prior.text, text)}`], mark };
}

/** The mailbox a mail trigger watches: the one it names, or the first. */
function mailboxOf(trigger: Extract<JobTrigger, { kind: "mail" }>): string | undefined {
  return trigger.mailbox ? findMailbox(trigger.mailbox)?.id : listMailboxes()[0]?.id;
}

const matches = (field: string, wanted: string | undefined): boolean => !wanted || field.toLowerCase().includes(wanted.toLowerCase());

/** `readable` is the mailboxes the agent's job may read (its switched-on Email
 *  connectors that carry email_read): a trigger never shows a run mail from a
 *  mailbox the agent was not given. */
export async function lookAtMail(trigger: Extract<JobTrigger, { kind: "mail" }>, prior: MailCheckpoint | undefined, now: Date, readable: readonly string[]): Promise<Look<MailCheckpoint>> {
  const mailbox = trigger.mailbox ? mailboxOf(trigger) : readable[0];
  if (!mailbox) throw new LookFailed(trigger.mailbox ? `no mailbox is called "${trigger.mailbox}"` : "no mailbox is switched on for this agent to read", false);
  if (!readable.includes(mailbox)) throw new LookFailed(`this agent is not switched on to read the "${trigger.mailbox ?? mailbox}" mailbox; switch it on in its settings`, false);
  const creds = getImapConfig(mailbox);
  if (typeof creds === "string") throw new LookFailed(creds, false);
  const read = await withSession(creds, (session) => readNewMail(session, prior, now)).catch((e: Error) => { throw new LookFailed(`could not read the mailbox: ${e.message}`, false); });
  if (!prior) return { events: [], mark: read.checkpoint };
  const events = read.messages
    .filter((m) => matches(m.from, trigger.from) && matches(m.subject, trigger.subject))
    .map((m) => `New mail from ${m.from}, "${m.subject}" (${m.date}). It begins: ${m.snippet.slice(0, 300)}`);
  return { events, mark: read.checkpoint };
}

/** The names in a folder now, for telling a new file from one already there. */
export function folderNames(path: string): string[] {
  try { return readdirSync(path); } catch (e) { throw new LookFailed(`could not read ${path}: ${(e as Error).message}`, false); }
}

export function lookAtFolder(trigger: Extract<JobTrigger, { kind: "folder" }>, prior: string[] | undefined): Look<string[]> {
  const names = folderNames(trigger.path);
  if (!prior) return { events: [], mark: names };
  const before = new Set(prior);
  const added = names.filter((name) => !before.has(name));
  return { events: added.map((name) => `A new file arrived in ${trigger.path}: ${name}`), mark: names };
}
