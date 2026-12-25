// Which fields of a tool's arguments or metadata, or of a chat row, say WHERE
// something is: a path a card opens, an id a button names, a page a link goes
// to. Masked as text they stop working: the catalog takes a file called
// `vercel_dashboard_settings_page.tsx` for a Vercel token, and the card's
// "open file" then named a file that does not exist. So a reference keeps
// everything but what is certainly a credential: an exact key format, and a
// URL's sign-in and query, where credentials ride.
//
// The one list. A new field that names something to open or address goes here.
import { redact } from "./credential-patterns.js";
import { maskKnownKeyFormats } from "./known-key-formats.js";

const REFERENCE_FIELDS: ReadonlySet<string> = new Set([
  // Files and folders: tool arguments, metadata.fileChange.path, a chart's or deck's file, wrapUp.open, a row's _files.
  "path", "paths", "file", "files", "file_path", "filePath", "template_path", "localPath", "folder", "cwd", "open",
  // Ids: calls, chats, ops, runs, jobs, agents, notices, inbox items.
  "id", "ids", "toolCallId", "tool_call_id", "sessionId", "parentSessionId", "opId", "runId", "jobId", "agentId", "parentAgentId", "templateId",
  "projectId", "startedFrom", "forkedFrom", "deferredTo", "downloadId",
  // Pages and hosts: a card's links and picture, an allow-host or allow-port button.
  "url", "href", "image", "host", "port",
]);

export function isReferenceField(name: string): boolean {
  return REFERENCE_FIELDS.has(name);
}

const URL_PARTS = /^([a-z][a-z0-9+.-]{0,31}:\/\/)(?:([^\s/?#@]*)@)?([^?#]*)([\s\S]*)$/i;
/** Longer than any path or address, or more than one line: text in a reference's place. */
const REFERENCE_MAX = 4096;

/** A reference as it may be shown: still usable, with no credential in it. */
export function redactReference(value: string): string {
  if (value.length > REFERENCE_MAX || value.includes("\n")) return redact(value);
  const url = URL_PARTS.exec(value);
  if (!url) return maskKnownKeyFormats(value);
  const [, scheme, user, place, rest] = url;
  return scheme + (user === undefined ? "" : user.includes(":") ? "[REDACTED]@" : `${maskKnownKeyFormats(user)}@`) + maskKnownKeyFormats(place) + redact(rest);
}
