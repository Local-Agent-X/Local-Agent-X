/** Whether what stands in the user's role of a run can be the owner writing: not in
 *  a worker's, a scheduled job's or a dream's, whose user message is a task. */
export function ownerMayWrite(ctx: { callContext: string; runId?: string }): boolean {
  return ctx.callContext !== "delegated" && ctx.callContext !== "cron" && ctx.runId === undefined;
}
