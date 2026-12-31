/**
 * http_request's `body_file`: send a file's contents as the request body,
 * as-is or as one JSON field (`body_file_field: "query"` → {"query": "<file>"}).
 *
 * Without it, sending a file meant pasting it into `body` by hand: on
 * 2026-10-25 a 9.7 KB migration went to a production database retyped token by
 * token, because the shell route (read the file, POST it) is rightly blocked
 * for raw network access. The file is the policy row's declared read path, so
 * the file-access gate confines it and the private-content gate counts it as
 * an attachment, like an email attachment; the outbound scan reads the body
 * this builds (http-request.ts).
 *
 * `{{SECRET}}` placeholders inside the file are never resolved: a file the
 * agent downloaded must not be able to pull a vault secret into a request.
 * Only the model-written `body` and headers bind secrets.
 */
import { createHash } from "node:crypto";
import { readValidatedFile } from "../security/layer/index.js";
import { digestAsChecked } from "./shared/checked-bytes.js";
import { resolveAgentPath } from "../workspace/paths.js";
import { bodyReadOf, type BodyFromFile, type BodyUnsent } from "../tool-execution/internal-args.js";
import { quotedEnds, quotedName, quotedText } from "../tool-execution/card-words.js";
import { redactedEnds } from "../ops/redacted-ends.js";
import { redactString } from "../ops/redactor.js";

const MAX_BODY_FILE_MB = 10;
const MAX_BODY_FILE_BYTES = MAX_BODY_FILE_MB * 1024 * 1024;

/** The most of a file's text a question shows. */
const SHOWN_CHARS = 600;

const UNSENT: Record<BodyUnsent, (file: string) => string> = {
  unread: (file) => `${file}, which it would send, can't be read now, so nobody can say what it holds.`,
  "two bodies": (file) => `It gives a body of its own and ${file} to send as well, so it would be refused: it can send only one of them.`,
  "too large": (file) => `${file} is larger than the ${MAX_BODY_FILE_MB} MB it can send, so it would be refused.`,
};

/** Its start and end, secrets masked. The middle of a large one is not read:
 *  masking 10 MB to show 600 characters held the event loop for seconds. */
function shownBody(body: string): string {
  const ends = redactedEnds(body);
  return ends ? quotedEnds(ends.start, ends.end, body.length, SHOWN_CHARS) : quotedText(redactString(body).redacted, SHOWN_CHARS);
}

/** What the file a judged call sends holds, for the person asked about it:
 *  the arguments name only its path. Undefined when nothing judged one. */
export function heldBodyShown(args: Record<string, unknown>): string | undefined {
  const read = bodyReadOf(args);
  if (!read) return undefined;
  const file = quotedName(String(args.body_file));
  return "body" in read
    ? `It sends what ${file} holds now: ${shownBody(read.body)}.`
    : UNSENT[read.why](file);
}

/** The body, as the call's file was when it was checked, in a chat restricted after a
 *  leak (shared/checked-bytes.ts). */
export function bodyFromFile(args: Record<string, unknown>, sessionId: string | undefined): BodyFromFile | null {
  const read = readBodyFile(args, sessionId);
  if (!read || "error" in read) return read;
  try { digestAsChecked(args, read.digest); } catch (e) { return { error: `body_file ${args.body_file}: ${(e as Error).message}`, why: "unread" }; }
  return { body: read.body };
}

/** The body with the digest of its file, for the gate that holds the call to it. */
export function readBodyFile(args: Record<string, unknown>, sessionId: string | undefined): BodyFromFile | null {
  if (typeof args.body_file !== "string" || !args.body_file.trim()) return null;
  if (args.body !== undefined && args.body !== null && args.body !== "") {
    return { error: "Pass the body either inline (`body`) or from a file (`body_file`), not both.", why: "two bodies" };
  }
  const read = bodyReadOf(args);
  if (read) return read;
  let data: Buffer;
  try {
    data = readValidatedFile(resolveAgentPath(args.body_file, sessionId), sessionId);
  } catch (e) {
    return { error: `Could not read body_file ${args.body_file}: ${(e as Error).message}`, why: "unread" };
  }
  if (data.length > MAX_BODY_FILE_BYTES) return { error: `body_file is ${data.length} bytes; the limit is ${MAX_BODY_FILE_BYTES}.`, why: "too large" };
  const text = data.toString("utf-8");
  const field = typeof args.body_file_field === "string" ? args.body_file_field.trim() : "";
  return { body: field ? JSON.stringify({ [field]: text }) : text, digest: createHash("sha256").update(data).digest("hex") };
}
