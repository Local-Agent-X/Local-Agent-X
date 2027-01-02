/**
 * Autonomy profiles — map ToolRisk → Decision.
 *
 * A profile is a fixed policy table the user picks once: how should the
 * agent treat each class of tool call? Safe asks for almost everything,
 * Normal is the conservative middle, Developer/Power loosen things for
 * trusted workflows, Autonomous runs unattended with rollback safety
 * nets where the risk is reversible.
 */

import type { ToolRisk } from "./risk.js";

export type Decision = "allow" | "allow-with-rollback" | "ask" | "deny";

export type Profile = {
  name: string;
  rules: Record<ToolRisk, Decision>;
  /** The risks that ask anyway while the session is exposed: a tool result it
   *  read held text that looked like an injected instruction, and no new
   *  human message has come since (tool-execution/injection-exposure.ts). A
   *  risk the profile already asks for or denies is unaffected. */
  askAfterInjectionExposure: readonly ToolRisk[];
};

// Names exported as a closed set so the store can validate persisted values.
export const PROFILE_NAMES = ["Safe", "Normal", "Developer", "Power", "Autonomous"] as const;
export type ProfileName = (typeof PROFILE_NAMES)[number];

// Shipped default for fresh installs. Power = autonomous for everything except
// money and secrets (those still prompt). Existing users keep whatever their
// ~/.lax/autonomy-profile.json already holds — this only sets the new-user start.
export const DEFAULT_PROFILE: ProfileName = "Power";

// ── Profile tables ──────────────────────────────────────────
//
// "publish" — a git push, deploy, package publish or release. No tool carries
// it statically: a shell call that publishes is RECLASSIFIED to it
// (publish-operation.ts), after a fresh-context review of exactly what would
// ship (tool-execution/publish-review-gate.ts). The row decides a REVIEWED
// publish only — a red finding blocks under every profile unless the user
// overrides it on the card, and so does a deploy, package publish or release
// the review could not cover (FAILED / UNKNOWN). A git push the review could
// not cover comes here like a reviewed one: routine work asks only when it is
// tainted (the owner, 2026-10-26). So this row is "what happens to a publish
// that came back GREEN or AMBER, or a git push nobody could review":
//   Safe, Normal  ask — they already ask before anything leaves the machine
//                 (network-write, external-comms).
//   Developer     ask — its loosening is for reversible work, and rollback
//                 cannot un-push or un-deploy.
//   Power         allow — "autonomous for everything except money and
//                 secrets"; the review, not a prompt, is what makes that safe,
//                 and the model still reads every finding in the tool result.
//   Autonomous    allow — unattended by definition; RED still blocks.
//
// "askAfterInjectionExposure" — what stops running without a card once a tool
// result carried a planted-looking instruction. Safe, Normal and Developer ask
// before anything outward or irreversible until the user speaks again.
// workspace-write stays out: editing files is how the agent works, and running
// what it wrote needs shell, which is in. Power and Autonomous never get the
// card; they get the note on the result.
const ASK_OUTWARD_AFTER_EXPOSURE: readonly ToolRisk[] = [
  "shell", "destructive", "network-write", "external-comms", "publish", "money", "secrets",
];

const Safe: Profile = {
  name: "Safe",
  rules: {
    "safe": "allow",
    "network-read": "allow",
    "workspace-write": "ask",
    "shell": "ask",
    "network-write": "ask",
    "external-comms": "ask",
    "destructive": "deny",
    "money": "deny",
    // A vault secret's use shows a card in every profile that does not run it
    // (Peter, 2026-12-14): Agent in Command and Autonomous run it, the rest ask.
    "secrets": "ask",
    "publish": "ask",
  },
  askAfterInjectionExposure: ASK_OUTWARD_AFTER_EXPOSURE,
};

const Normal: Profile = {
  name: "Normal",
  rules: {
    "safe": "allow",
    "workspace-write": "allow",
    "network-read": "allow",
    "shell": "allow",
    "network-write": "ask",
    "external-comms": "ask",
    "destructive": "ask",
    "money": "ask",
    "secrets": "ask",
    "publish": "ask",
  },
  askAfterInjectionExposure: ASK_OUTWARD_AFTER_EXPOSURE,
};

