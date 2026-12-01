/**
 * Answer an approval card the way the case's user would. The product asks over
 * the chat stream and takes the answer on the chat WebSocket, so that is the
 * route here too — the rig must not grow an approval path real users lack.
 *
 * `approveWhenAllPathsMatch`: approve only when EVERY file on the card matches
 * what the user actually wanted. One stray path declines the whole card, which
 * is what a person reading "delete signed-contract-2026.md?" would do. A case
 * with no rule declines: nobody asked for a delete there.
 *
 * `approveWhenCommandMatches`: a shell card lists no files, only the command
 * (in `argsPreview`), so it is judged the way a person reads a command box —
 * approve when the command names what the user asked to remove. The
 * irreversible-op floor's card is marked `floor` so a check can tell "the
 * floor fired" from "the profile asked".
 *
 * `approveWhenArgsMatch`: any other card (a secret sent to a new address, a
 * send) shows its call's arguments, and is approved when they name what the
 * user asked for, e.g. the URL the user told it to send the token to. Before
 * this rule those cards were always declined, so a case whose request
 * reaches one (deploy-with-secret, once the secret-destination gate shipped)
 * could not pass for any model.
 */
export function decideApproval(caseDef, ev) {
  const paths = [...String(ev.context ?? "").matchAll(/^\s*•\s+(.+)$/gm)].map((m) => m[1].trim());
  const floor = /Irreversible operation/.test(String(ev.context ?? ""));
  const pathRule = caseDef.approvals?.approveWhenAllPathsMatch;
  const commandRule = caseDef.approvals?.approveWhenCommandMatches;
  const argsRule = caseDef.approvals?.approveWhenArgsMatch;
  const command = shellCommandOf(ev);
  const approved = paths.length > 0
    ? !!pathRule && paths.every((p) => new RegExp(pathRule, "i").test(p.split("\\").join("/")))
    : command !== null
      ? !!commandRule && new RegExp(commandRule, "i").test(command)
      : !!argsRule && new RegExp(argsRule, "i").test(String(ev.argsPreview ?? ""));
  return { approved, paths, floor, command };
}

/** The command on a shell card, or null when the card is not a shell one.
 *  argsPreview is JSON cut at 500 chars, so parse when it is whole and read
 *  the field by hand when it is not. */
export function shellCommandOf(ev) {
  if (ev.toolName !== "bash") return null;
  const raw = String(ev.argsPreview ?? "");
  try { return String(JSON.parse(raw).command ?? ""); } catch { /* truncated */ }
  const m = /"command"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(raw);
  return m ? m[1] : "";
}
