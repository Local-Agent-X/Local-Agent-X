/**
 * The browser tool's rules for a personal agent's session (its chat or one of
 * its runs; session/agent-binding.ts). Every other session passes through
 * here untouched.
 *
 * 1. A site the user took away from the agent (agents/personal-browser.ts,
 *    on the shared sign-ins): the agent may not act on or read a page of it.
 *    Opening it by address is refused before this, where its tools are
 *    fenced; this covers landing on it another way (a link, a redirect).
 *
 * 2. Draft and wait, on a web page. The browser tool's own risk is "read",
 *    which every agent may do on its own, but pressing Send in a mail site is
 *    not a read. A press of a control that sends, publishes, deletes, pays or
 *    submits is judged as that kind of action by the agent's approval rules
 *    (approval-decision.ts): it waits for the user's yes unless they set the
 *    agent free for that kind. In a run with nobody to ask it waits in the
 *    inbox, like any other draft.
 *
 * What rule 2 reads is the control's name, for a click by ref, by text, by
 * selector and for an `act` (the control is found as the press finds it,
 * pressed-control.ts), the words of the call itself, page script, and for Enter
 * the controls on the page. Those names are English. A click on a control whose
 * name the app cannot read whole may do any of the five, so it is asked about
 * as well (unread-control.ts). A control with no name, or one with an English
 * name no pattern here knows, is not recognised: this narrows what an agent does
 * unasked in a signed-in browser, it is not a proof that nothing gets sent.
 * A miss the other way (a search form's "Submit") costs one extra question.
 */
import type { ServerEvent, ToolResult } from "../../types.js";
import type { BrowserObservation } from "../../browser/observation-types.js";
import type { ToolRisk } from "../../autonomy/risk.js";
import { getApprovalManager } from "../../approval-manager.js";
import { decisionRequiresPrompt, getRiskDecision } from "../../approval-decision.js";
import { boundAgentBrowser, boundAgentReadOnlyTrusted } from "../../session/agent-binding.js";
import { blockedSiteOf, blockedSiteRefusal } from "../../agents/personal-browser.js";
import { rowOfName } from "../../browser/ref-row.js";
import { blocked, declined, needsUser } from "../result-helpers.js";
import { cardName, visibleName } from "./card-name.js";
import { isUnread, unreadControlOf } from "./unread-control.js";
import { bindYes, bothEnds, lastWords, NO_READS, pressedControl, type PressReads, type TextLook } from "./pressed-control.js";
import { isPressed, pressTargetOf } from "./press-target.js";
import type { ControlFacts } from "../../browser/control-facts.js";
import { langsOf, type PageLook, type SelectorLook } from "./unread-button.js";
import type { PageFacts } from "../../browser/page-facts.js";
import { toolCallIdOf, unattendedCall, userGrantOf } from "../../tool-execution/internal-args.js";
import { consentOfRisk } from "../../autonomy/agent-in-command.js";

/** What an agent may still do while it stands on a page of a blocked site: leave. */
const LEAVING = new Set(["navigate", "new_tab", "switch_tab", "close_tab", "close", "tabs", "history", "bookmarks"]);

/** The refusal for acting on a page of a site the user took away from this
 *  session's agent; null for every other session and every other page. */
export function blockedSiteBlock(action: string, pageUrl: string, sessionId: string): ToolResult | null {
  if (LEAVING.has(action)) return null;
  return blockedSiteResult(pageUrl, sessionId);
}

/** The same, for what an action returned: a click or a redirect that landed on
 *  a blocked site hands back the refusal, never the page. */
export function blockedSiteResult(pageUrl: string, sessionId: string): ToolResult | null {
  const browser = boundAgentBrowser(sessionId);
  const site = browser ? blockedSiteOf(browser, pageUrl) : undefined;
  if (!site) return null;
  return blocked(`BLOCKED: this page is on ${site}, and ${blockedSiteRefusal(site)}`, {
    layer: "browser-agent-site", browserStatus: "blocked",
    recovery: "Leave the page (navigate somewhere else, or close the tab).",
  });
}

interface CommitKind {
  risk: ToolRisk;
  /** "… would <doing> on <site>". */
  doing: string;
  /** A control's own name. */
  control: RegExp;
  /** The same inside a sentence, a selector or script. */
  phrase: RegExp;
}

