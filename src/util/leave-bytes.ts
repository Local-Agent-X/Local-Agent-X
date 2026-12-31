/**
 * Put bytes under a name that says what they are (a hash of them, short or
 * whole), for a copy that is served or sent. The name is never proof that a file
 * already there holds them: anyone can write a file of that name. After this the
 * file at `path` is these bytes, and a file of its own, neither a link nor another
 * name of a file elsewhere. One that already is stays as it is. The folder must exist.
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { atomicWriteFileSync } from "./json-store.js";

function holds(path: string, bytes: Buffer): boolean {
  let fd: number | undefined;
  try {
    if (lstatSync(path).isSymbolicLink()) return false;
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const stat = fstatSync(fd);
    return stat.isFile() && stat.nlink === 1 && stat.size === bytes.length && readFileSync(fd).equals(bytes);
  } catch { return false; /* none there, or not to be read: written anew */ }
  finally { if (fd !== undefined) closeSync(fd); }
}

export function leaveBytesAt(path: string, bytes: Buffer): void {
  if (!holds(path, bytes)) atomicWriteFileSync(path, bytes);
}
