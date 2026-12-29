/**
 * The gates that put a call to the user instead of refusing it. Each adds
 * an ask to the call (standing-asks.ts) — the channel that asks a person under every
 * autonomy profile and refuses an unattended run (require-approval.ts):
 * private content to a destination the user did not choose, a write to a file
 * the app later acts on, a vault secret handed to an MCP server or a remote
 * MCP server the agent adds (mcp-admin-tools.ts), a call its
 * own tool says needs the user (ToolDefinition.confirmWithUser), a write
 * into the same folder another live agent is changing (claim-clash-gate.ts,
 * which otherwise only notes the clash on the result), and an
 * outward call made after a tool result held a planted-looking instruction
 * (injection-exposure.ts), and a send attaching a deliverable whose figures
 * check is still running or failed (figure-check-send-gate.ts), and a
 * personal agent's first message to someone it has not written to before
 * (first-contact-gate.ts), a call that spends or moves money through an API or
 * a connected server (payment-call-gate.ts), and a Handler-mode step that sends,
 * buys or deletes (drive-mode/confirm.ts).
 *
 * A build's chunk worker has no gate of its own: on an autonomous build it
 * acts under the chat's autonomy like any other call. The owner's ruling
 * (2026-11-27), after an autonomous build waited hours on cards for opening
 * its own preview: "I shouldn't have to approve cards on an autonomous build."
 */
import type { ToolCallContext } from "./context.js";
import { currentHumanText, ownerNaming, ownerTypedPieces } from "./unnamed-delete-gate.js";
import { ownerMayWrite } from "./owner-may-write.js";
import { privateContentGate } from "./private-content-gate.js";
import { pastedSecretGate } from "./pasted-secret-gate.js";
import { figureCheckSendGate } from "./figure-check-send-gate.js";
import { controlFileGate } from "./control-file-gate.js";
import { claimClashGate } from "./claim-clash-gate.js";
import { injectionExposureGate } from "./injection-exposure.js";
import { mcpAddServerGate } from "../tools/mcp-admin-tools.js";
import { addAsk } from "./standing-asks.js";
import { firstContactGate } from "./first-contact-gate.js";
import { paymentCallGate } from "./payment-call-gate.js";
import { driveAsksFirst } from "../drive-mode/confirm.js";

/** Handler mode's ask before a step that sends, buys or deletes
 *  (drive-mode/confirm.ts): the card is the orb's question. */
export function handlerConfirmGate(ctx: Pick<ToolCallContext, "tc" | "args" | "sessionId" | "asks">): void {
  const question = driveAsksFirst(ctx.sessionId, ctx.tc.name, ctx.args);
  if (question) addAsk(ctx, "handler-step", question);
}

/** Only the tool can see what a call would touch — which fact a substring
 *  selects and whose it is — so the tool says why this one needs the user. It is
 *  told what the user wrote themselves this turn, and can ask where else in the
 *  chat something stands, for its card. */
export async function toolConfirmationGate(ctx: Pick<ToolCallContext, "tool" | "args" | "priorMessages" | "asks" | "callContext" | "runId" | "sessionId" | "operationId">): Promise<void> {
  if (!ctx.tool?.confirmWithUser) return;
  const typed = ownerTypedPieces(ctx, "turn");
  const theirs = ownerMayWrite(ctx);
  const reason = await ctx.tool.confirmWithUser(ctx.args, {
    typed,
    userText: theirs ? typed.join("\n") : currentHumanText(ctx.priorMessages),
    onlyIn: (found) => (theirs ? ownerNaming<typeof found>(ctx, "newest", (text) => (test) => test(text)).onlyIn([found]).get(found) : undefined),
  });
  if (!reason) return;
  addAsk(ctx, "tool-confirm", reason);
}

export async function askUserGates(ctx: ToolCallContext): Promise<void> {
  await privateContentGate(ctx);
  await pastedSecretGate(ctx);
  figureCheckSendGate(ctx);
  controlFileGate(ctx);
  await claimClashGate(ctx);
  mcpAddServerGate(ctx);
  await toolConfirmationGate(ctx);
  firstContactGate(ctx);
  paymentCallGate(ctx);
  injectionExposureGate(ctx);
  handlerConfirmGate(ctx);
}
