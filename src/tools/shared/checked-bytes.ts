/** What is sent is what was judged: the check of a call in a chat restricted after a
 *  leak and the tool each read the file, and it can change in between. Every tool that
 *  sends a file it was given reads it here. */
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { basename, join } from "node:path";
import { getLaxDir } from "../../lax-data-dir.js";
import { readValidatedFile } from "../../security/layer/index.js";
import { checkedFilesOf } from "../../tool-execution/internal-args.js";
import { leaveBytesAt } from "../../util/leave-bytes.js";

/** Throws when this call was judged by its files and `digest` (sha256) is not one of
 *  them. False when no check read them. */
export function digestAsChecked(args: Record<string, unknown>, digest: string | undefined): boolean {
  const checked = checkedFilesOf(args);
  if (!checked) return false;
  if (!digest || !checked.includes(digest)) throw new Error("the file changed after it was checked, and this chat is restricted after a leak. Nothing was sent. Make the call again");
  return true;
}

const digestOf = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

/** Was this call judged by its files? Throws when `bytes` are not one of them. */
export const sameAsChecked = (args: Record<string, unknown>, bytes: Buffer): boolean => checkedFilesOf(args) !== undefined && digestAsChecked(args, digestOf(bytes));

/** The file at `path`, as the call was judged by it. `read`: how, where it is not
 *  through the file-access gate's own reader. */
export function readAsChecked(args: Record<string, unknown>, path: string, read: (path: string) => Buffer = readValidatedFile): Buffer {
  const bytes = read(path);
  sameAsChecked(args, bytes);
  return bytes;
}

/** For what opens the file itself, later or in a program of its own: `path`, or in a
 *  call judged by its files a copy of what was judged, where the agent does not write.
 *  The same content has the same copy, so a job that goes on over calls finds it. */
export function pathAsChecked(args: Record<string, unknown>, path: string): string {
  if (!checkedFilesOf(args)) return path;
  const bytes = readAsChecked(args, path), dir = join(getLaxDir(), "tmp", "checked-files", digestOf(bytes));
  mkdirSync(dir, { recursive: true });
  const copy = join(dir, basename(path));
  leaveBytesAt(copy, bytes);
  return copy;
}
