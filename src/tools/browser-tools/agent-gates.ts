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
 * 2. Draft and wait, on a web page. Paying is not here: the money gate asks about
 *    it, with one card that also says what else the press would do
 *    (money-press-gate.ts, `besideMoney`). The browser tool's own risk is "read",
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
 * as well (unread-control.ts), but for one in the owner's own app on this machine:
 * there its language is no reason. A control with no name, or one with an English
 * name no pattern here knows, is not recognised: this narrows what an agent does
 * unasked in a signed-in browser, it is not a proof that nothing gets sent.
 * A miss the other way (a search form's "Submit") costs one extra question.
 */
import type { ServerEvent, ToolResult } from "../../types.js";
import type { BrowserObservation } from "../../browser/observation-types.js";
import type { ToolRisk } from "../../autonomy/risk.js";
import { getApprovalManager } from "../../approval-manager.js";
import { decisionRequiresPrompt, getRiskDecision, workOfArgs } from "../../approval-decision.js";
import { boundAgentBrowser, boundAgentReadOnlyTrusted } from "../../session/agent-binding.js";
import { blockedSiteOf, blockedSiteRefusal } from "../../agents/personal-browser.js";
import { isOwnApp } from "../../browser/payment-page.js";
import { rowOfName } from "../../browser/ref-row.js";
import { blocked, declined, needsUser } from "../result-helpers.js";
import { profileAsk, strongestConsent, trustedSiteSettles, type Ask } from "../../tool-execution/standing-asks.js";
import { everyReason, whoAsks } from "../../tool-execution/ask-reasons.js";
import { andList } from "../../tool-execution/ask-texts.js";
import { quotedName, shownName } from "../../tool-execution/card-words.js";
import { cardName, visibleName } from "./card-name.js";
import { parseKeyPress } from "../../browser/key-press.js";
import { COMMIT_KINDS, type CommitKind } from "./commit-names.js";
import { namedInInbox, rememberWaiting, siteNameOf, type Beside } from "./money-ask.js";
import { amongAlike, pageOf } from "../../browser/single-press.js";
import { isUnread, unreadControlOf } from "./unread-control.js";
import { bindYes, bothEnds, controlOfCall, facesOf, lastWords, pressesByKey, NO_READS, pressedControl, type FocusLook, type PressReads, type TextLook } from "./pressed-control.js";
import { isPressed, pressTargetOf } from "./press-target.js";
import type { ControlFacts } from "../../browser/control-facts.js";
import { langsOf, type PageLook, type SelectorLook } from "./unread-button.js";
import type { PageFacts } from "../../browser/page-facts.js";
import { toolCallIdOf, unattendedCall, userGrantOf } from "../../tool-execution/internal-args.js";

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

/** What a key is asked about where the control it presses is not known: sending by
 *  key is how messages go out. */
const SENT_BY_KEY: ReadonlySet<ToolRisk> = new Set(["external-comms", "publish"]);

type Look = () => Promise<Pick<BrowserObservation, "currentRefs">>;
export type AgentLook = () => Promise<Pick<BrowserObservation, "currentRefs" | "page" | "resolveRef">>;
const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const byControl = (name: string): CommitKind | undefined => COMMIT_KINDS.find((kind) => kind.control.test(name));
const byPhrase = (words: string): CommitKind | undefined => COMMIT_KINDS.find((kind) => kind.phrase.test(words));

/** Whether a sentence says something is paid for. */
export const namesPaying = (words: string): boolean => COMMIT_KINDS.some((kind) => kind.risk === "money" && kind.phrase.test(words));

/** Whether the English words a name is recognised by are all of it: "Send" on a
 *  German page is read whole, "Post löschen" is not. */
function readsWhole(name: string): boolean {
  const rest = COMMIT_KINDS.reduce((left, kind) => left.replace(kind.control, " ").replace(new RegExp(kind.phrase, "gi"), " "), visibleName(name));
  return !/\p{L}/u.test(rest);
}

/** The page with a ref it no longer lists standing for the control a click on
 *  that number finds again and presses. */
export function withRecovered(args: Record<string, unknown>, look: AgentLook): PageLook {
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
const commitsOfControl = (control: ControlFacts | undefined): Commit[] =>
  (control ? facesOf(control).flatMap(commitsOfFace) : []).filter((one, n, all) => all.findIndex(({ kind, label }) => kind === one.kind && label === one.label) === n);
function commitsOfFace(control: ControlFacts): Commit[] {
  const name = control?.name.trim() ?? "";
  const kind = byControl(name) ?? byPhrase(`${control?.ids?.id ?? ""} ${control?.ids?.name ?? ""}`.replace(/[_-]+/g, " "));
  const atEnd = control && COMMIT_KINDS.find((each) => lastWords(control, each.control));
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
      return /\.(?:click|submit|requestSubmit)\s*\(/.test(script) ? found(byPhrase(script.replace(/[_-]+/g, " ")) ?? COMMIT_KINDS[COMMIT_KINDS.length - 1], "a control, from page script") : null;
    }
    default: return null;
  }
}

/** Everything this call would do that is asked about: by its words first, then
 *  by the control it presses. */
async function commitsOf(action: string, args: Record<string, unknown>, look: PageLook, reads: PressReads): Promise<Commit[]> {
  if (action === "press") {
    if (!pressesByKey(action, args)) return [];
    const sends = (name: string): Commit[] => { const kind = byControl(name.trim()); return kind && SENT_BY_KEY.has(kind.risk) ? [{ kind, label: name.trim() }] : []; };
    // The control that has the focus says it, or its form's button, as for a click on
    // it. In a field with no such button the page's own names do.
    const focused = await reads.focus?.();
    if (focused && isPressed(focused)) return commitsOfTaken(action, args, focused);
    // In a field Shift+Enter starts a line and Space is typed.
    const { key, modifiers } = parseKeyPress(args.key);
    if (modifiers.includes("shift") || (focused && key === "Space")) return [];
    const listed = (await look()).currentRefs.flatMap((ref) => sends(ref.name)), first = listed.slice(0, 1);
    const names = [...new Set(listed.filter(({ kind }) => kind === first[0].kind).map(({ label }) => label))];
    return first.map(({ kind }) => ({ kind, label: names.slice(0, 3).join(" or ") }));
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
  const byName = action === "click_text" || action === "press" || (args.ref !== undefined && args.ref !== null);
  return commitsOfControl(control).map(({ kind, label }) => ({ kind, label: cardName(label) }))
    // An instruction and a selector go by their words for a form: accepting
    // cookies or applying a filter that way is not asked about.
    // Nor is a form's Enter, too common to ask about.
    .filter(({ kind }) => (byName && action !== "press") || kind.risk !== "network-write");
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

/** The question about one press, as the card and the refusal put it. */
interface CommitAsk { card: string; ask: string; asks: Ask[]; blocked: string; label: string }

/** Whether this agent asks before an action of this kind. */
const asksBefore = (kind: CommitKind, args: Record<string, unknown>, sessionId: string): boolean => decisionRequiresPrompt(getRiskDecision(kind.risk, sessionId, workOfArgs(args)));

/** Of what a call would do, what this agent asks before.
 *  Submitting a form on a site the user trusts it to work on is its job (Apply,
 *  Save, Confirm in the inventory system it enters invoices in), and so is taking
 *  a line back off what it is filling in. Deleting, paying, sending a message and
 *  publishing still ask, there too. */
function stillAsked(commits: Commit[], args: Record<string, unknown>, site: string, sessionId: string): Commit[] {
  const trusted = boundAgentReadOnlyTrusted(sessionId, [site]);
  return commits.map(({ kind, label }) => ({ kind, label: label.slice(0, LABEL_MAX) }))
    .filter(({ kind, label }) => asksBefore(kind, args, sessionId) && !(trusted && (trustedSiteSettles(profileAsk(kind.risk)) || removesALine(label))));
}

const clicks = (action: string): boolean => action === "click" || action === "click_text" || action === "act";
/** What a click presses, and a key on a control that a key presses: in a field it
 *  is typing, and sends the form as the page's own names say. */
const presses = (action: string, control: ControlFacts): boolean => clicks(action) || (action === "press" && isPressed(control));

/** Whether this gate asks before `control` is pressed by this call: for one that
 *  came after the gate looked (browser/single-press.ts `whatChanged`). */
export function commitAsksFor(action: string, args: Record<string, unknown>, control: ControlFacts, pageUrl: string, sessionId: string, page: PageFacts | undefined): boolean {
  if (!boundAgentBrowser(sessionId) || !presses(action, control)) return false;
  if (stillAsked(commitsOfTaken(action, args, control), args, siteNameOf(pageUrl), sessionId).some(({ kind }) => kind.risk !== "money")) return true;
  return !isOwnApp(pageUrl) && COMMIT_KINDS.some((kind) => asksBefore(kind, args, sessionId))
    && action !== "press" && isPressed(control) && !control.leaves && isUnread(control.name, langsOf(control, page)) && !readsWhole(control.name);
}

/** The same for paying, which the money gate asks about. */
export function paysFor(action: string, args: Record<string, unknown>, control: ControlFacts, pageUrl: string, sessionId: string): boolean {
  return !!boundAgentBrowser(sessionId) && presses(action, control) && stillAsked(commitsOfTaken(action, args, control), args, siteNameOf(pageUrl), sessionId).some(({ kind }) => kind.risk === "money");
}

/** What this agent's press would do that it asks before, for the money card:
 *  whether that is paying, what the control is called, and the rest, which the
 *  same card asks for (`Beside`). `control`: the one found at the press. */
export async function besideMoney(
  action: string, args: Record<string, unknown>, pageUrl: string, sessionId: string, look: AgentLook, reads: PressReads, control?: ControlFacts,
): Promise<{ pays: string | null; first: string | null; also: Beside["also"] }> {
  if (!boundAgentBrowser(sessionId)) return { pays: null, first: null, also: undefined };
  const commits = control ? commitsOfTaken(action, args, control) : await commitsOf(action, args, withRecovered(args, look), reads);
  const asked = stillAsked(commits, args, siteNameOf(pageUrl), sessionId);
  const rest = COMMIT_KINDS.filter((kind) => kind.risk !== "money" && asked.some((each) => each.kind === kind));
  const asks = rest.map((kind) => profileAsk(kind.risk));
  return {
    pays: asked.find(({ kind }) => kind.risk === "money")?.label ?? null, first: asked[0]?.label ?? null,
    also: asks.length > 0 ? { asks, says: `It would also ${andList(rest.map((kind) => kind.doing))} there. ${everyReason(asks, whoAsks(sessionId, workOfArgs(args)))}` } : undefined,
  };
}

/** For a control named in English; null when that name asks for nothing. */
async function namedAsk(action: string, args: Record<string, unknown>, site: string, sessionId: string, look: PageLook, reads: PressReads): Promise<CommitAsk | null> {
  const asked = stillAsked(await commitsOf(action, args, look, reads), args, site, sessionId);
  // Paying is the money gate's to ask about: one card.
  // Of two, the graver one is asked about, in the order of COMMIT_KINDS; of one kind, as the call says it.
  const commit = COMMIT_KINDS.filter((kind) => kind.risk !== "money").map((kind) => asked.find((each) => each.kind === kind)).find((each) => each !== undefined);
  if (!commit) return null;
  const asks = [profileAsk(commit.kind.risk)];
  const ask = `Press ${quotedName(commit.label)} on ${site}. This would ${commit.kind.doing} there. ${everyReason(asks, whoAsks(sessionId, workOfArgs(args)))}`;
  return {
    ask, asks, card: `${ask} Approve only if this is what you want done.`, label: commit.label,
    blocked: `pressing ${quotedName(commit.label)} on ${site} would ${commit.kind.doing}, and that waits for the user's yes.`,
  };
}

/** For a control the app cannot read, while the agent must ask before any of the
 *  five kinds. The page's name for it comes last: nothing follows it that it
 *  could pretend to be. */
async function unreadAsk(action: string, args: Record<string, unknown>, site: string, sessionId: string, look: PageLook, find: SelectorLook): Promise<CommitAsk | null> {
  const asked = COMMIT_KINDS.filter((kind) => asksBefore(kind, args, sessionId));
  const press = asked.length > 0 ? await unreadControlOf(action, args, look, find, readsWhole) : null;
  if (!press) return null;
  const label = cardName(press.label) || "a button with no visible name";
  const name = press.named ? `The page names the button ${quotedName(label)}` : `The agent finds the button by ${quotedName(label)}`;
  const card = `Press a button on ${site}. The app cannot read what this button does; it may ${asked.map((kind) => kind.doing).join(", ")}, ` +
    `and this agent asks before it does that. Approve only if you know what it does and want it done. ${name}`;
  return {
    ask: card, card, label, asks: asked.map((kind) => profileAsk(kind.risk)),
    blocked: `the app cannot read what this button on ${site} does, so pressing it waits for the user's yes. ${name}`,
  };
}

/**
 * Ask for a personal agent's press of a committing control, or of one the app
 * cannot read, or let it through:
 * the session is no personal agent's, the control commits nothing, the user
 * set the agent free for that kind of action, or the user already said yes to
 * this call from the inbox. Returns the result to hand back when it may not
 * run now, else null. Not asked when the money gate's card had the yes for this
 * press: that card said this too.
 */
export async function agentCommitGate(
  action: string,
  args: Record<string, unknown>,
  pageUrl: string,
  sessionId: string,
  onEvent: ((e: { type: string; [k: string]: unknown }) => void) | undefined,
  look: AgentLook,
  find: SelectorLook = NO_READS.find,
  take: TextLook = NO_READS.take,
  focus?: FocusLook,
): Promise<ToolResult | null> {
  if (!boundAgentBrowser(sessionId)) return null;
  const site = siteNameOf(pageUrl);
  const page = withRecovered(args, look), reads: PressReads = { find, take, ...(focus ? { focus } : {}) };
  const says = await namedAsk(action, args, site, sessionId, page, reads) ?? (isOwnApp(pageUrl) ? null : await unreadAsk(action, args, site, sessionId, page, find));
  if (!says) return null;
  // The yes is for this control: read before it is asked for, bound when it is given.
  const yes = await bindYes(action, args, page, reads, strongestConsent(says.asks) === "money", { url: pageUrl, label: says.label });
  // The item in the inbox named one control: by now a selector, words or a key may
  // find another. A number of the list is the control's of that name, as far as the
  // list has the name.
  const control = await controlOfCall(action, args, page, reads);
  const byNumber = args.ref !== undefined && args.ref !== null;
  const named = JSON.stringify([pageOf(pageUrl), byNumber ? null : [says.label, control?.name ?? null], control?.wholeName ?? null, control?.mark ?? null, control ? amongAlike(control) : null]);
  const inInbox = namedInInbox("commit", { args, sessionId });
  if (userGrantOf(args, says.asks) !== undefined && (inInbox === undefined || inInbox === named)) { yes(); return null; }
  if (!onEvent || unattendedCall(args)) {
    rememberWaiting("commit", { args, sessionId }, named);
    return needsUser(blocked(
      `BLOCKED: ${says.blocked}`,
      { layer: "browser-agent-commit", browserStatus: "approval-required", recovery: "This run cannot ask the user. Leave everything ready (the draft written, the form filled) and say in your report what is waiting; their Approve in the inbox presses it once." },
    ), says.ask, says.asks);
  }
  const outcome = await getApprovalManager().requestApprovalDetailed({
    toolName: "browser.agent_commit",
    toolCallId: toolCallIdOf(args) ?? `browser-commit-${sessionId}`,
    sessionId,
    context: says.card,
    args: { action, site, control: shownName(says.label) },
    alwaysAsk: true,
    asks: says.asks,
    action: says.ask,
    emit: onEvent as (event: ServerEvent) => void,
  });
  if (outcome.approved) { yes(); return null; }
  return declined(
    `The user did not approve pressing ${quotedName(says.label)} on ${site}; it was not pressed. Do not press it another way. Ask them what they want.`,
    { layer: "browser-agent-commit", browserStatus: "declined" },
  );
}
