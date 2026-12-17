/**
 * Category kill-switch gates — the declarative registry behind pre-dispatch's
 * "Settings → Security → Tool Policy" blocks.
 *
 * Why a table instead of per-gate throw sites: the four hand-written gates
 * drifted — three recovery strings named the `setting` affordance with the
 * exact field, the computer-control one didn't, and a live agent (2026-07-20)
 * that read "disabled in Settings → Security → Tool Policy" went off guessing
 * at POST /api/tool-policy/toggle (wrong layer, 400) instead of calling
 * `setting`. Generating reason/recovery from one template makes the
 * affordance line structurally impossible to omit, and the contract test
 * (kill-switch-gates.test.ts) pins the invariants: every gate's field exists
 * in FLIPPABLE_SETTINGS as a protected setting, and every "Category
 * kill-switch" setting in the schema has a matching gate here.
 */
import type { LAXConfig } from "../types.js";
import { killSwitchOf } from "../tool-registry.js";

/** Config fields that act as category kill-switches over tool dispatch. */
export type KillSwitchField = NonNullable<ReturnType<typeof killSwitchOf>>;

export interface KillSwitchGate {
  /** FLIPPABLE_SETTINGS field this gate reads (must be owner "protected" there).
   *  The tools it covers are the ones whose row names it (killSwitchOf). */
  field: KillSwitchField;
  /** Human category name used in the reason line ("Shell Access is disabled…"). */
  label: string;
  /** Grammatical number of the label ("HTTP Requests ARE disabled"). */
  plural?: boolean;
  /** Optional gate-specific tail appended to the generated recovery text. */
  extraRecovery?: string;
}

export const KILL_SWITCH_GATES: ReadonlyArray<KillSwitchGate> = [
  {
    // Covers every shell-class tool, not just `bash`: the process_* family
    // spawns the same /bin/bash -c (or powershell) subprocess, so leaving
    // them on while Shell is off would silently bypass the user's toggle.
    field: "enableShell",
    label: "Shell Access",
    extraRecovery: "Other tools (write/edit/http_request) still work.",
  },
  {
    // An arbitrary request to any host (http_request, the kernel's ari_http).
    // web_fetch (reading a page) is deliberately NOT covered: switching off
    // API calls and outbound requests is not switching off reading the web.
    field: "enableHttp",
    label: "HTTP Requests",
    plural: true,
  },
  {
    field: "enableBrowser",
    label: "Browser",
  },
  {
    // High-risk opt-in, off by default. On macOS the OS Accessibility
    // permission is ALSO required — that's enforced in the driver; here we
    // gate on the user-facing kill-switch.
    field: "enableComputerControl",
    label: "Computer control (mouse/keyboard)",
    extraRecovery:
      "On macOS the OS Accessibility permission is also required (System Settings → Privacy & Security → Accessibility) — the setting alone isn't enough there.",
  },
];

export interface KillSwitchBlock {
  field: KillSwitchField;
  reason: string;
  recovery: string;
}

/**
 * The one recovery template every gate shares. Naming the `setting` tool AND
 * the exact field is the load-bearing part: protected settings route through
 * interactive user approval, so pointing the agent here is safe — it can
 * REQUEST the flip but can never silently apply it.
 */
function recoveryFor(gate: KillSwitchGate): string {
  const base =
    `${gate.label} is off. Tell the user, and ask if they'd like it on. ` +
    `If they confirm, call \`setting\` with ${gate.field}=true — this is the ONLY switch for it ` +
    `(it is NOT a tool-policy rule; /api/tool-policy/toggle will not unblock it). ` +
    `Don't re-enable it on your own just to get past this block.`;
  return gate.extraRecovery ? `${base} ${gate.extraRecovery}` : base;
}

/**
 * Evaluate the kill-switch table for a tool call. Returns the block payload
 * when a matching category is flipped off, else null. Only an explicit
 * `false` blocks — absent/undefined fields fail open, matching the historic
 * per-gate `cfg.enableX === false` checks.
 */
export function killSwitchBlock(
  toolName: string,
  cfg: Partial<Pick<LAXConfig, KillSwitchField>>,
): KillSwitchBlock | null {
  const field = killSwitchOf(toolName);
  for (const gate of KILL_SWITCH_GATES) {
    if (gate.field !== field) continue;
    if (cfg[gate.field] !== false) continue;
    return {
      field: gate.field,
      reason: `${gate.label} ${gate.plural ? "are" : "is"} disabled in Settings → Security → Tool Policy.`,
      recovery: recoveryFor(gate),
    };
  }
  return null;
}

export interface ComputerRedirectBlock {
  reason: string;
  recovery: string;
}

/** Coordinate-bearing `computer` actions: the ones that aim at screen pixels.
 *  type/press/position/screen_size don't guess coordinates and stay open. */
const COMPUTER_COORDINATE_ACTIONS = new Set(["click", "move", "drag", "scroll"]);

/**
 * Computer-tool redirect gate. Observed live (Clover
 * dashboard, 2026-07-22): a failed in-app browser interaction fell through to
 * a whole-monitor `screen_capture` + `computer action:"click" x:1680 y:220`
 * — blind absolute-pixel clicks aimed at the agent's own browser pane. When a
 * live in-app view exists, coordinate actions are denied unless the call
 * carries target:"os-desktop" — a deliberate assertion that the target is a
 * DIFFERENT desktop app, not the pane.
 *
 * Looking is not gated: screen_capture of the whole monitor runs with a live
 * view and its result says how to see the pane instead (vision-tools.ts). A
 * capture deny built on the guess that the agent "meant its own pane" refused
 * a user who had asked the agent to drive their desktop, and closing the
 * browser did not visibly lift it (2026-12-15).
 */
export async function computerRedirectBlock(
  call: { name: string; args: Record<string, unknown> },
  hasLiveInAppView: () => boolean | Promise<boolean>,
): Promise<ComputerRedirectBlock | null> {
  if (call.name !== "computer") return null;
  const action = String((call.args as { action?: unknown }).action ?? "");
  if (!COMPUTER_COORDINATE_ACTIONS.has(action)) return null;
  if ((call.args as { target?: unknown }).target === "os-desktop") return null;
  if (!(await hasLiveInAppView())) return null;
  return {
    reason:
      `computer {action:"${action}"} is blocked while this session has a live in-app browser view: ` +
      `pixel coordinates guessed from a monitor capture routinely miss, and the in-app page must be driven ` +
      `with the \`browser\` tool, not OS-level clicks.`,
    recovery:
      `If your target is the in-app browser page: call \`browser\` {action:"snapshot"} for refs, then ` +
      `{action:"click", ref} / {action:"click_text", text} / {action:"fill", ref}. A failed browser action ` +
      `means re-observe and retry THERE — never fall back to screen coordinates for the pane. Only if you are ` +
      `operating a DIFFERENT desktop app (not the in-app browser), retry with target:"os-desktop" to assert that.`,
  };
}