// Order matters where a name fits two: "Delete and send report" is a delete.
const KINDS: readonly CommitKind[] = [
  { risk: "destructive", doing: "delete something",
    control: /^(?:delete|remove|discard|erase|trash|unsubscribe|deactivate|cancel (?:my |your |the )?(?:subscription|membership|order|booking|reservation|account)|close (?:my |your )?account)\b/i,
    phrase: /\b(?:delete|remove|discard|erase|unsubscribe|deactivate)\b/i },
  { risk: "money", doing: "pay",
    control: /^(?:pay|buy|purchase|checkout|check out|donate|transfer|subscribe|book now|reserve|place (?:your |my |the )?(?:order|bid))\b/i,
    phrase: /\b(?:pay|buy|purchase|check ?out|donate)\b/i },
  { risk: "external-comms", doing: "send a message",
    control: /^(?:send(?! feedback)|reply|forward|invite)\b/i,
    phrase: /\b(?:send(?! feedback)|reply|forward|invite)\b/i },
  { risk: "publish", doing: "publish",
    control: /^(?:post|publish|tweet|comment|go live)\b/i,
    phrase: /\b(?:post|publish|tweet)\b/i },
  { risk: "network-write", doing: "submit a form",
    control: /^(?:submit|confirm|sign up|register|accept|approve|apply|agree)\b/i,
    phrase: /\b(?:submit|confirm|sign up|register)\b/i },
];

/** The keys that press a focused button or send what is typed. */
const ACTIVATION_KEY = /^(?:(?:control|ctrl|meta|cmd|command)\+)?(?:enter|return)$|^(?:space| )$/i;
/** Sending by key is how messages go out; a form's Enter is too common to ask about. */
const SENT_BY_KEY: ReadonlySet<ToolRisk> = new Set(["external-comms", "publish"]);

type Look = () => Promise<Pick<BrowserObservation, "currentRefs">>;
type AgentLook = () => Promise<Pick<BrowserObservation, "currentRefs" | "page" | "resolveRef">>;
const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const byControl = (name: string): CommitKind | undefined => KINDS.find((kind) => kind.control.test(name));
const byPhrase = (words: string): CommitKind | undefined => KINDS.find((kind) => kind.phrase.test(words));

/** Whether the English words a name is recognised by are all of it: "Send" on a
 *  German page is read whole, "Post löschen" is not. */
function readsWhole(name: string): boolean {
  const rest = KINDS.reduce((left, kind) => left.replace(kind.control, " ").replace(new RegExp(kind.phrase, "gi"), " "), visibleName(name));
  return !/\p{L}/u.test(rest);
}

/** The page with a ref it no longer lists standing for the control a click on
 *  that number finds again and presses. */
function withRecovered(args: Record<string, unknown>, look: AgentLook): PageLook {
  if (args.ref === undefined || args.ref === null) return look;
  return async () => {
    const seen = await look();
    const id = Number(args.ref);
    const now = seen.currentRefs.some((r) => r.id === id) ? undefined : seen.resolveRef?.(id);
    return now ? { ...seen, currentRefs: [...seen.currentRefs, { ...now, id }] } : seen;
  };
}

type Commit = { kind: CommitKind; label: string };

/** What a control by its own name and identifiers does. Of a name the list cut,
 *  the end is read as well (pressed-control.ts). */
function commitsOfControl(control: ControlFacts | undefined): Commit[] {
  const name = control?.name.trim() ?? "";
  const kind = byControl(name) ?? byPhrase(`${control?.ids?.id ?? ""} ${control?.ids?.name ?? ""}`.replace(/[_-]+/g, " "));
  const atEnd = control && KINDS.find((each) => lastWords(control, each.control));
  return [...(kind ? [{ kind, label: name || "an unnamed control" }] : []), ...(atEnd ? [{ kind: atEnd, label: bothEnds(control.wholeName!) }] : [])];
}

