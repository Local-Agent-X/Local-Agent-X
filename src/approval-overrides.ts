/**
 * Every place that asks for approval REGARDLESS of the user's autonomy profile,
 * and why the profile does not govern it.
 *
 * The profile table (autonomy/profiles.ts) is how the user says how much they
 * want to be asked. `alwaysAsk: true` overrides that answer. The override is
 * sometimes right and sometimes a bug, and nothing distinguished the two: the
 * browser's sensitive-page gate carried one for months, so a profile set to
 * never ask still raised a card on every cloud-console click and the user had
 * no way to turn it off (live 2026-09-16). It looked exactly like the three
 * legitimate ones below.
 *
 * The line: an override is legitimate only when the prompt protects the USER'S
 * OWN MANDATE — a setting they own, a standing instruction they gave, a
 * quarantine they asked for. It is NOT legitimate for "this action feels risky
 * to the harness"; that judgment is what the profile already encodes, keyed by
 * risk tier.
 *
 * approval-overrides.contract.test.ts scans the source for `alwaysAsk: true`
 * and fails on any site missing here — so the next override is a decision
 * someone writes down, not one that slips in.
 */

export interface AlwaysAskSite {
  /** Source file, relative to src/. */
  file: string;
  /** What is being protected. */
  what: string;
  /** Why the user's profile does not get to waive this. */
  why: string;
}

export const ALWAYS_ASK_SITES: readonly AlwaysAskSite[] = [
  {
    file: "secret-destination-gate.ts",
    what: "the first use of a vault secret at a destination it is not yet approved for — a browser fill on another page of its site, an http_request or connector to a new host, an SMTP/IMAP host at email setup",
    why: "Where a stored secret may be sent is the user's own rule, kept per secret in the vault (approvedDestinations, ADR 0005). It was a hard Settings approval before the in-chat card existed; a permissive profile auto-approving it would let a key be posted to any host a page or an email named, or a login filled on any page of a big shared site (sites.google.com under google.com), with no one asked.",
  },
  {
    file: "agents/personal-change-tool.ts",
    what: "the main chat changing one of the user's personal agents (agent_change): its capabilities, jobs (resuming a paused one included), instructions or picture, one card naming every change",
    why: "What a personal agent may hold is the owner's call (2026-11-28 ruling: access is user-only). The main chat may carry a request to change an agent, never grant it: a permissive profile or a remembered grant waiving the card would let one model turn widen another agent's tools, or give one a shell, with no one choosing it.",
  },
  {
    file: "agents/personal-new-tool.ts",
    what: "the main chat making a personal agent the user described (agent_new): one card naming it, its job, its schedule and every capability",
    why: "Same ruling as agent_change: what a personal agent may hold, and that it runs on a schedule on its own, is the owner's call. The chat proposes the agent; a permissive profile or remembered grant waiving the card would let one model turn stand up an agent with a shell that runs every hour, with no one choosing it.",
  },
  {
    file: "tool-execution/protected-setting-gate.ts",
    what: "changing a user-owned security setting",
    why: "The setting IS the user's answer about what the agent may do. Letting a permissive profile auto-approve edits to it would let the agent widen its own permissions — the profile cannot be the thing that waives control over the profile.",
  },
  {
    file: "tools/plan-tools.ts",
    what: "exit_plan_mode — ending enforced plan mode",
    why: "Plan mode is a standing instruction the user switched on. Only the user ends it; a cached grant or a permissive profile must never end their mandate for them.",
  },
  {
    file: "tools/browser-tools/gates.ts",
    what: "releasing a quarantined browser download into the workspace",
    why: "The quarantine is the user's own boundary between 'the agent fetched a file' and 'that file is loose in my workspace'. One explicit yes per file, per release.",
  },
  {
    file: "tools/browser-tools/money-ask.ts",
    what: "a browser press that spends money: a site's order button (Place your order, Buy now, Pay now), a personal agent's paying control, any press on a page that takes card details or belongs to a bank or payment company that can't be told to be harmless, the owner's own local app included, and, on a page that takes card payment, a button whose name the app cannot read (another script, or a page declaring a language that is not English), with a card that says it cannot be read; one card per press, naming the site and the button, naming a second order on the same site within two hours, and for a personal agent saying the amount, who is paid and what for, or that the page does not say",
    why: "The owner's standing instruction (2026-11-17, after an agent re-ran a purchase he had asked for): every order the agent places needs its own yes, whatever the profile. A permissive profile or a remembered grant waiving it would let one approval spend money twice, which is the instruction's whole point; an unattended run parks the press in the inbox, where the Approve presses it once. The owner's answer of 2026-12-26 extended it from the order button to every press that can pay, trusted sites and in command included. The order names it knows are English, so on a foreign-language checkout the owner chose a card for every button the app cannot read (2026-12-26) over an order placed with none.",
  },
  {
    file: "tools/browser-tools/agent-gates.ts",
    what: "a personal agent pressing a control on a web page named for sending, publishing, deleting or submitting, while that agent's approval rules say to ask for that kind of action, or clicking a control whose name the app cannot read (another script, or a page declaring a language that is not English) while they say to ask for any of those or for paying: one card per press, naming the site and the control",
    why: "The owner's ruling for personal agents (2026-11-28): an agent drafts and waits until the user sets it free for a kind of action, one kind at a time. The card is raised only when the agent's own rules ask, so freeing the agent removes it; alwaysAsk only stops one yes in its chat from silently covering every later Send, which would free the agent without the user choosing to. An unattended run parks the press in the inbox, where the Approve presses it once.",
  },
  {
    file: "tool-execution/publish-review-gate.ts",
    what: "publishing (git push, deploy, package publish, release) over a RED pre-publish review finding, or with no review at all (FAILED / UNKNOWN)",
    why: "The owner's standing instruction: nothing ships over a red finding from the fresh-context review, and nothing ships unreviewed, unless they explicitly override it for THAT publish — 'even autonomous users don't want unreviewed pushes' (2026-09-28, after a live UNKNOWN under Power let one out). A permissive profile or a remembered grant waiving it would be exactly the unreviewed ship the instruction exists to stop; the card is per change set, so the next push is asked about on its own findings.",
  },
  {
    file: "tool-execution/unnamed-delete-preauth.ts",
    what: "deleting files the user's request never named, when their profile asks about destructive actions (Normal)",
    why: "The profile already decides whether this card appears — Power and Autonomous never see it. When it does appear, the question is about THIS set of files: a remembered grant would silently cover the next, different set the user never saw.",
  },
];

/** The one site that is NOT here on purpose: the sensitive-page ACTION gate in
 *  the same browser file. It asked unconditionally until 2026-09-16 and now
 *  reads the profile like every other tool — an admin-panel click is a risk
 *  judgment, which the profile already makes. Kept as a note so a future reader
 *  does not "restore" it. */
export const DELIBERATELY_NOT_ALWAYS_ASK = [
  "tools/browser-tools/gates.ts: sensitive-page action (profile-governed via getRiskDecision)",
] as const;
