/**
 * What a chat round's request was made of, estimated: the conversation it sent,
 * the prompt's sections by what each is for (`spentOn`), and its tools, by
 * whether they are the app's own or a connected server's. Taken from the turn
 * input itself, so a tool loaded in this turn, and a head that was summarized
 * in it, count as they were sent.
 *
 * Owns: which text belongs to which part. Does not own: the parts' names, or
 * how they are made to add up to what the provider counted
 * (context-manager/context-breakdown.ts).
 */
import { conversationSpend, type ContextPartId, type ContextSpend } from "../../context-manager/context-breakdown.js";
import { estimateTokens } from "../../context-manager/token-estimation.js";
import { isMcpToolName } from "../../mcp-client/tool-facts.js";
import { OP_TYPE } from "../../ops/op-types.js";
import type { Op } from "../../ops/types.js";
import { toolTokensOnTheWire } from "../../prompt-telemetry.js";
import type { ToolSchemaFormat } from "../../providers/shared/tool-shape.js";
import type { TurnInput, TurnTrace } from "../adapter-contract.js";
import { isHeadSection, recallRowIdPrefix } from "../chat-runner/local-prompt-split.js";
import { opMessageRowToChatParam } from "../chat-runner/message-convert.js";
import type { CanonicalMessage, ToolDescriptor } from "../contract-types.js";
import type { OpMessageRow } from "../types.js";
import { extractText, toolResultImages } from "./content-extract.js";
import { recallTokensIn } from "./recalled-text.js";
import { isSummaryRow, summaryTextIn } from "./summary-row.js";

/** Null for a round that is not a chat's, and where the request is not ours to
 *  count: no telemetry, or tools only the hidden CLI transport knows.
 *  `rows`: the op's messages, as they were before this round. `request`: what
 *  the adapter says it sent, which is not always all it was given. */
export function roundSpend(op: Op, input: TurnInput, rows: readonly OpMessageRow[], request?: TurnTrace["request"]): ContextSpend | null {
  const telemetry = op.contextPack?.promptTelemetry;
  if (op.type !== OP_TYPE.chatTurn || !telemetry) return null;
  const spend = conversationSpend(input.messages.flatMap((m) => asParam(op.id, m) ?? []));
  const add = (id: ContextPartId, tokens: number) => { spend.parts[id] = (spend.parts[id] ?? 0) + tokens; };
  const fromUser = (tokens: number, rows = 0) => {
    add("messages", tokens);
    const user = (spend.messages.user ??= { tokens: 0, count: 0 });
    user.tokens += tokens;
    user.count += rows;
  };

  if (input.pendingRedirect) fromUser(estimateTokens(input.pendingRedirect.text));
  for (const m of input.messages) {
    const summary = estimateTokens(summaryTextIn(m));
    fromUser(-summary, isSummaryRow(m) ? -1 : 0);
    add("summary", summary);
  }

  // What was recalled for a message rides a row behind it, in the conversation,
  // and is no message of anyone's: it is memory, for this message and for every
  // earlier one still in view. This message's row holds sections of the prompt
  // too (chat-runner/local-prompt-split.ts), each counted below as what it is
  // for, so the row is memory only in what they leave of it: the frame, and the
  // lines memory gained since the chat began. A row summarized away with its
  // message counts nowhere.
  const rowText = extractText(rows.find((row) => row.messageId.startsWith(recallRowIdPrefix(op.id)))?.content);
  const rowIsSent = rowText !== "" && input.messages.some((m) => m.role === "user" && extractText(m.content).includes(rowText));
  const recalled = input.messages.reduce((n, m) => n + recallTokensIn(m.content), 0);
  fromUser(-recalled);
  let inSections = 0;
  for (const section of telemetry.sections) {
    const inRow = rowText !== "" && !isHeadSection(section.id);
    if (inRow && !rowIsSent) continue;
    if (inRow) inSections += section.estimatedTokens;
    // An op recorded before sections said what they are for: they instruct.
    add(section.spentOn ?? "system_prompt", section.estimatedTokens);
  }
  if (recalled > inSections) add("memory", recalled - inSections);

  // The turn's own reply, cut off by the output cap and sent back to be continued.
  const carried = request?.carriedReplyTokens ?? 0;
  if (carried > 0) {
    add("messages", carried);
    (spend.messages.replies ??= { tokens: 0, count: 0 }).tokens += carried;
  }

  const unsent = toolsLeftOut(request);
  for (const tool of input.tools) {
    if (unsent.has(tool.name)) continue;
    const tokens = toolTokens(telemetry.toolSchemaFormat, tool);
    if (tokens === null) return null;
    add(isMcpToolName(tool.name) ? "connected_tools" : "tools", tokens);
  }
  return spend;
}

/** The tools composed for a request that then went without its tool list: a
 *  model that takes none, or an empty reply asked for again without them. */
function toolsLeftOut(request: TurnTrace["request"] | undefined): ReadonlySet<string> {
  if (!request?.sent) return new Set();
  const { tools } = request.sent;
  return new Set(Array.isArray(tools) && tools.length > 0 ? [] : request.tools.map((t) => t.name));
}

function asParam(opId: string, m: CanonicalMessage): ReturnType<typeof opMessageRowToChatParam> {
  const param = opMessageRowToChatParam({
    ...m, opId, turnIdx: m.turnIdx ?? 0, seqInTurn: m.seqInTurn ?? 0, createdAt: m.createdAt ?? "",
  });
  // A tool's picture is on its row, which the saved chat's copy leaves out.
  return param && m.role === "tool_result" ? Object.assign(param, { images: toolResultImages(m.content) }) : param;
}

/** By tool object, for the format it was sent in: a chat asks every round, and
 *  a schema is written out once. */
const measured = new WeakMap<ToolDescriptor, { format: ToolSchemaFormat; tokens: number | null }>();

function toolTokens(format: ToolSchemaFormat, tool: ToolDescriptor): number | null {
  const known = measured.get(tool);
  if (known?.format === format) return known.tokens;
  const parameters = (tool.inputSchema ?? { type: "object", properties: {} }) as Record<string, unknown>;
  const tokens = toolTokensOnTheWire(format, { name: tool.name, description: tool.description ?? "", parameters });
  measured.set(tool, { format, tokens });
  return tokens;
}
