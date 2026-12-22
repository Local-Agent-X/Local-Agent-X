/**
 * Where a shell call runs, for the approval path's disposable-delete check
 * (disposable-tree-delete.ts): relative targets resolve against it. Only for a
 * tool whose shell always runs at its `_cwd`, else the workspace root — what
 * shell-tool.ts does. A background start (process_start, process_restart) is
 * anchored there too, but a call may name a folder of its own and a restart
 * may reuse its session's, so it is not resolved here and its deletes keep
 * the card.
 */
import { workspaceRoot } from "../config.js";
import { anchorsShellAtCwd, waitsForShellCommand } from "../tool-registry.js";
import { cwdOf } from "./internal-args.js";
import type { TreeDeleteScope } from "./disposable-tree-delete.js";

export function shellTreeDeleteScope(toolName: string, args: Record<string, unknown>, sessionId?: string): TreeDeleteScope | undefined {
  if (!anchorsShellAtCwd(toolName) || !waitsForShellCommand(toolName)) return undefined;
  return { cwd: cwdOf(args) || workspaceRoot(), sessionId };
}
