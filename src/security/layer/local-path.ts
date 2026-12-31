/**
 * Whether a path is on this computer, answered from its spelling alone.
 *
 * On Windows a path can name another machine (`\\server\share`), and asking the
 * disk about one signs this computer in to whatever server it names, then waits
 * on that server. So a route that takes a path from a request asks this before
 * its first file call, not after. Device names (`\\.\…`, `\\?\…`) are refused with
 * it: `\\?\UNC\server\share` is a server too, and so is the kernel's own spelling of
 * it, `\??\UNC\server\share`, which Node reads as a folder of the current drive. A drive letter is this computer's,
 * a network drive the user mapped to one included.
 *
 * The one owner of that rule. confineToDir (file-access.ts) asks it for every
 * route that keeps a path inside a folder; whatever takes a full path (a code
 * folder, a local file, an agent's helper script or watched folder) asks it
 * directly. A leaf: node:path only.
 */
import { isAbsolute, parse, resolve } from "node:path";

/** `\??\` as written, and once resolved onto a drive: no file name holds a `?`. */
const KERNEL_NAME = /^(?:[a-z]:)?[\\/]\?\?(?:[\\/]|$)/i;

/** Whether `path`, in whichever spelling, is a full path on this computer. */
export function isLocalPath(path: string): boolean {
  if (path.includes("\x00") || !isAbsolute(path)) return false;
  if (process.platform !== "win32") return true;
  return !/^[\\/]{2}/.test(path) && !KERNEL_NAME.test(path) && /^[a-z]:\\/i.test(resolve(path));
}

const rootOf = (path: string): string => parse(resolve(path)).root.toLowerCase();

/** Whether a full path names a computer that is neither this one nor the one a
 *  folder of `homes` is on (what the owner already works from). Asks the disk nothing. */
export function onOtherComputerThan(homes: readonly (string | undefined)[], path: string): boolean {
  if (isLocalPath(path)) return false;
  // `\\?\`, `\\.\` and `\??\` are one root for every server and device: never the owner's.
  if (/^[\\/]{2}[?.]/.test(path) || KERNEL_NAME.test(path)) return true;
  return !homes.some((home) => home !== undefined && rootOf(home) === rootOf(path));
}