/** What the agent's own words, its selector or its script say this call does. */
function commitOfWords(action: string, args: Record<string, unknown>): Commit | null {
  const found = (kind: CommitKind | undefined, label: string) => (kind ? { kind, label } : null);
  switch (action) {
    case "click": return found(byPhrase(text(args.selector).replace(/[_-]+/g, " ")), text(args.selector));
    case "click_text": return found(byControl(text(args.text)) ?? byPhrase(text(args.text)), text(args.text));
    case "act": return found(byPhrase(text(args.text) || text(args.value)), text(args.text) || text(args.value));
    case "evaluate": {
      const script = text(args.script);
      return /\.(?:click|submit|requestSubmit)\s*\(/.test(script) ? found(byPhrase(script.replace(/[_-]+/g, " ")) ?? KINDS[KINDS.length - 1], "a control, from page script") : null;
    }
    default: return null;
  }
}

/** Everything this call would do that is asked about: by its words first, then
 *  by the control it presses. */
async function commitsOf(action: string, args: Record<string, unknown>, look: PageLook, reads: PressReads): Promise<Commit[]> {
  if (action === "press") {
    if (!ACTIVATION_KEY.test(text(args.key))) return [];
    for (const ref of (await look()).currentRefs) {
      const kind = byControl(ref.name.trim());
      if (kind && SENT_BY_KEY.has(kind.risk)) return [{ kind, label: ref.name.trim() }];
    }
    return [];
  }
  if (action === "click" && args.ref !== undefined && args.ref !== null) {
    return commitsOfControl((await look()).currentRefs.find((r) => r.id === Number(args.ref)));
  }
  const said = commitOfWords(action, args);
  const target = action === "click" || action === "click_text" || action === "act" ? pressTargetOf(action, args) : null;
  const control = target ? await pressedControl(target, look, reads) : null;
  return [...(said ? [said] : []), ...(control ? commitsOfTaken(action, args, control) : [])];
}

/** The same of a control that a call takes, found or about to be pressed. */
function commitsOfTaken(action: string, args: Record<string, unknown>, control: ControlFacts): Commit[] {
  const byName = action === "click_text" || (args.ref !== undefined && args.ref !== null);
  return commitsOfControl(control).map(({ kind, label }) => ({ kind, label: cardName(label) }))
    // An instruction and a selector go by their words for a form: accepting
    // cookies or applying a filter that way is not asked about.
    .filter(({ kind }) => byName || kind.risk !== "network-write");
}

/** The committing control this call would press: its kind and its name. */
export async function commitControlOf(action: string, args: Record<string, unknown>, look: Look, reads: PressReads = NO_READS): Promise<Commit | null> {
  const first = (await commitsOf(action, args, look as PageLook, reads))[0];
  return first ? { ...first, label: first.label.slice(0, LABEL_MAX) } : null;
}
const LABEL_MAX = 80;

/**
 * A row's own "remove" control: an icon the snapshot named by the row it sits
 * in ("remove variant (minus circle) · PROTEIN SYNTHESIS PEACH MANGO",
 * browser/ref-row.ts). It takes one line off a list being filled in, the way a
 * minus takes back a plus; the user called asking for it "trolling" when Invo
 * had to undo a variant it added by mistake (2026-11-30). A control named
 * delete, trash or erase, and a page-level Remove with no row, are deletes and
 * still ask.
 */
export function removesALine(label: string): boolean {
  return /^(?:remove|minus)\b/i.test(label) && rowOfName(label) !== "";
}

function siteOf(url: string): string {
  try { return new URL(url).hostname.replace(/^www\./, "") || "this site"; } catch { return "this site"; }
}

/** The question about one press, as the card and the refusal put it. */
interface CommitAsk { card: string; ask: string; blocked: string; label: string; consent: ReturnType<typeof consentOfRisk> }

/** Of what a call would do, what this agent asks before.
 *  Submitting a form on a site the user trusts it to work on is its job (Apply,
 *  Save, Confirm in the inventory system it enters invoices in), and so is taking
 *  a line back off what it is filling in. Deleting, paying, sending a message and
 *  publishing still ask, there too. */
function stillAsked(commits: Commit[], site: string, sessionId: string): Commit[] {
  const trusted = boundAgentReadOnlyTrusted(sessionId, [site]);
  return commits.map(({ kind, label }) => ({ kind, label: label.slice(0, LABEL_MAX) }))
    .filter(({ kind, label }) => decisionRequiresPrompt(getRiskDecision(kind.risk, sessionId)) && !(trusted && (kind.risk === "network-write" || removesALine(label))));
}

/** Whether this gate asks before `control` is pressed by this call: for one that
 *  came after the gate looked (browser/single-press.ts `checkTaken`). */
export function commitAsksFor(action: string, args: Record<string, unknown>, control: ControlFacts, pageUrl: string, sessionId: string, page: PageFacts | undefined): boolean {
  if (!boundAgentBrowser(sessionId) || (action !== "click" && action !== "click_text" && action !== "act")) return false;
  if (stillAsked(commitsOfTaken(action, args, control), siteOf(pageUrl), sessionId).length > 0) return true;
  return KINDS.some((kind) => decisionRequiresPrompt(getRiskDecision(kind.risk, sessionId)))
    && isPressed(control) && !control.leaves && isUnread(control.name, langsOf(control, page)) && !readsWhole(control.name);
}

/** For a control named in English; null when that name asks for nothing. */
async function namedAsk(action: string, args: Record<string, unknown>, site: string, sessionId: string, look: PageLook, reads: PressReads): Promise<CommitAsk | null> {
  const asked = stillAsked(await commitsOf(action, args, look, reads), site, sessionId);
  // Of two, the graver one is asked about, in the order of KINDS; of one kind, as the call says it.
  const commit = KINDS.map((kind) => asked.find((each) => each.kind === kind)).find((each) => each !== undefined);
  if (!commit) return null;
  const ask = `Press "${commit.label}" on ${site}. This would ${commit.kind.doing} there, and this agent asks before it does that.`;
  return {
    ask, card: `${ask} Approve only if this is what you want done.`, label: commit.label, consent: consentOfRisk(commit.kind.risk),
    blocked: `pressing "${commit.label}" on ${site} would ${commit.kind.doing}, and that waits for the user's yes.`,
  };
}

/** For a control the app cannot read, while the agent must ask before any of the
 *  five kinds. The page's name for it comes last: nothing follows it that it
 *  could pretend to be. */
async function unreadAsk(action: string, args: Record<string, unknown>, site: string, sessionId: string, look: PageLook, find: SelectorLook): Promise<CommitAsk | null> {
  const asked = KINDS.filter((kind) => decisionRequiresPrompt(getRiskDecision(kind.risk, sessionId)));
  const press = asked.length > 0 ? await unreadControlOf(action, args, look, find, readsWhole) : null;
  if (!press) return null;
  const label = cardName(press.label) || "a button with no visible name";
  const name = press.named ? `The page names the button "${label}"` : `The agent finds the button by "${label}"`;
  const card = `Press a button on ${site}. The app cannot read what this button does; it may ${asked.map((kind) => kind.doing).join(", ")}, ` +
    `and this agent asks before it does that. Approve only if you know what it does and want it done. ${name}`;
  return {
    ask: card, card, label, consent: asked.some((kind) => kind.risk === "money") ? "money" : "action",
    blocked: `the app cannot read what this button on ${site} does, so pressing it waits for the user's yes. ${name}`,
  };
}

/**
 * Ask for a personal agent's press of a committing control, or of one the app
 * cannot read, or let it through:
 * the session is no personal agent's, the control commits nothing, the user
 * set the agent free for that kind of action, or the user already said yes to
 * this call from the inbox. Returns the result to hand back when it may not
 * run now, else null.
 */
export async function agentCommitGate(
  action: string,
  args: Record<string, unknown>,
  pageUrl: string,
  sessionId: string,
  onEvent: ((e: { type: string; [k: string]: unknown }) => void) | undefined,
  look: AgentLook,
  find: SelectorLook = NO_READS.find,
  /** The order card just had a yes for this very button: not asked again about a
   *  name the app cannot read. A kind it reads in English is asked as ever. */
  unreadAllowed = false,
  take: TextLook = NO_READS.take,
): Promise<ToolResult | null> {
  if (!boundAgentBrowser(sessionId)) return null;
  const site = siteOf(pageUrl);
  const page = withRecovered(args, look);
  if (userGrantOf(args) !== undefined) {
    (await bindYes(action, args, page, { find, take }))();
    return null;
  }
  const says = await namedAsk(action, args, site, sessionId, page, { find, take }) ?? (unreadAllowed ? null : await unreadAsk(action, args, site, sessionId, page, find));
  if (!says) return null;
  if (!onEvent || unattendedCall(args)) {
    return needsUser(blocked(
      `BLOCKED: ${says.blocked}`,
      { layer: "browser-agent-commit", browserStatus: "approval-required", recovery: "This run cannot ask the user. Leave everything ready (the draft written, the form filled) and say in your report what is waiting; their Approve in the inbox presses it once." },
    ), says.ask);
  }
  // The yes is for this control: read before it is asked for, bound when it is given.
  const yes = await bindYes(action, args, page, { find, take });
  const outcome = await getApprovalManager().requestApprovalDetailed({
    toolName: "browser.agent_commit",
    toolCallId: toolCallIdOf(args) ?? `browser-commit-${sessionId}`,
    sessionId,
    context: says.card,
    args: { action, site, control: says.label },
    alwaysAsk: true,
    consent: says.consent,
    emit: onEvent as (event: ServerEvent) => void,
  });
  if (outcome.approved) { yes(); return null; }
  return declined(
    `The user did not approve pressing "${says.label}" on ${site}; it was not pressed. Do not press it another way. Ask them what they want.`,
    { layer: "browser-agent-commit", browserStatus: "declined" },
  );
}
