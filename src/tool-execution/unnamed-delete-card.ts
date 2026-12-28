/** The question the un-named delete floor puts to the user: one card for every file
 *  or folder a turn would delete that they did not name (unnamed-delete-gate.ts). */
import type { UnnamedDeleteCall } from "./unnamed-delete-gate.js";

export function describeUnnamedDeletesForHuman(calls: readonly UnnamedDeleteCall[]): string {
  if (calls.some((c) => c.folderFiles !== undefined)) {
    const list = calls.map((c) => c.folderFiles !== undefined
      ? `  • ${c.path.replace(/[\\/]+$/, "")}/ (folder, ${c.folderFiles} file${c.folderFiles === "1" ? "" : "s"})`
      : `  • ${c.path}`).join("\n");
    return (
      `The model wants to delete:\n${list}\n` +
      `A whole folder is deleted only with your yes, even when you named it. Approve to delete ` +
      `${calls.length === 1 ? "it" : "all of them"}, or decline and say what you meant. ` +
      `Deleted folders and files go to the trash and can be restored.`
    );
  }
  const list = calls.map((c) => `  • ${c.path}${c.namedOnlyIn ? ` (its name is only in ${c.namedOnlyIn})` : ""}`).join("\n");
  const one = calls.length === 1;
  if (calls.every((c) => c.permanent)) {
    return (
      `The model wants to permanently delete ${one ? "a file" : `${calls.length} files`} already in the trash that you did not name:\n${list}\n` +
      `This cannot be undone: the trash holds the only copy. Approve to delete ${one ? "it" : "all of them"} for good, ` +
      `or decline and tell it which files you meant.`
    );
  }
  const permanent = calls.filter((c) => c.permanent);
  return (
    `The model wants to delete ${calls.length} file${one ? "" : "s"} you did not name:\n${list}\n` +
    `Approve to delete ${one ? "it" : "all of them"}, or decline and tell it which files you meant. ` +
    (permanent.length === 0
      ? `Deleted files go to the trash and can be restored.`
      : `Deleted files go to the trash and can be restored, except ${permanent.map((c) => c.path).join(", ")}: ` +
        `already in the trash, so ${permanent.length === 1 ? "it" : "they"} would be gone for good.`)
  );
}
