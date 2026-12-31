/** What is sent is what was judged: the check of a call in a chat restricted after a
 *  leak and the tool each read the file, and it can change in between. */
import { createHash } from "node:crypto";
import { checkedFilesOf } from "../../tool-execution/internal-args.js";

/** Was this call judged by its files? Throws when `bytes` are not one of them. */
export function sameAsChecked(args: Record<string, unknown>, bytes: Buffer): boolean {
  const checked = checkedFilesOf(args);
  if (!checked) return false;
  if (!checked.includes(createHash("sha256").update(bytes).digest("hex"))) throw new Error("the file changed after it was checked, and this chat is restricted after a leak. Nothing was sent. Make the call again");
  return true;
}
