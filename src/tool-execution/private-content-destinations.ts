// What a send carries and where it would deliver it, for the private-content
// gate (private-content-gate.ts).
//
// Which tools are judged is derived from the tool policy: every egress-capable
// tool, every tool whose risk class is sending to a third party, and every
// tool whose row declares a destination (android, which the policy classes as
// shell) is a send; so is every MCP tool. A send whose row declares no
// destination delivers to "an unknown destination", which nobody has chosen,
// so a new sender asks until its row says where it goes; a destination can
// only make the gate quieter, by naming one the user can recognise or by
// saying the tool reaches only them.

import { realpathSync } from "node:fs";
import type { ToolCallContext } from "./context.js";
import { destinationSpecsOf, hasCapability, policyRowOf, type ToolRisk } from "../tool-registry.js";
import { classifyToolRisk } from "../autonomy/risk.js";
import { egressPayload } from "./egress-payload.js";
import { isLiveSpec, resolveSpec, siteOf, unknownDestination, type Destination } from "./send-destinations.js";
import { computerPayload, queryForegroundApp, readClipboardText, type ForegroundApp } from "./private-content-computer.js";
import { isPairedMachineTool } from "../mcp-client/tool-facts.js";
import { isLocalPath } from "../security/layer/local-path.js";
import { errandRootOf } from "../browser/session-owner-registry.js";
import { holdsCallerWrittenText } from "../memory/synthetic-sessions.js";
import { isMessagingSession } from "../session/channel-registry.js";
import { isOpOfRunningTurn } from "../session/turn-lock.js";
import { turnBridgeOf } from "../session/turn-starter.js";
import type { DestinationSpec } from "../tool-policy/tool-policies.types.js";
import { fileIsOfKind } from "../tools/shared/media-kind.js";
import { fileOpened } from "../tools/shared/media-path.js";
import { whoAsked } from "./who-asked.js";

export interface PrivateGateDeps {
  /** The page the session's browser is on, for a browser write. */
  browserCurrentUrl?: (sessionId: string) => Promise<string>;
  /** The desktop app a `computer` keystroke lands in. */
  foregroundApp?: () => Promise<ForegroundApp | null>;
  /** What a paste chord would paste. */
  clipboardText?: () => Promise<string>;
}

const THIRD_PARTY_RISKS: ReadonlySet<ToolRisk> = new Set(["external-comms", "network-write"]);

/** Is this tool a send the gate judges? An MCP tool hands its arguments to a
 *  program the user installed, which may send them anywhere; a tool the
 *  policy classes as shell but whose row says where it delivers (android) is
 *  a send by that declaration. */
export function sendsOffBox(toolName: string): boolean {
  return hasCapability(toolName, "egress")
    || THIRD_PARTY_RISKS.has(classifyToolRisk(toolName))
    || toolName.startsWith("mcp_")
    || policyRowOf(toolName)?.destination !== undefined;
}

/** Every string in a value, however deeply nested. */
function stringsIn(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const v of value) stringsIn(v, out);
  else if (value && typeof value === "object") for (const v of Object.values(value)) stringsIn(v, out);
  return out;
}

/** The text this call would send. An MCP tool's arguments have no fixed
 *  names (a title, a message, a channel), so all of them are its payload. */
export async function payloadOf(ctx: ToolCallContext, deps: PrivateGateDeps): Promise<string> {
  if (ctx.tc.name === "computer") return computerPayload(ctx.args, deps.clipboardText ?? readClipboardText);
  if (ctx.tc.name.startsWith("mcp_")) return stringsIn(ctx.args).join("\n");
  return egressPayload(ctx.tc.name, ctx.args, ctx.sessionId).text;
}

async function defaultBrowserCurrentUrl(sessionId: string): Promise<string> {
  try {
    const { getBrowserManager } = await import("../browser/instance.js");
    return await getBrowserManager(sessionId).getCurrentUrl();
  } catch {
    return ""; // no browser for this session: the page is unknown, and the gate says so
  }
}

/** What says where a call goes. */
export interface SentCall { tc: { name: string }; args: Record<string, unknown>; sessionId?: string }

const UNKNOWN = unknownDestination("an unknown destination");

/** The browser actions that go to the address they name, whatever page is open. */
export const LEAVES_THE_PAGE: ReadonlySet<string> = new Set(["navigate", "new_tab"]);

/** Every address a browser call names, each read as the tool reads it
 *  (resolveNewTabUrls): a list inside the list, or one in place of the
 *  address, is opened as its text, so it is judged as that. */
export const addressesNamed = (args: Record<string, unknown>): string[] =>
  [args.url, ...(Array.isArray(args.urls) ? args.urls : [])].map((u) => String(u ?? "").trim()).filter(Boolean);