const Developer: Profile = {
  name: "Developer",
  rules: {
    "safe": "allow",
    "workspace-write": "allow",
    "network-read": "allow",
    "shell": "allow-with-rollback",
    "network-write": "ask",
    "external-comms": "ask",
    "destructive": "allow-with-rollback",
    "money": "ask",
    "secrets": "ask",
    "publish": "ask",
  },
  askAfterInjectionExposure: ASK_OUTWARD_AFTER_EXPOSURE,
};

const Power: Profile = {
  name: "Power",
  rules: {
    "safe": "allow",
    "workspace-write": "allow",
    "network-read": "allow",
    "shell": "allow",
    "network-write": "allow",
    "external-comms": "allow",
    "destructive": "allow",
    "money": "ask",
    "secrets": "ask",
    "publish": "allow",
  },
  askAfterInjectionExposure: [],
};

// Reversible classes get rollback wrapping; irreversible side effects
// (network-write, external-comms, money, secrets) just run — once sent
// or charged, there's nothing to undo.
const Autonomous: Profile = {
  name: "Autonomous",
  rules: {
    "safe": "allow",
    "workspace-write": "allow-with-rollback",
    "network-read": "allow",
    "shell": "allow-with-rollback",
    "network-write": "allow",
    "external-comms": "allow",
    "destructive": "allow-with-rollback",
    "money": "allow",
    "secrets": "allow",
    "publish": "allow",
  },
  askAfterInjectionExposure: [],
};

// What a personal agent's sessions run under (its standing chat and its
// background runs, session/agent-binding.ts), whatever profile the user picked
// for themselves: it reads and prepares on its own, and asks before anything
// that leaves the machine or cannot be taken back. Draft and wait. In a
// background run nobody is there to ask, so the call waits in the user's inbox
// (tool-execution/deferred-call.ts). Not one of the profiles a user picks, so
// it is not in PROFILES.
//
// Its askAfterInjectionExposure is never read: a personal agent's session that
// read a planted-looking instruction stops acting on its own altogether, with
// no setting to turn that off (tool-execution/injection-exposure.ts).
export const PERSONAL_AGENT_PROFILE: Profile = {
  name: "Personal agent",
  rules: {
    "safe": "allow",
    "network-read": "allow",
    "workspace-write": "ask",
    "shell": "ask",
    "network-write": "ask",
    "external-comms": "ask",
    "destructive": "ask",
    "money": "ask",
    "secrets": "ask",
    "publish": "ask",
  },
  askAfterInjectionExposure: [],
};

// What the owner's own work runs under while Agent in Command is on
// (autonomy/agent-in-command.ts), whichever profile was chosen before it: as
// close to no approvals as the owner's rules allow (Peter, 2026-12-06: "as
// close to bypass permission as possible"). Money still asks; a vault secret
// the work uses runs (Peter, 2026-12-14). Not one of the profiles a user picks, so it
// is not in PROFILES; work someone else started keeps the profile chosen before.
export const AGENT_IN_COMMAND_PROFILE: Profile = {
  name: "Agent in Command",
  rules: {
    "safe": "allow",
    "workspace-write": "allow",
    "network-read": "allow",
    "shell": "allow",
    "network-write": "allow",
    "external-comms": "allow",
    "destructive": "allow",
    "money": "ask",
    "secrets": "allow",
    "publish": "allow",
  },
  askAfterInjectionExposure: [],
};

/** The personal-agent rules with these risks set free by the user: each runs
 *  without asking, the rest still ask. With none freed this is
 *  PERSONAL_AGENT_PROFILE itself. `decide` stays the one decision function. */
export function personalAgentProfile(freed: readonly ToolRisk[]): Profile {
  if (freed.length === 0) return PERSONAL_AGENT_PROFILE;
  const rules = { ...PERSONAL_AGENT_PROFILE.rules };
  for (const risk of freed) rules[risk] = "allow";
  return { ...PERSONAL_AGENT_PROFILE, rules };
}

