/** Which files a person's text names, by the path or the name they wrote. */
import { homedir } from "node:os";
import { basename } from "node:path";

// `~/…` is the home folder on both sides: what the user wrote, and a target the
// tool resolved to an absolute path (the control-file gate's) or kept as
// written (a delete's raw argument).
const normalize = (p: string): string =>
  p.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^~(?=\/|$)/, () => homedir().replace(/\\/g, "/")).toLowerCase();

/** Path-like tokens the user wrote, normalized; sentence punctuation shed. */
function writtenTokens(text: string): string[] {
  return text
    .split(/[\s"'`()<>\[\],]+/)
    .map((t) => normalize(t.replace(/[.,;:!?]+$/, "")))
    .filter((t) => t.length > 0 && !/[*?]/.test(t));
}

/** Did the user name THIS file? A folder or a glob never does: the token's
 *  last segment must be the target's own basename, and what the user wrote
 *  must be the tail of the real path. */
export function userNamedFile(userText: string, targetPath: string): boolean {
  return filesNamedIn(userText)(targetPath);
}

/** userNamedFile for any number of files in one text, taken apart once, and only
 *  when a file's own name is in it at all. */
export function filesNamedIn(userText: string): (targetPath: string) => boolean {
  const lowered = userText.toLowerCase();
  let byName: Map<string, string[]> | undefined;
  return (targetPath) => {
    const target = normalize(targetPath);
    const name = basename(target);
    if (!name || !lowered.includes(name)) return false;
    byName ??= Map.groupBy(writtenTokens(userText), (tok) => basename(tok));
    return (byName.get(name)?.some((tok) => target === tok || target.endsWith(`/${tok}`)) ?? false);
  };
}
