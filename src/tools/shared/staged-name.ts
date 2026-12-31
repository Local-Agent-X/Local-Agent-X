/**
 * What a copy of a file the agent hands over is called, in the folders it is served
 * from: a hash of its content, then its own name. In a chat restricted after a leak
 * the whole hash stands in it, as what the call was judged by, and whoever serves or
 * forwards the file holds it to that (holdsWhatItsNameSays): the folder is one the
 * agent can write to, and the file is sent after the call is over.
 */
import { createHash } from "node:crypto";
import { win32 } from "node:path";

const CHECKED = /^checked-([0-9a-f]{64})-/;
/** What a name may come to beside its hash; past it the start goes, not the ending. */
const MOST_LETTERS = 160;

/** Staged name: short content hash + the sanitized original name. Keeps the
 *  extension (the phone's viewer routing needs it), stays unique per content,
 *  and passes /uploads' strict filename regex. A copy of that content that is staged
 *  again keeps its name. `checked`: with the whole hash. */
export function stagedName(originalName: string, contentSha256Hex: string, checked = false): string {
  const short = `${contentSha256Hex.slice(0, 8)}-`, whole = `checked-${contentSha256Hex}-`;
  let safe = originalName.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^[._-]+/, "");
  for (let own = [whole, short].find((one) => safe.startsWith(one)); own; own = [whole, short].find((one) => safe.startsWith(one))) safe = safe.slice(own.length);
  return `${checked ? whole : short}${safe.slice(-MOST_LETTERS) || "file"}`;
}

/** Does the name of the file at `path` say what it must hold? */
export const namesItsContent = (path: string): boolean => CHECKED.test(win32.basename(path));

/** Are `bytes`, the whole of the file at `path`, what its name says it holds? Yes for
 *  a name that says nothing. */
export function holdsWhatItsNameSays(path: string, bytes: Buffer): boolean {
  const said = CHECKED.exec(win32.basename(path))?.[1];
  return said === undefined || createHash("sha256").update(bytes).digest("hex") === said;
}
