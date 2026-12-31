// A `_` key is the server's channel to a tool (_cwd, _sessionId, _operationId,
// _onProgress, _lastUserMessage, …). The server stamps them after the model
// has spoken, and the tools trust them because of that. So every object the
// model wrote loses its `_` keys before it becomes a tool's arguments: the
// call's own arguments at dispatch (resolve-tool.ts), and any nested object a
// tool spreads into the arguments it hands on (a collapsed family's `params`,
// an op_submit_batch task). The trusted stamps are applied after, never under.
//
// A tool reads a stamp through the accessor below for it, never `args._x`
// (internal-args.test.ts scans for that): one place says what each stamp is
// and how an absent or malformed one reads, so a reader cannot drift from the
// writer, and the stamps a call carries never count as its identity
// (withoutInternalArgs: the journal fingerprint, the
// approval card).
import type { ServerEvent } from "../types.js";
import type { CallContext } from "./context.js";
import { yesCovers, type AskRecord } from "./owner-yes.js";

const CALL_CONTEXTS: readonly CallContext[] = ["local", "api", "delegated", "cron"];

/** Whether `key` is a server-stamped argument name rather than a model one. */
export function isInternalArgKey(key: string): boolean {
  return key.startsWith("_");
}

/** A copy of a model-written object without any server-channel keys. */
export function withoutInternalArgs(modelArgs: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(modelArgs).filter(([key]) => !isInternalArgKey(key)));
}

type Args = Record<string, unknown>;

const text = (value: unknown): string | undefined => (typeof value === "string" && value ? value : undefined);
const fn = <T>(value: unknown): T | undefined => (typeof value === "function" ? (value as T) : undefined);

/** The session the dispatcher ran this call in — the one the file-access gate
 *  resolved its paths with, so every sink resolves with the same one. Stamped
 *  on a tool whose row `reads` "session", and on every tool with pathArgs. */
export function sessionIdOf(args: Args): string | undefined {
  return text(args._sessionId);
}

/** The operation the call belongs to (stamped on every dispatched call that
 *  runs in one). */
export function operationIdOf(args: Args): string | undefined {
  return text(args._operationId);
}

/** The id of this tool call, for a card that must resolve against it. */
export function toolCallIdOf(args: Args): string | undefined {
  return text(args._toolCallId);
}

/** Where the call came from (stamped on every dispatched call). */
export function callContextOf(args: Args): CallContext | undefined {
  return CALL_CONTEXTS.find((c) => c === args._callContext);
}

/** True when no person is watching the run this call belongs to, or it is run
 *  from the inbox after that run: a gate
 *  inside the tool that would show a card returns a needs-you result instead
 *  (deferred-call.ts needsUser), and the pipeline parks it. An unstamped call
 *  (a direct caller) reads as attended, as before the stamp existed. */
export function unattendedCall(args: Args): boolean {
  const context = callContextOf(args);
  return args._fromInbox === "true" || (context !== undefined && context !== "local");
}

/** The user's one-shot yes to this exact call, given from the inbox and taken
 *  by the pipeline before execute (run-sandboxed.ts), when what they were shown
 *  answers `asks`: the reasons the asking gate would put to them now. A gate
 *  inside the tool proceeds on that, and asks when it is undefined. */
export function userGrantOf(args: Args, asks: readonly AskRecord[]): string | undefined {
  return yesCovers(args._userGrant, asks, toolCallIdOf(args)) ? args._userGrant.id : undefined;
}

/** The user read this exact call in their inbox and approved it, whatever it
 *  was asked for: they do want it made. No gate that asks them for something
 *  may take this for its answer (userGrantOf). */
export function userWantsThisCall(args: Args): boolean {
  return yesCovers(args._userGrant, [], toolCallIdOf(args));
}

/** Agent in Command's yes for this call (run-sandboxed.ts), where the owner's
 *  own work runs without cards (autonomy/agent-in-command.ts). Read only by a
 *  gate whose card is an action: never one about a stored secret or an order. */
export function commandGrantOf(args: Args): string | undefined {
  return text(args._commandGrant);
}

