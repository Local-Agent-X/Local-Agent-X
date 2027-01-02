// A call that starts work which runs later or by itself (a job, a build,
// autopilot, a personal agent) asks the user where that work would run looser
// than the chat's own setting (autonomy/later-work.ts has the rule and the words). Otherwise a chat on Normal scheduled a job for the next minute, unasked,
// and the job sent what the chat had to ask about.
//
// Which calls those are is read off the policy row: `schedulesWork`,
// `startsBuild`, `leavesWork`. What the work runs under is the app's setting
// unless the tool says otherwise (ToolDefinition.runsUnder).
import { laterWorkReason, underAppSetting, type LaterWork } from "../autonomy/later-work.js";
import { policyRowOf } from "../tool-registry.js";
import type { ToolDefinition } from "../types.js";
import type { ToolCallContext } from "./context.js";
import { scheduledWorkOf } from "./app-change-gate.js";
import { addAsk } from "./standing-asks.js";

/** What this call leaves to run; empty when nothing. */
export function laterWorkOf(toolName: string, args: Record<string, unknown>, tool?: Pick<ToolDefinition, "runsUnder">): readonly LaterWork[] {
  const row = policyRowOf(toolName);
  if (!row) return [];
  if (row.startsBuild) return [underAppSetting("build")];
  // Removing a job leaves nothing to run.
  const removes = row.risk === "destructive" && !row.schedulesWork?.whenArg;
  const schedules = scheduledWorkOf(toolName, args) !== null && !removes;
  const leaves = row.leavesWork !== undefined && !row.leavesWork.asksItself;
  if (!schedules && !leaves) return [];
  // What one argument makes stay is a program (process_start keep_running), which no setting judges.
  if (row.schedulesWork?.whenArg) return [underAppSetting("program")];
  return tool?.runsUnder ? tool.runsUnder(args) : [underAppSetting()];
}

/** Put `works` to the user on this call's card where they run looser than the chat. */
export function askBeforeLooserWork(ctx: ToolCallContext, works: readonly LaterWork[]): void {
  const why = works.length > 0 ? laterWorkReason(ctx, works) : undefined;
  if (why) addAsk(ctx, "runs-looser-later", why.reason, false, why.about);
}

/** Is what the user was asked about here another thing by now? A job can be changed
 *  while its card is open. */
export function laterWorkChanged(ctx: ToolCallContext): boolean {
  const asked = ctx.asks?.filter((ask) => ask.kind === "runs-looser-later") ?? [];
  if (asked.length === 0) return false;
  const now = laterWorkReason(ctx, laterWorkOf(ctx.tc.name, ctx.args, ctx.tool))?.about;
  return now !== undefined && !asked.some((ask) => ask.about === now);
}

export function laterWorkGate(ctx: ToolCallContext): void {
  askBeforeLooserWork(ctx, laterWorkOf(ctx.tc.name, ctx.args, ctx.tool));
}