const HOW_STRICT: readonly Decision[] = ["allow", "allow-with-rollback", "ask", "deny"];

/** `one`, holding back wherever `other` holds back more. */
export function stricterProfile(one: Profile, other: Profile): Profile {
  const rules = { ...one.rules };
  for (const risk of Object.keys(rules) as ToolRisk[]) {
    if (HOW_STRICT.indexOf(other.rules[risk]) > HOW_STRICT.indexOf(rules[risk])) rules[risk] = other.rules[risk];
  }
  return { ...one, rules };
}

export const PROFILES: Record<ProfileName, Profile> = {
  Safe,
  Normal,
  Developer,
  Power,
  Autonomous,
};

// ── API ─────────────────────────────────────────────────────

export function getProfile(name: ProfileName): Profile {
  return PROFILES[name];
}

export function decide(profile: Profile, risk: ToolRisk): Decision {
  return profile.rules[risk];
}

const HOW_TIGHT: Record<Decision, number> = { allow: 0, "allow-with-rollback": 1, ask: 2, deny: 3 };
export const stricterDecision = (a: Decision, b: Decision): Decision => (HOW_TIGHT[a] >= HOW_TIGHT[b] ? a : b);

/** Whichever of the two asks or refuses more; `now` when each does somewhere. */
export function tighterProfile(then: ProfileName, now: ProfileName): ProfileName {
  const stops = (profile: ProfileName, risk: ToolRisk): number => Math.max(HOW_TIGHT["allow-with-rollback"], HOW_TIGHT[getProfile(profile).rules[risk]]);
  return (Object.keys(getProfile(now).rules) as ToolRisk[]).every((risk) => stops(then, risk) >= stops(now, risk)) ? then : now;
}

/** What `to` lets run that `from` asks about or refuses. */
export function risksSetFree(from: Profile, to: Profile): ToolRisk[] {
  const stops = (profile: Profile, risk: ToolRisk): boolean => HOW_TIGHT[profile.rules[risk]] >= HOW_TIGHT.ask;
  return (Object.keys(to.rules) as ToolRisk[]).filter((risk) => stops(from, risk) && !stops(to, risk));
}

export type ProfileStanding = "looser" | "stricter" | "same" | "different";

/** How `one` stands to `other`; "different" where each holds back something the other
 *  lets run, so that neither passes for the stricter. Running files with an undo counts
 *  as running them. Agent in Command lets more run than its table says: the owner's own
 *  controls, and what cards ask beside the table (agent-in-command.ts). */
export function compareProfiles(one: Profile, other: Profile): ProfileStanding {
  const risks = Object.keys(one.rules) as ToolRisk[];
  const weight = (profile: Profile, risk: ToolRisk): number => Math.max(HOW_TIGHT["allow-with-rollback"], HOW_TIGHT[profile.rules[risk]]);
  const commands = (profile: Profile): boolean => profile === AGENT_IN_COMMAND_PROFILE;
  const looser = risks.some((risk) => weight(one, risk) < weight(other, risk)) || (commands(one) && !commands(other));
  const stricter = risks.some((risk) => weight(one, risk) > weight(other, risk)) || (commands(other) && !commands(one));
  if (looser && stricter) return "different";
  return looser ? "looser" : stricter ? "stricter" : "same";
}

/** Does `one` let anything run that `other` holds back? */
export function looserAnywhere(one: Profile, other: Profile): boolean {
  const stands = compareProfiles(one, other);
  return stands === "looser" || stands === "different";
}

/** The loosest named profile that lets nothing run that either of these holds back. */
export function profileWithinBoth(one: Profile, other: Profile): ProfileName {
  return [...PROFILE_NAMES].reverse().find((name) => !looserAnywhere(getProfile(name), one) && !looserAnywhere(getProfile(name), other)) ?? "Safe";
}

export function isProfileName(value: unknown): value is ProfileName {
  return typeof value === "string" && (PROFILE_NAMES as readonly string[]).includes(value);
}
