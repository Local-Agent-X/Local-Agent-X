// A call that puts text in a file must not put a held secret there: a value
// the vault holds, or a credential of the app's own (its operator token, a
// worker's provider key), byte for byte. The vault keeps those, and a tool
// that needs one names it.
//
// One gate, at the seam every model call passes, for every tool that writes a
// file: until 2026-12-25 only `write` looked, inside its own body, so `edit`,
// a page, a spreadsheet or a scaffold put the same value on disk. Which calls
// write is their policy row's fact: a path they write or edit (`pathArgs`), or
// `writesFiles` for a tool that places its file itself. Every argument is
// judged, so a new tool, or a new argument, is covered the day it exists,
// except one the row says quotes text the call takes out (`replacesText`):
// removing a leaked key from a file means naming it. The quote a memory save
// rests on is in no file (memory/evidence-args.ts), so it is not judged.
//
// Anything else that merely looks like a key is saved without a question. A
// shape is a guess (a TV remote's `PAIRING_REQ_TOKEN: pairing.token`, a
// Python file of protein sequences, an NIH page named
// `Calcium-HealthProfessional`), saving a file sends nothing off the machine,
// and a card asking a person to rule on text they cannot judge teaches them to
// approve everything; unattended, it failed the step (a build worker's files
// sat in the inbox, 2026-11-21). The question belongs where the content would
// leave: a web request (tools/http-egress-guard.ts) and a push or deploy
// (publish-key-findings.ts).

import { hasSecretEffect, heldSecretsIn, isSecretScannedFile, isStoredSetting, knownEvidence, vaultNameOf } from "../security/secrets/index.js";
import { withoutEvidence } from "../memory/evidence-args.js";
import { hasCapability, policyRowOf, callPaths } from "../tool-registry.js";
import { blocked } from "../tools/result-helpers.js";
import { USER_HINTS } from "../types.js";
import { CONTINUE, terminate, type PhaseOutcome, type ToolCallContext } from "./context.js";
import { withoutInternalArgs } from "./internal-args.js";
import { maskOverValue } from "./mask-over-value.js";

/** Every string in a call's arguments, but under the `skip` keys: an argument's
 *  name, or `edits.old_string` for one inside an argument, array positions left
 *  out. A list of what is left to look at, not recursion: the model decides how
 *  deep the arguments go. */
function textsIn(args: Record<string, unknown>, skip: readonly string[]): string[] {
  const texts: string[] = [];
  const left: Array<{ value: unknown; at: string }> = [{ value: args, at: "" }];
  for (let next = left.pop(); next; next = left.pop()) {
    const { value, at } = next;
    if (typeof value === "string") {
      if (!skip.includes(at)) texts.push(value);
    } else if (Array.isArray(value)) {
      for (const v of value) left.push({ value: v, at });
    } else if (value && typeof value === "object") {
      for (const [key, v] of Object.entries(value)) {
        texts.push(key);
        // Two names deep is as far as a `skip` reaches; past it none matches.
        left.push({ value: v, at: at === "" ? key : /[.*]/.test(at) ? "*" : `${at}.${key}` });
      }
    }
  }
  return texts;
}

/** Does this call put text of its own in a file? A delete does not. */
export function writesText(toolName: string, args: Record<string, unknown>): boolean {
  const places = policyRowOf(toolName)?.writesFiles;
  if (places === true || (places && places.forActions.includes(String(args.action ?? "")))) return true;
  return hasCapability(toolName, "workspace-write", args) && callPaths(toolName, args).writes.length > 0;
}

/** Who holds each secret this call would write into a file: the vault's entries
 *  by name, else the app. Empty when it writes none. */
export function heldSecretsWritten(toolName: string, args: Record<string, unknown>): string[] {
  if (!writesText(toolName, args)) return [];
  const { writes } = callPaths(toolName, args);
  if (writes.length > 0 && !writes.some(isSecretScannedFile)) return [];
  const texts = textsIn(withoutEvidence(toolName, withoutInternalArgs(args)), policyRowOf(toolName)?.replacesText ?? []);
  // A vault also keeps a region or a project's name, and those go in files.
  const refused = heldSecretsIn(texts.join("\n"), (value) => hasSecretEffect(knownEvidence(value), "refuse:write"));
  const holders = refused.flatMap(({ value, sources }) => sources.map(vaultNameOf).filter((name) => name === null || !isStoredSetting(name, value)));
  return [...new Set(holders.map((name) => (name === null ? "a credential the app itself holds" : `the vault's "${name}"`)))];
}

/** A write that would save the mask the model was shown over the value it hides,
 *  and lose that value (mask-over-value.ts), or an edit that quotes the mask. */
function maskedValueRefusal(ctx: ToolCallContext): PhaseOutcome {
  if (!writesText(ctx.tc.name, ctx.args)) return CONTINUE;
  const over = maskOverValue(ctx.tc.name, ctx.args, ctx.sessionId);
  if (!over) return CONTINUE;
  return terminate(ctx, {
    rendered: "model",
    allowed: false,
    result: blocked(
      over.quoted
        ? `BLOCKED: "${over.mask}" is not in ${over.path}. It is the mask read showed you there in place of a value it hides, so an old_string holding it matches nothing.`
        : `BLOCKED: this would save "${over.mask}" in ${over.path} where the file holds a value read hid from you behind that mask, and the value would be nowhere in the file any more.`,
      {
        layer: "security",
        recovery: "To change the rest of the file, edit other lines and leave that one out. To take the value out on purpose, delete its line or write what replaces it (an environment variable, a {{NAME}} from the vault), not the mask.",
        userHint: USER_HINTS.policy,
      },
    ),
  });
}

export function heldSecretWriteGate(ctx: ToolCallContext): PhaseOutcome {
  const held = heldSecretsWritten(ctx.tc.name, ctx.args);
  if (held.length === 0) return maskedValueRefusal(ctx);
  return terminate(ctx, {
    rendered: "model",
    allowed: false,
    result: blocked(
      `BLOCKED: The content contains one of the user's stored secrets: ${held.join(", ")}. Stored secrets stay in the vault: ` +
      "reference one by name ({{SECRET_NAME}} in http_request, secret_env in the shell), never by value in a file.",
      {
        layer: "security",
        recovery: "Write the file without the value: have the code read it from an environment variable, and pass it by name with secret_env when you run it.",
        userHint: USER_HINTS.policy,
      },
    ),
  });
}
