/**
 * A picture, clip or document a media tool is to take from another computer
 * (`\\server\share`): refused from its spelling, before any gate or the tool looks
 * at the disk, which would already contact that computer. In every file-access
 * mode: the checks on what such a call carries read the file before the owner is
 * asked anything. Which tools: the rows whose paths go through the media resolvers
 * (PathArgSpec.opens), which ask the same (tools/shared/media-path.ts). A mapped
 * drive is this computer's, and so is the share the workspace or the session's own
 * folder is on: the owner put it there and every call reads it.
 */
import { parse, resolve } from "node:path";
import type { SecurityDecision } from "../../types.js";
import { USER_HINTS } from "../../types.js";
import { declaredPaths, pathSpecsForCall } from "../../tool-registry.js";
import { resolveAgentPathFrom, sessionWorkRootOf } from "../../workspace/paths.js";
import { isLocalPath } from "./local-path.js";

const rootOf = (path: string): string => parse(resolve(path)).root.toLowerCase();

/** Whether a resolved path names a computer that is neither this one nor the one
 *  the workspace or the session's folder is on. Asks the disk nothing. */
export function onAnotherComputer(path: string, workspace: string, sessionId: string | undefined): boolean {
  if (isLocalPath(path)) return false;
  // `\\?\` and `\\.\` are one root for every server and device: never the owner's.
  if (/^[\\/]{2}[?.]/.test(path)) return true;
  return ![workspace, sessionWorkRootOf(sessionId)].some((own) => own !== undefined && rootOf(own) === rootOf(path));
}

export const notOnThisComputer = (named: string): string => `${named} is not on this computer. Copy it here, or give a path on a mapped drive.`;

export function otherComputerRefusal(toolName: string, args: Record<string, unknown>, workspace: string, sessionId: string | undefined): SecurityDecision | null {
  for (const spec of pathSpecsForCall(toolName, args)) {
    if (!spec.opens) continue;
    const far = (declaredPaths(args, spec) ?? []).find((raw) => raw.trim() !== "" && onAnotherComputer(resolveAgentPathFrom(workspace, raw.trim(), sessionId), workspace, sessionId));
    if (far !== undefined) return { allowed: false, reason: `Blocked: ${notOnThisComputer(far)}`, userHint: USER_HINTS.fileSystem };
  }
  return null;
}
