/**
 * A job's triggers as the user sent them, checked: what each kind needs, and
 * nothing a trigger could be pointed at that the user did not mean. A trigger
 * keeps its id across saves (what it has seen so far is keyed by it); a new
 * one gets a fresh id, and a webhook's id is the unguessable part of its
 * address, so changing it (the "new address" button) is how it is rotated.
 */
import { randomBytes } from "node:crypto";
import { isAbsolute } from "node:path";
import { isLocalPath } from "../security/layer/local-path.js";
// A cycle with personal.ts, which parses jobs with this: the class is used
// only when a trigger is parsed, never while either module loads.
import { PersonalAgentError } from "./personal.js";
import type { JobTrigger } from "./types.js";

export const TRIGGERS_MAX = 8;
/** The least time between two looks at a mailbox or a page, in minutes. */
export const MIN_EVERY_MINUTES = 2.5;
export const DEFAULT_EVERY_MINUTES = 5;

const ID = /^(?:trg|hook)-[a-f0-9]{16,32}$/;

export function newTriggerId(kind: JobTrigger["kind"]): string {
  return kind === "webhook" ? `hook-${randomBytes(16).toString("hex")}` : `trg-${randomBytes(8).toString("hex")}`;
}

function short(value: unknown, what: string, max = 200): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw new PersonalAgentError(`${what} must be text`, 400);
  const text = value.trim();
  if (text.length > max) throw new PersonalAgentError(`${what} is too long`, 400);
  return text || undefined;
}

function every(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const minutes = Number(value);
  if (!Number.isFinite(minutes) || minutes < MIN_EVERY_MINUTES || minutes > 24 * 60) {
    throw new PersonalAgentError(`a trigger looks every ${MIN_EVERY_MINUTES} minutes at the most often, and once a day at the least`, 400);
  }
  return minutes;
}

/** A page a trigger may watch: a web address, never this computer or the
 *  home network (canonicalFetch refuses those too, at each look). */
function pageUrl(value: unknown): string {
  const raw = short(value, "a page trigger's address", 2000);
  if (!raw) throw new PersonalAgentError("a page trigger needs the page's address", 400);
  let url: URL;
  try { url = new URL(raw); } catch { throw new PersonalAgentError(`"${raw}" is not a web address`, 400); }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new PersonalAgentError("a page trigger watches a web page (http or https)", 400);
  return url.toString();
}

function one(raw: unknown): JobTrigger {
  const t = (raw ?? {}) as Record<string, unknown>;
  const kind = t.kind;
  const keep = typeof t.id === "string" && ID.test(t.id) ? t.id : undefined;
  switch (kind) {
    case "mail": {
      const mailbox = short(t.mailbox, "a mail trigger's mailbox", 60);
      const from = short(t.from, "a mail trigger's sender");
      const subject = short(t.subject, "a mail trigger's subject");
      const minutes = every(t.everyMinutes);
      return { id: keep ?? newTriggerId("mail"), kind, ...(mailbox ? { mailbox } : {}), ...(from ? { from } : {}), ...(subject ? { subject } : {}), ...(minutes ? { everyMinutes: minutes } : {}) };
    }
    case "page": {
      const after = short(t.after, "where the watched part starts");
      const before = short(t.before, "where the watched part ends");
      const minutes = every(t.everyMinutes);
      return { id: keep ?? newTriggerId("page"), kind, url: pageUrl(t.url), ...(after ? { after } : {}), ...(before ? { before } : {}), ...(minutes ? { everyMinutes: minutes } : {}) };
    }
    case "folder": {
      const path = short(t.path, "a folder trigger's folder", 1000);
      if (!path || !isAbsolute(path)) throw new PersonalAgentError("a folder trigger needs the folder's full path", 400);
      // Every look reads it, and reading a path on another machine contacts it.
      if (!isLocalPath(path)) throw new PersonalAgentError("a folder trigger's folder must be on this computer; a shared folder needs a drive letter", 400);
      return { id: keep ?? newTriggerId("folder"), kind, path };
    }
    case "webhook":
      return { id: keep?.startsWith("hook-") ? keep : newTriggerId("webhook"), kind };
    default:
      throw new PersonalAgentError("a trigger is new mail, a page that changed, a file in a folder, or a webhook", 400);
  }
}

export function parseTriggers(value: unknown): JobTrigger[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new PersonalAgentError("a job's triggers must be a list", 400);
  if (value.length > TRIGGERS_MAX) throw new PersonalAgentError(`a job has ${TRIGGERS_MAX} triggers at most`, 400);
  return value.map(one);
}
