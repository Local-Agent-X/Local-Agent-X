// A write to a file that is later carried out rather than just kept is put to
// the user, never made silently. Two kinds: the app's own files in its data
// dir (everything there but the agent's working data: see
// laxApprovalGatedFile), which the app reads back as settings, schedules,
// code it loads, programs it runs and memory it reads into every chat; and
// the login, terminal and git startup files in the user's own folders (see
// persistence-locations.ts), which run outside every cage. A prompt-injected
// write to either is code execution later. The user can still have the
// change made by asking: the card names the file and what it controls, and
// an unattended run, with nobody to ask, is refused (require-approval.ts). A
// file the user named themselves in this turn's message is the change they asked
// for, and asks nothing while the session has read nothing off-box. A name that
// stands only in a paste, a preview's error or another text they did not write
// asks once for the request, and the card says where it stands.
//
// The targets (write-targets.ts) are every non-read path the policy table declares for the tool
// (TOOL_PATH_ARGS, the specs the file-access gate confines, delete included),
// resolved as the tool resolves them; the classifiers then name the file each
// reaches on disk. bulk_replace discovers the rest of its targets under its
// declared root and skips both kinds itself (edit-tools.ts).
// restore_file writes the original its trash-journal entry records, which a
// same-basename ref reaches from any directory, so that original is a target
// too.

import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { relative } from "node:path";
import type { ToolCallContext } from "./context.js";
import { writeTargets } from "./write-targets.js";
import { addApprovalReason } from "./approval-card-text.js";
import { laxApprovalGatedFile } from "../security/layer/lax-control-files.js";
import { persistenceLocationJudge, type PersistenceLocationOf } from "../security/layer/persistence-locations.js";
import { pathIsWithin } from "../security/layer/file-access.js";
import { sessionWorkRootOf } from "../workspace/paths.js";
import { hasExternalIngestion } from "../data-lineage/external.js";
import { isHarnessRow } from "../harness-rows.js";
import { filesNamedIn } from "./file-names-in-text.js";
import { ownerNaming } from "./unnamed-delete-gate.js";

function gatedFile(path: string, startupFileOf: PersistenceLocationOf): { path: string; controls: string } | null {
  const lax = laxApprovalGatedFile(path);
  if (lax) return lax;
  const startup = startupFileOf(path);
  return startup && { path: startup.path, controls: startup.runs };
}

function shown(p: string): string {
  for (const home of [homedir(), realpathSync.native(homedir())]) {
    if (pathIsWithin(home, p)) return `~/${relative(home, p).replace(/\\/g, "/")}`;
  }
  return p;
}

/** A gated file by the path the call names and the one it reaches. */
type Spelled = readonly [string, string];
const namesEither = (text: string) => {
  const named = filesNamedIn(text);
  return (file: Spelled): boolean => file.some(named);
};

/** Per request, the changes the user said yes to where the chat names the file and
 *  their newest message does not: "fix the errors in the preview", or "go on", is
 *  several edits and one question. Each is kept with the message it was asked under: one that arrives
 *  while the run goes on, whoever sent it, is another request. Bounded: the oldest requests drop out. */
const agreed = new Map<string, Set<string>>();
const AGREED_OPS = 100;
const asking = new WeakMap<ToolCallContext, string[]>();

/** The newest message in the chat, told from the same words sent again. */
function newestMessage(ctx: ToolCallContext): string {
  const messages = (ctx.priorMessages ?? []).filter((m) => m.role === "user" && !isHarnessRow(m));
  return `${messages.length} ${JSON.stringify(messages.at(-1)?.content ?? "")}`;
}

/** The user approved this call: those changes ask no more in this request. */
export function rememberApprovedControlFiles(ctx: ToolCallContext): void {
  const changes = asking.get(ctx);
  if (!changes || !ctx.operationId) return;
  const yes = agreed.get(ctx.operationId) ?? new Set<string>();
  for (const change of changes) yes.add(change);
  agreed.set(ctx.operationId, yes);
  if (agreed.size > AGREED_OPS) agreed.delete(agreed.keys().next().value!);
}

export function controlFileGate(ctx: ToolCallContext): void {
  const targets = writeTargets(ctx);
  // Every tool call passes here, and naming the startup locations on disk
  // costs a few milliseconds that a call writing nothing need not pay.
  if (targets.length === 0) return;
  const startupFileOf = persistenceLocationJudge();
  asking.delete(ctx);
  // Only a person at the keyboard can vouch for a file, and never once the
  // session has read off-box content: "add an alias to my .bashrc" names the
  // file, but a page read in the same session could have written the alias, so
  // the card is what puts that content in front of the user.
  const naming = ctx.callContext === "local" ? ownerNaming(ctx, "newest", namesEither) : null;
  const vouches = naming !== null && !hasExternalIngestion(ctx.sessionId || "default");
  const changes: string[] = [];
  for (const target of targets) {
    const file = gatedFile(target.path, startupFileOf);
    if (!file) continue;
    // The user named this exact file (a folder or a pattern names none): the
    // card would ask whether they asked for the change they just asked for
    // (Peter's call, 2026-10-26). Every other gated target still asks.
    const spelled: Spelled = [target.path, file.path];
    if (vouches && naming.named(spelled)) continue;
    const change = `${target.deletes ? "delete" : "change"} ${file.path} ${newestMessage(ctx)}`;
    const onlyIn = naming?.onlyIn([spelled]).get(spelled);
    // Named somewhere in the chat, if not by them in this message: "go on" too.
    const once = vouches && !!ctx.operationId && (onlyIn !== undefined || ownerNaming(ctx, "chat", namesEither).named(spelled));
    if (once) {
      if (agreed.get(ctx.operationId!)?.has(change)) continue;
      changes.push(change);
    }
    // A file inside the folder the run works in is its project's own; one
    // outside it controls the machine or this app.
    const root = sessionWorkRootOf(ctx.sessionId);
    addApprovalReason(ctx, `The agent wants to ${target.deletes ? "delete" : "change"} ${shown(file.path)}${onlyIn ? ` (its name is only in ${onlyIn})` : ""}, which ${file.controls}. `
      + `Approve it only if you asked for this change.${once && !target.deletes ? " A yes covers every further change the agent makes to it for this message, shell commands included." : ""}`, !!root && pathIsWithin(root, file.path));
  }
  if (changes.length > 0) asking.set(ctx, changes);
}