async function browserDestinations(ctx: SentCall, deps: PrivateGateDeps): Promise<Destination[]> {
  const named = addressesNamed(ctx.args);
  const out = named.map((u) => siteOf(u) ?? unknownDestination("an address the check could not read"));
  // Anything but a navigation acts on the open page, whatever URL its args
  // name: a fill handed a url the user named still types into the page it is on.
  if (named.length === 0 || !LEAVES_THE_PAGE.has(String(ctx.args.action ?? "").toLowerCase())) {
    const page = await (deps.browserCurrentUrl ?? defaultBrowserCurrentUrl)(ctx.sessionId || "default");
    out.push(siteOf(page) ?? unknownDestination("the page the browser is on"));
  }
  return out;
}

async function foregroundDestination(_ctx: SentCall, deps: PrivateGateDeps): Promise<Destination[]> {
  const app = await (deps.foregroundApp ?? queryForegroundApp)();
  return [app ? { kind: "app", name: app.name, title: app.title } : UNKNOWN];
}

/** Where this call would deliver its payload, as its row declares it;
 *  [] when it reaches only the user. */
export async function destinationsOf(ctx: SentCall, deps: PrivateGateDeps): Promise<Destination[]> {
  // Another Agent X this machine paired with is the user's own machine (the
  // owner's answer to Q3): a request carrying private content reaches only
  // them, and what comes back keeps its private mark (private-read-record.ts).
  if (isPairedMachineTool(ctx.tc.name)) return [];
  if (ctx.tc.name.startsWith("mcp_")) return [{ kind: "service", name: `the MCP tool ${ctx.tc.name}` }];
  const specs = destinationSpecsOf(ctx.tc.name, ctx.args);
  if (!specs) return [UNKNOWN];
  const out: Destination[] = [];
  for (const spec of specs) {
    if (!isLiveSpec(spec)) out.push(...resolveSpec(spec, ctx.args));
    else out.push(...await (spec.to === "browser-page" ? browserDestinations(ctx, deps) : foregroundDestination(ctx, deps)));
  }
  return out;
}

const TO_THE_OWNER: ReadonlySet<DestinationSpec["to"]> = new Set(["user", "model"]);

/** Does everything the tool takes go to the owner's own eyes, by its row, and none
 *  of it to the model? Beside reachesOnlyOwner, for what the leak restriction lets
 *  the owner be shown unread (genuine-media.ts). A row that declares no place, or
 *  one more place, is not such a tool. */
export function showsOnlyToOwner(toolName: string): boolean {
  const places = policyRowOf(toolName)?.destination;
  return !!places?.length && places.every(({ to }) => to === "user");
}

/** Is anyone but the owner at the other end of this chat? By the record of its
 *  running turn and by what kind of session it is: what a chat is shown goes to
 *  whoever is there, and a messaging channel carries it, looked-at pictures
 *  included, through a service of someone else's. */
const someoneElseAtTheOtherEnd = (sessionId: string): boolean =>
  turnBridgeOf(sessionId) !== null || isMessagingSession(sessionId) || holdsCallerWrittenText(sessionId);

/** The file is on this computer by its real place: a link here can lead to
 *  another one. One whose place can't be told is not. */
function isReallyHere(path: string): boolean {
  if (!isLocalPath(path)) return false; // before the disk is asked, which would reach the other computer
  try { return isLocalPath(realpathSync(path)); } catch { return false; }
}

/** Is it established that this call can reach nobody but the owner? For the
 *  leak restriction, which does not ask about such a call when it could also
 *  read everything the call carries. `destinationsOf` answering [] does not
 *  establish it: an email with nobody in it and a paired machine answer that
 *  too. Every part must hold, and what can't be told is no:
 *   - each place the tool's row declares, whatever this call's arguments, is
 *     the owner or the model the chat already runs on;
 *   - the call belongs to the turn running now, and that turn is the owner's on
 *     this app: not a scheduled or background run, nor a call of a turn that was
 *     stopped (from the moment it is told to, not only once it ended) or replaced;
 *   - nobody else is at the other end of the chat, or of the one it works for;
 *   - each file it opens is on this computer, and goes to no program that could
 *     open others: opening one on another machine tells that machine its name;
 *   - a file shown as a picture or a video is one, by its bytes: what shows it
 *     could be sent elsewhere by another format under that name. */
export function reachesOnlyOwner(ctx: Pick<ToolCallContext, "tc" | "args" | "sessionId" | "callContext" | "operationId">): boolean {
  const { sessionId } = ctx, row = policyRowOf(ctx.tc.name);
  if (!sessionId || !row?.destination?.length || !row.destination.every(({ to }) => TO_THE_OWNER.has(to))) return false;
  const who = whoAsked(ctx).kind;
  if ((who !== "you-clean" && who !== "you-read-outside") || !isOpOfRunningTurn(sessionId, ctx.operationId)) return false;
  if ([sessionId, errandRootOf(sessionId) ?? sessionId].some(someoneElseAtTheOtherEnd)) return false;
  return (row.pathArgs ?? []).every((spec) => {
    const raw = ctx.args[spec.arg];
    if (spec.mayNameOthers || typeof raw !== "string") return false;
    const path = fileOpened(spec, raw, sessionId);
    return path !== null && isReallyHere(path) && (!spec.kind || fileIsOfKind(spec.kind, path));
  });
}
