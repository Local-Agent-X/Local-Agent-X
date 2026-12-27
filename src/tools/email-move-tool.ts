/**
 * `email_move` — file messages into another folder (a label on Gmail).
 *
 * The third uid-taking mutating verb, beside email_mark and email_delete, and
 * held to the same rules from the same module (email-mutate-shared.ts): an
 * explicit source folder, the batch ceiling, and a report of what the server
 * actually moved, named.
 *
 * Trash is refused as a destination, by its RFC 6154 role and never by name:
 * deleting stays email_delete's job, with its own risk class and its own
 * switch on a personal agent. A move is recoverable (move it back): its risk
 * class is a change in a connected service, not a delete.
 *
 * Gmail: a folder is a label. Moving out of INBOX into "Receipts" removes the
 * Inbox label and adds "Receipts": the message is filed under that label.
 */
import type { ToolDefinition, ToolResult } from "../types.js";
import { imapConfigured } from "./email-config.js";
import { MAILBOX_PARAMETER, imapForCall } from "./email-mailbox-choice.js";
import { argReader } from "./email-tool-args.js";
import { MailboxOpenError, withSession, type ImapSession, type MailboxFolder } from "./email-imap.js";
import {
  fail,
  MAX_BATCH,
  named,
  openFailure,
  requireExplicitFolder,
  resolveFolder,
  TRASH_ROLE,
  UIDS_FOLDER_PARAM_DESCRIPTION,
} from "./email-mutate-shared.js";

/** The destination's real path, made first when the caller asked for that, or
 *  the refusal. */
async function destinationFolder(
  session: ImapSession, folders: MailboxFolder[], requested: string, create: boolean,
): Promise<{ path: string; created: boolean } | ToolResult> {
  const match = folders.find((f) => f.path.toLowerCase() === requested.toLowerCase());
  if (match?.specialUse === TRASH_ROLE) {
    return fail(`"${match.path}" is this account's Trash. Moving mail there is deleting it: use email_delete. Nothing was moved.`);
  }
  if (match) return { path: match.path, created: false };
  if (!create) {
    return fail(
      `This mailbox has no folder named "${requested}". Call email_folders for the folders it has, or pass \`create: true\` `
      + `to make "${requested}" first. Nothing was moved.`,
    );
  }
  try {
    await session.createFolder(requested);
  } catch (err) {
    return fail(`Could not create the folder "${requested}": ${(err as Error).message}. Nothing was moved.`, err);
  }
  return { path: requested, created: true };
}

export const emailMove: ToolDefinition = {
  name: "email_move",
  available: imapConfigured,
  effect: { class: "non-idempotent" },
  description:
    "File messages into another folder of the user's IMAP mailbox (on Gmail a folder is a label: moving out of INBOX "
    + "into \"Receipts\" files the message under that label and takes it out of the Inbox). Takes the `uids` from "
    + "email_read / email_search / email_read_message, the `folder` they came from (REQUIRED: uids are numbered per "
    + "folder), and the `destination` folder's path from email_folders. Pass `create: true` to make the destination "
    + `first when it does not exist yet. At most ${MAX_BATCH} messages per call. Never deletes: Trash is refused as a `
    + "destination (use email_delete). Reports how many the server confirmed and names each message moved.",
  parameters: {
    type: "object",
    properties: {
      mailbox: MAILBOX_PARAMETER,
      uids: { type: "array", items: { type: "number" }, description: "Message UIDs to move, as returned FROM THE SAME FOLDER as `folder`" },
      folder: { type: "string", description: UIDS_FOLDER_PARAM_DESCRIPTION },
      destination: { type: "string", description: "The folder (Gmail: label) to file them in: a `path` from email_folders, or a new name with `create: true`" },
      create: { type: "boolean", description: "Create the destination folder first if it does not exist (default false)" },
    },
    required: ["uids", "folder", "destination"],
  },
  async execute(args: Record<string, unknown>): Promise<ToolResult> {
    const cfg = await imapForCall("email_move", args);
    if (typeof cfg === "string") return fail(cfg);
    if ("content" in cfg) return cfg; // the vault gate's own answer
    const read = argReader(args);
    const uids = read.uids("uids");
    const requestedDestination = read.text("destination");
    const create = read.flag("create");
    if (read.error) return fail(`Refusing to move: ${read.error}`);
    if (uids.length === 0) return fail("email_move needs `uids` — the message UIDs from email_read or email_search. Nothing was moved.");
    if (uids.length > MAX_BATCH) {
      return fail(`\`uids\` lists ${uids.length} messages; this tool moves at most ${MAX_BATCH} per call. Split the list. Nothing was moved.`);
    }
    const needsFolder = requireExplicitFolder(read);
    if (needsFolder) return needsFolder;
    if (!requestedDestination) return fail("email_move needs `destination` — the folder to file the messages in. Nothing was moved.");

    return withSession(cfg, async (session): Promise<ToolResult> => {
      const resolved = await resolveFolder(session, read.text("folder"));
      if ("content" in resolved) return resolved;
      const { folder, folders } = resolved;
      const destination = await destinationFolder(session, folders, requestedDestination, create);
      if ("content" in destination) return destination;
      if (destination.path.toLowerCase() === folder.toLowerCase()) {
        return fail(`The messages are already in "${folder}". Nothing was moved.`);
      }
      try {
        // The caller's uids carry no provenance: one missing from `folder` is
        // evidence they came from another folder, so the whole call is refused.
        const { headers } = await session.resolveUids(folder, uids);
        const present = new Set(headers.map((h) => h.uid));
        const missing = uids.filter((uid) => !present.has(uid));
        if (missing.length > 0) {
          return fail(
            `Refusing to move: ${missing.length} of the ${uids.length} uid(s) given are not in "${folder}" — ${missing.join(", ")}. `
            + "IMAP uids are per-folder; pass the folder they came from. Nothing was moved.",
          );
        }
        const result = await session.moveMessages(folder, uids, destination.path);
        const refused = result.confirmed && result.moved === 0;
        const note = result.confirmed
          ? `Moved ${result.moved} of ${result.requested} message(s) from "${folder}" to "${destination.path}".`
          : `The server accepted a move of ${result.requested} message(s) to "${destination.path}" but did not say which, so the number moved is UNKNOWN; re-read "${folder}" before reporting it.`;
        return {
          content: JSON.stringify({
            source: folder, destination: destination.path, created: destination.created,
            requested: result.requested, moved: result.confirmed ? result.moved : null, confirmed: result.confirmed,
            messages: named(headers), note,
          }, null, 2),
          metadata: { requested: result.requested, moved: result.moved, confirmed: result.confirmed, destination: destination.path, ...(refused ? { remote_text: true } : {}) },
          // Its text names each message, sender and subject: the senders' words.
          ...(refused ? { isError: true } : {}),
        };
      } catch (err) {
        if (err instanceof MailboxOpenError) return openFailure(err);
        return fail(`Failed to move messages from "${folder}": ${(err as Error).message}`, err);
      }
    });
  },
};
