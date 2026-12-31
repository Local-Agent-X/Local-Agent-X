/**
 * A call that names a place on another computer (`\\server\share`), whichever tool
 * it is for and whatever argument names it: refused from its spelling, before any
 * gate, card or tool looks at the disk, which would already contact that computer.
 * In every file-access mode, and refused rather than asked about: the checks that
 * come before the owner's question read the file to say what the question is.
 *
 * Which arguments: the ones the tool's policy row declares, as a path the file gate
 * judges (`pathArgs`) or a place the tool resolves itself (`placeArgs`). A mapped
 * drive is this computer's, and so is the share the workspace or the session's own
 * folder is on: the owner put it there and every call reads it.
 *
 * Not known here: a link on this computer that leads to a share (its spelling is
 * local), and a path inside a shell command's text (shell-path-guard.ts).
 */
import { parse, resolve } from "node:path";
import type { SecurityDecision } from "../../types.js";
import { USER_HINTS } from "../../types.js";
import { workspaceRoot } from "../../config.js";
import { callPaths, pathSpecsForCall, placeArgsOf } from "../../tool-registry.js";
import type { PathArgSpec } from "../../tool-policy/tool-policies.types.js";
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

/** The same question of a path as a call wrote it. Blanks around it are dropped,
 *  as the tools drop them. */
export function namesAnotherComputer(raw: string, workspace: string, sessionId: string | undefined): boolean {
  const path = raw.trim();
  return path !== "" && onAnotherComputer(resolveAgentPathFrom(workspace, path, sessionId), workspace, sessionId);
}

/** Every text an argument holds, in whichever shape it came: more than the tool
 *  will read is only judged, less would leave a path unjudged. */
function textsIn(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(textsIn);
  if (typeof value !== "string") return [];
  if (!value.trimStart().startsWith("[")) return [value];
  try { return [value, ...textsIn(JSON.parse(value))]; } catch { return [value]; }
}

function placesNamed(args: Record<string, unknown>, { arg, each }: Pick<PathArgSpec, "arg" | "each">): string[] {
  const value = args[arg];
  if (!each) return textsIn(value);
  return Array.isArray(value) ? value.flatMap((item) => textsIn((item as Record<string, unknown> | null)?.[each])) : [];
}

export function otherComputerRefusal(toolName: string, args: Record<string, unknown>, workspace: string, sessionId: string | undefined): SecurityDecision | null {
  for (const spec of [...pathSpecsForCall(toolName, args), ...placeArgsOf(toolName)]) {
    const far = placesNamed(args, spec).find((raw) => namesAnotherComputer(raw, workspace, sessionId));
    if (far !== undefined) return { allowed: false, reason: `Blocked: ${notOnThisComputer(far)}`, userHint: USER_HINTS.fileSystem };
  }
  return null;
}

/** The files a turn's call changes (callPaths), for a check that looks at them on
 *  disk before the call is judged or after it was refused: none of them elsewhere. */
export function changedPathsHere(toolName: string, args: Record<string, unknown>, sessionId: string | undefined): { writes: string[]; deletes: string[] } {
  const { writes, deletes } = callPaths(toolName, args);
  const here = (raw: string): boolean => !namesAnotherComputer(raw, workspaceRoot(), sessionId);
  return { writes: writes.filter(here), deletes: deletes.filter(here) };
}
