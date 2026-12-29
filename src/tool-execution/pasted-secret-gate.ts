/**
 * A password the user pasted into the chat, used in a command or a request. One they
 * typed is theirs to use (security/secrets/user-given.ts). A pasted one may stand in
 * somebody's email or page, so the user is asked: a yes is for this value going to the
 * place the card names, or, where a call does not say where it goes, as a shell
 * command does not, for that same call. With nobody there to ask it is refused as a
 * value nobody gave is, and never kept for later. It is known for a secret the way
 * every other is, by the registry of known values; nothing here guesses what a
 * password looks like.
 */
import { createHash } from "node:crypto";
import { privateShareApproved, rememberPrivateShare } from "../data-lineage/private-content.js";
import { hideOnCards } from "../hidden-on-cards.js";
import { recordUserGiven } from "../security/secrets/index.js";
import { shellCommandOf } from "../tool-registry.js";
import { andList } from "./ask-texts.js";
import type { ToolCallContext } from "./context.js";
import { attendedRun } from "./deferred-call.js";
import { withoutInternalArgs } from "./internal-args.js";
import { destinationsOf } from "./private-content-destinations.js";
import { describeDestination, destinationKey, type Destination } from "./send-destinations.js";
import { onlyPastedSecrets } from "./shell-block-guidance.js";
import { addAsk } from "./standing-asks.js";
import { ownerTyped, ownerTypedAndPasted } from "./unnamed-delete-gate.js";

const hash = (text: string): string => createHash("sha256").update(text).digest("hex");

/** The calls whose card asked, with what a yes to it covers: each value, and each
 *  place it goes. */
const asking = new WeakMap<ToolCallContext, Array<[string, string]>>();

type Used = ReturnType<typeof onlyPastedSecrets>;
/** Read once for a call with these arguments: a hook may rewrite them, and several
 *  gates ask of a chat whose pastes can be megabytes. */
const read = new WeakMap<ToolCallContext, { args: string; used: Used }>();

function pastedSecretsIn(ctx: ToolCallContext): Used {
  if (!attendedRun(ctx)) return [];
  const args = JSON.stringify(ctx.args);
  let last = read.get(ctx);
  if (last?.args !== args) {
    read.set(ctx, last = { args, used: onlyPastedSecrets(ctx.tc.name, ctx.args, () => ownerTypedAndPasted(ctx)) });
    hideOnCards(ctx.sessionId || "default", last.used.flatMap(({ value, sent }) => [...sent, value]));
  }
  return last.used;
}

/** The words whose secrets a call may use: what the user typed, and the pasted ones
 *  this call uses, which pastedSecretGate then asks about unless it has. */
export function wordsForSecrets(ctx: ToolCallContext): string {
  return [ownerTyped(ctx), ...pastedSecretsIn(ctx).map(({ value }) => value)].join("\n");
}

/** Where the call takes a value, by the card's names and the keys a yes is kept
 *  under; no names when it does not say, or says it differently each time. */
async function goesTo(ctx: ToolCallContext): Promise<{ names: string[]; keys: string[] }> {
  const places = await destinationsOf(ctx, {});
  // A site is asked about with its scheme: over http anyone on the way reads it.
  const plain = (d: Destination): boolean => d.kind === "site" && !d.url.startsWith("https:");
  const keys = places.map((d) => { const key = destinationKey(d); return key && plain(d) ? `${key} unencrypted` : key; });
  if (keys.length > 0 && keys.every((key) => key !== null)) {
    return { names: [...new Set(places.map((d) => `${describeDestination(d)}${plain(d) ? " over an unencrypted connection" : ""}`))], keys };
  }
  return { names: [], keys: [`call:${hash(JSON.stringify([ctx.tc.name, withoutInternalArgs(ctx.args)]))}`] };
}

export async function pastedSecretGate(ctx: ToolCallContext): Promise<void> {
  asking.delete(ctx);
  const used = pastedSecretsIn(ctx);
  ctx.usesPastedSecret = used.length > 0;
  if (used.length === 0) return;
  // The one-line account of the call was cut to a length, and may hold a piece of
  // the secret that nothing would find. Nor is there a sentence to say out loud:
  // without the secret it would not be the whole call, so the card takes the yes.
  ctx.approvalContext = "";
  ctx.approvalAction = undefined;
  const { names, keys } = await goesTo(ctx);
  const pairs = used.flatMap(({ value }) => keys.map((key): [string, string] => [`pasted-secret:${hash(value)}`, key]));
  if (pairs.every(([value, key]) => privateShareApproved(ctx.sessionId || "default", value, key))) return;
  asking.set(ctx, pairs);
  // Until the yes, it is not theirs to send.
  recordUserGiven(ctx.sessionId ?? "", ownerTyped(ctx));
  const one = used.length === 1;
  const it = one ? "it" : "them";
  addAsk(ctx, "secret-out", `Use ${one ? "a password or key" : `${used.length} passwords or keys`} that ${one ? "is" : "are"} only in text you pasted? `
    + `Check that this is what you gave ${it} for. `
    + (names.length > 0
      ? `A yes lets the agent send ${it} to ${andList(names)} in this chat, and nowhere else.`
      : `A yes covers this same ${shellCommandOf(ctx.tc.name, ctx.args) === undefined ? "call" : "command"} only.`));
}

/** The user approved this call: noted for its send, and with `later` for the
 *  next one like it, which only somebody who read the whole card said yes to. */
export function rememberApprovedPastedSecrets(ctx: ToolCallContext, later = true): void {
  const pairs = asking.get(ctx);
  if (!pairs) return;
  if (later) for (const [value, key] of pairs) rememberPrivateShare(ctx.sessionId || "default", value, key);
  recordUserGiven(ctx.sessionId ?? "", wordsForSecrets(ctx));
  asking.delete(ctx);
}
