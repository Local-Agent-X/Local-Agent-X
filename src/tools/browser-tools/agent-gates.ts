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
 * What rule 2 reads is the control's name: its label for a click by ref, the
 * text of a click_text or an `act`, a selector, page script, and for Enter the
 * controls on the page. A control with no name, or one named something no
 * pattern here knows, is not recognised: this narrows what an agent does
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
import { rowOfName } from "../../browser/ref-row.js";
import { blocked, declined, needsUser } from "../result-helpers.js";
import { profileAsk, trustedSiteSettles } from "../../tool-execution/standing-asks.js";
import { everyReason, whoAsks } from "../../tool-execution/ask-reasons.js";
import { toolCallIdOf, unattendedCall, userGrantOf } from "../../tool-execution/internal-args.js";
import { shownName, quotedName } from "../../tool-execution/card-words.js";
import { siteNameOf } from "./money-ask.js";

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
  /** What the press would do: "… would <doing> on <site>". */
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
const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const byControl = (name: string): CommitKind | undefined => KINDS.find((kind) => kind.control.test(name));
const byPhrase = (words: string): CommitKind | undefined => KINDS.find((kind) => kind.phrase.test(words));

/** Whether a sentence says something is paid for. */
export const namesPaying = (words: string): boolean => KINDS.some((kind) => kind.risk === "money" && kind.phrase.test(words));

/** What the control this call presses is called, or "". */
export async function calledControl(action: string, args: Record<string, unknown>, look: Look): Promise<string> {
  if (action === "click_text") return text(args.text).slice(0, 80);
  if (action !== "click" || args.ref === undefined || args.ref === null) return "";
  return ((await look()).currentRefs.find((r) => r.id === Number(args.ref))?.name ?? "").trim().slice(0, 80);
}

/** The committing control this call would press: its kind and its name. */
export async function commitControlOf(action: string, args: Record<string, unknown>, look: Look): Promise<{ kind: CommitKind; label: string } | null> {
  const found = (kind: CommitKind | undefined, label: string) => (kind ? { kind, label: label.slice(0, 80) } : null);
  switch (action) {
    case "click": {
      if (args.ref !== undefined && args.ref !== null) {
        const ref = (await look()).currentRefs.find((r) => r.id === Number(args.ref));
        const name = ref?.name.trim() ?? "";
        return found(byControl(name) ?? byPhrase(`${ref?.ids?.id ?? ""} ${ref?.ids?.name ?? ""}`.replace(/[_-]+/g, " ")), name || "an unnamed control");
      }
      const selector = text(args.selector);
      return found(byPhrase(selector.replace(/[_-]+/g, " ")), selector);
    }
    case "click_text": return found(byControl(text(args.text)) ?? byPhrase(text(args.text)), text(args.text));
    case "act": return found(byPhrase(text(args.text) || text(args.value)), text(args.text) || text(args.value));
    case "evaluate": {
      const script = text(args.script);
      return /\.(?:click|submit|requestSubmit)\s*\(/.test(script) ? found(byPhrase(script.replace(/[_-]+/g, " ")) ?? KINDS[KINDS.length - 1], "a control, from page script") : null;
    }
    case "press": {
      if (!ACTIVATION_KEY.test(text(args.key))) return null;
      for (const ref of (await look()).currentRefs) {
        const kind = byControl(ref.name.trim());
        if (kind && SENT_BY_KEY.has(kind.risk)) return found(kind, ref.name.trim());
      }
      return null;
    }
    default: return null;
  }
}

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

/**
 * Ask for a personal agent's press of a committing control, or let it through:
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
  look: Look,
): Promise<ToolResult | null> {
  if (!boundAgentBrowser(sessionId)) return null;
  const commit = await commitControlOf(action, args, look);
  // Paying is the money gate's to ask about (money-press-gate.ts): one card.
  if (!commit || commit.kind.risk === "money" || !decisionRequiresPrompt(getRiskDecision(commit.kind.risk, sessionId, workOfArgs(args)))) return null;
  const asks = [profileAsk(commit.kind.risk)];
  if (userGrantOf(args, asks) !== undefined) return null;
  const site = siteNameOf(pageUrl);
  // Submitting a form on a site the user trusts this agent to work on is its
  // job (Apply, Save, Confirm in the inventory system it enters invoices in),
  // and so is taking a line back off what it is filling in.
  // Deleting, paying, sending a message and publishing still ask, there too.
  if ((asks.every(trustedSiteSettles) || removesALine(commit.label)) && boundAgentReadOnlyTrusted(sessionId, [site])) return null;
  const ask = `Press ${quotedName(commit.label)} on ${site}. This would ${commit.kind.doing} there. ${everyReason(asks, whoAsks(sessionId, workOfArgs(args)))}`;
  if (!onEvent || unattendedCall(args)) {
    return needsUser(blocked(
      `BLOCKED: pressing ${quotedName(commit.label)} on ${site} would ${commit.kind.doing}, and that waits for the user's yes.`,
      { layer: "browser-agent-commit", browserStatus: "approval-required", recovery: "This run cannot ask the user. Leave everything ready (the draft written, the form filled) and say in your report what is waiting; their Approve in the inbox presses it once." },
    ), ask, asks);
  }
  const outcome = await getApprovalManager().requestApprovalDetailed({
    toolName: "browser.agent_commit",
    toolCallId: toolCallIdOf(args) ?? `browser-commit-${sessionId}`,
    sessionId,
    context: `${ask} Approve only if this is what you want done.`,
    args: { action, site, control: shownName(commit.label) },
    alwaysAsk: true,
    asks,
    action: ask,
    emit: onEvent as (event: ServerEvent) => void,
  });
  if (outcome.approved) return null;
  return declined(
    `The user did not approve pressing ${quotedName(commit.label)} on ${site}; it was not pressed. Do not press it another way. Ask them what they want.`,
    { layer: "browser-agent-commit", browserStatus: "declined" },
  );
}
