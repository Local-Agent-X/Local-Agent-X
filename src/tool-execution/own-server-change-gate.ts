// A request that changes something on this app's own server is decided by who
// asked for it (who-asked.ts), not by which route it names.
//
// The agent's requests to its own server carry the agent's credential
// (tools/web-egress.ts selfCallAuthHeader), and a fixed list of routes refuses
// that credential (rbac-agent-denials.ts). Every other route takes a change
// from the agent: pairing a phone, a bridge's owner and allowed numbers,
// integrations, schedules, the chat route itself. That is how the agent does
// what the owner asks of their own app, so no route is closed here. What is
// decided is whether the owner asked:
//
//   the owner's chat turn, nothing from outside read
//   since their last message                           goes ahead, no card
//   the owner's chat turn, outside content read
//   since their last message                           asks, naming what was read
//   a scheduled job, a background task, an API call    asks; with no one to
//                                                      show a card to, the call
//                                                      waits in the inbox
//   a chat call outside any turn on record             asks
//   a turn another person's message started            refused
//
// A "change" is a call whose policy row judges it a write (its `ioAction`
// read off the call's arguments, as the run rules read it), and "this app's own
// server" is the test the transport uses to attach the agent's credential
// (reachesOwnServer), on the same argument the tool sends to. One rule for
// every route, a future one included.

import type { PhaseOutcome, ToolCallContext } from "./context.js";
import { CONTINUE, terminate } from "./context.js";
import { USER_HINTS } from "../types.js";
import { blocked } from "../tools/result-helpers.js";
import { ioActionOf, destinationSpecsOf, policyRowOf } from "../tool-registry.js";
import { reachesOwnServer } from "../tools/web-egress.js";
import { andList } from "./ask-texts.js";
import { addAsk } from "./standing-asks.js";
import { underAppSetting } from "../autonomy/later-work.js";
import { askBeforeLooserWork } from "./later-work-gate.js";
import { whoAsked, type WhoAsked } from "./who-asked.js";
import { createLogger } from "../logger.js";

const logger = createLogger("tool-execution.own-server-change");

const NAMED_SOURCES = 4;
const SHOWN_PATH = 120;

/** The change this call would make on this app's own server ("POST
 *  /api/cron"), or null: not a write, or not sent here. */
export async function ownServerChange(toolName: string, args: Record<string, unknown>): Promise<string | null> {
  const spec = policyRowOf(toolName)?.ioAction;
  if (!spec || typeof spec === "string") return null;
  const action = ioActionOf(toolName, args);
  if (!spec.writes.some((w) => w.toLowerCase() === action)) return null;
  for (const dest of destinationSpecsOf(toolName, args) ?? []) {
    if (dest.to !== "site") continue;
    const url = String(args[dest.arg] ?? "");
    if (await reachesOwnServer(url)) return `${action.toUpperCase()} ${new URL(url).pathname.slice(0, SHOWN_PATH)}`;
  }
  return null;
}

function sourcesRead(sources: readonly string[]): string {
  if (sources.length === 0) return "";
  const shown = sources.slice(0, NAMED_SOURCES);
  if (sources.length > NAMED_SOURCES) shown.push(`${sources.length - NAMED_SOURCES} more`);
  return ` (${andList(shown)})`;
}

/** Why the user is asked to approve a change to the app itself, in the
 *  card's words; null when the call needs no card. Shared with app-change-gate.ts. */
export function appChangeAskReason(who: Exclude<WhoAsked, { kind: "someone-else" }>, change: string): string | null {
  const wants = `The agent wants to change Local Agent X itself (${change})`;
  switch (who.kind) {
    case "you-clean": return null;
    case "you-read-outside":
      return `${wants}. Since your last message this chat has read content from outside${sourcesRead(who.sources)}, which could have asked for it. Approve it only if you asked for this change.`;
    case "no-one":
      return `${wants} in ${who.run}, where nobody asked for it in a chat. Approve it only if you want this change.`;
    case "unrecorded":
      return `${wants} outside a chat turn you started. Approve it only if you asked for this change.`;
  }
}

/** What a refusal says the owner alone may do, and what the agent tells the
 *  one who asked; a change to the app itself when absent. */
export interface OwnerOnlyWords { rule: string; tell: string }

/** The refusal of a change to the app itself in a turn someone else started:
 *  nothing runs and no card is raised. Shared with app-change-gate.ts. */
export function refuseChangeBySomeoneElse(ctx: ToolCallContext, by: string, change: string, words?: OwnerOnlyWords): PhaseOutcome {
  const rule = words ? `${words.rule} (${change}).` : `A change to the app itself (${change}) is made only when its owner asks for it.`;
  const tell = words?.tell ?? "Tell them this is something only the owner can ask for, from the app or their own account, and continue with the rest of their request.";
  const result = blocked(
    `REFUSED: this turn was started by ${by}, not by the owner of this Local Agent X. ${rule}`,
    { layer: "approval", userHint: USER_HINTS.policy, recovery: `Do not try this another way. ${tell}` },
  );
  return terminate(ctx, { rendered: "model", result, allowed: false });
}

export async function ownServerChangeGate(ctx: ToolCallContext): Promise<PhaseOutcome> {
  const change = await ownServerChange(ctx.tc.name, ctx.args);
  if (!change) return CONTINUE;
  const who = whoAsked(ctx);
  logger.info(`[who-asked] ${change} by ${ctx.tc.name}: ${who.kind} (session ${ctx.sessionId ?? "none"})`);
  if (who.kind === "someone-else") return refuseChangeBySomeoneElse(ctx, who.by, change);
  const reason = appChangeAskReason(who, change);
  if (reason) addAsk(ctx, "unrecorded-starter", reason);
  // A route can start what the tools start: a job, a build, an agent's run.
  askBeforeLooserWork(ctx, [underAppSetting("own server")]);
  return CONTINUE;
}