/** What came of reading a call's `body_file` (tools/http-body-file.ts). */
export type BodyFromFile = { body: string; /** Of the file (sha256). */ digest?: string } | { error: string; why: BodyUnsent };
/** Why a call with a `body_file` sends nothing. */
export type BodyUnsent = "unread" | "two bodies" | "too large";

/** What the payment gate read from this call's `body_file` and judged
 *  (payment-call-gate.ts): that text is what is sent, whatever the file holds
 *  by then, and a file it could not read is not sent at all. */
export function bodyReadOf(args: Args): BodyFromFile | undefined {
  const read = args._bodyRead as Partial<{ body: unknown; digest: unknown; error: unknown; why: BodyUnsent }> | undefined;
  if (typeof read?.body === "string") return { body: read.body, ...(typeof read.digest === "string" ? { digest: read.digest } : {}) };
  return typeof read?.error === "string" ? { error: read.error, why: read.why ?? "unread" } : undefined;
}

/** The call to another Agent X this machine paired with carries this
 *  machine's owner's private content (private-content-gate.ts found it in
 *  what the call sends): the request tells that machine so. */
export function privateRequestOf(args: Args): boolean {
  return args._privateRequest === "true";
}

/** The content (sha256) of each file this call was judged by, in a chat restricted
 *  after a leak (restricted-call-gate.ts): a tool that hands a file over sends one of
 *  these or nothing. Undefined when no check read its files. */
export function checkedFilesOf(args: Args): readonly string[] | undefined {
  const checked = args._checkedFiles;
  return Array.isArray(checked) ? checked.filter((one): one is string => typeof one === "string") : undefined;
}

/** The file the dispatcher wrote into this call's arguments because the call
 *  named none (ToolDefinition.picksFile), so the tool can say it was picked. */
export function pickedFileOf(args: Args): string | undefined {
  return text(args._pickedFile);
}

/** The session's event sink: progress, cards, warnings. Stamped on every
 *  dispatched call; undefined on a path with no listener (a harness command). */
export function onEventOf(args: Args): ((event: ServerEvent) => void) | undefined {
  return fn<(event: ServerEvent) => void>(args._onEvent);
}

/** The runner's progress line sink (tool-runner.ts). */
export function onProgressOf(args: Args): ((message: string) => void) | undefined {
  return fn<(message: string) => void>(args._onProgress);
}

/** The working directory a shell or self_edit was anchored at: a worktree
 *  (enforce-policy.ts), an autopilot checkout, a work root (resolve-tool.ts). */
/** A harness command (harness-exec.ts) that must run to its end in the call:
 *  never moved to the background, by a sent message or by running long. */
export function runsToEndOf(args: Args): boolean {
  return args._runToEnd === true;
}

export function cwdOf(args: Args): string | undefined {
  return text(typeof args._cwd === "string" ? args._cwd.trim() : undefined);
}

/** The user message a memory write answers (a row that `reads` "userMessage"). */
export function userMessageIdOf(args: Args): string | undefined {
  return text(args._userMessageId);
}

/** The last exchange before a call: self_edit's intent gate reads it, and
 *  op_submit_async reads what the assistant said before the user's last
 *  message (`asked`), the question a short "yes" answers. `fromOutside`: the
 *  newest message is someone else's (another Agent X's, an approved app's),
 *  and `user` is then empty, never that message. */
export function lastTurnOf(args: Args): { user: string; assistant: string; asked: string; fromOutside: boolean } {
  return {
    user: text(args._lastUserMessage) ?? "",
    assistant: text(args._lastAssistantMessage) ?? "",
    asked: text(args._previousAssistantMessage) ?? "",
    fromOutside: args._lastMessageFromOutside === "true",
  };
}

/** The provider and model the chat turn runs on, for a build that should use
 *  the same (plugins.ts bindBuildAppRuntime). */
export function runtimeOf(args: Args): { provider?: string; model?: string } {
  return { provider: text(args._runtimeProvider), model: text(args._runtimeModel) };
}

/** A browser download approval the gate bound for the page action that
 *  follows (browser-tools/gates.ts → page.ts); typed by its one reader. */
export function downloadApprovalOf<T>(args: Args): T | undefined {
  return args._downloadApproval === undefined ? undefined : (args._downloadApproval as T);
}
