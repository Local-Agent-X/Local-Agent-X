/**
 * What a button on a web page is called when pressing it sends, publishes,
 * deletes, pays or submits: all a personal agent's gate has to go by
 * (agent-gates.ts), and what the settings say it goes by
 * (autonomy/asking-rules-text.ts). These are English names. A button called
 * something else in English is pressed without asking, one whose name the app
 * cannot read asks (unread-control.ts), and the texts say both; paying alone
 * is judged by the page instead (money-press-gate.ts). Imports nothing at run
 * time: the texts are read far from any browser.
 */
import type { ToolRisk } from "../../autonomy/risk.js";

export interface CommitKind {
  risk: ToolRisk;
  /** What the press would do: "… would <doing> on <site>". */
  doing: string;
  /** Names the texts give as examples; each is one `control` knows. */
  called: readonly string[];
  /** A control's own name. */
  control: RegExp;
  /** The same inside a sentence, a selector or script. */
  phrase: RegExp;
}

/** Ordinary names no kind knows: examples of what is pressed unasked. */
export const PRESSED_UNASKED = ["Save", "Create", "Update", "Share"] as const;

// Order matters where a name fits two: "Delete and send report" is a delete.
export const COMMIT_KINDS: readonly CommitKind[] = [
  { risk: "destructive", doing: "delete something", called: ["Delete", "Remove"],
    control: /^(?:delete|remove|discard|erase|trash|unsubscribe|deactivate|cancel (?:my |your |the )?(?:subscription|membership|order|booking|reservation|account)|close (?:my |your )?account)\b/i,
    phrase: /\b(?:delete|remove|discard|erase|unsubscribe|deactivate)\b/i },
  { risk: "money", doing: "pay", called: ["Pay", "Buy"],
    control: /^(?:pay|buy|purchase|checkout|check out|donate|transfer|subscribe|book now|reserve|place (?:your |my |the )?(?:order|bid))\b/i,
    phrase: /\b(?:pay|buy|purchase|check ?out|donate)\b/i },
  { risk: "external-comms", doing: "send a message", called: ["Send", "Reply"],
    control: /^(?:send(?! feedback)|reply|forward|invite)\b/i,
    phrase: /\b(?:send(?! feedback)|reply|forward|invite)\b/i },
  { risk: "publish", doing: "publish", called: ["Post", "Publish"],
    control: /^(?:post|publish|tweet|comment|go live)\b/i,
    phrase: /\b(?:post|publish|tweet)\b/i },
  { risk: "network-write", doing: "submit a form", called: ["Submit", "Confirm"],
    control: /^(?:submit|confirm|sign up|register|accept|approve|apply|agree)\b/i,
    phrase: /\b(?:submit|confirm|sign up|register)\b/i },
];
