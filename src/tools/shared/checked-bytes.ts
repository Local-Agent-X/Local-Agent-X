/** What is sent is what was judged: the check of a call in a chat restricted after a
 *  leak and the tool each read the file, and it can change in between. Every tool that
 *  sends a file it was given reads it here. */
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, renameSync, rmSync, writeSync } from "node:fs";
import { basename, join } from "node:path";
import { getLaxDir } from "../../lax-data-dir.js";
import { openValidatedRead, readValidatedFile } from "../../security/layer/index.js";
import { checkedFilesOf } from "../../tool-execution/internal-args.js";
import { digestOfOpenFile } from "../../util/file-pieces.js";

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

/** Is the file at `path` one of its own, neither a link nor another name of a file
 *  elsewhere, that holds what `digest` is of? */
async function holds(path: string, digest: string): Promise<boolean> {
  let fd: number | undefined;
  try {
    if (lstatSync(path).isSymbolicLink()) return false;
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const stat = fstatSync(fd);
    return stat.isFile() && stat.nlink === 1 && await digestOfOpenFile(fd) === digest;
  } catch { return false; /* none there, or not to be read: written anew */ }
  finally { if (fd !== undefined) closeSync(fd); }
}

/** For what opens the file itself, later or in a program of its own: `path`, or in a
 *  call judged by its files a copy of what was judged, where the agent does not write.
 *  The same content has the same copy, so a job that goes on over calls finds it. A
 *  file of any size: it is copied a piece at a time, and the copy is what is judged. */
export async function pathAsChecked(args: Record<string, unknown>, path: string): Promise<string> {
  if (!checkedFilesOf(args)) return path;
  const all = join(getLaxDir(), "tmp", "checked-files"), coming = join(all, `coming-${randomUUID()}`);
  mkdirSync(all, { recursive: true });
  const { fd } = openValidatedRead(path), out = openSync(coming, "wx");
  try {
    let digest: string;
    try { digest = await digestOfOpenFile(fd, (piece) => { for (let at = 0; at < piece.length;) at += writeSync(out, piece, at); }); } finally { closeSync(out); closeSync(fd); }
    digestAsChecked(args, digest);
    const copy = join(all, digest, basename(path));
    mkdirSync(join(all, digest), { recursive: true });
    if (!(await holds(copy, digest))) renameSync(coming, copy);
    return copy;
  } finally { rmSync(coming, { force: true }); }
}
