import { classifyJson } from "../classifiers/classify-conveniences.js";
import { userAuthoredRows } from "../harness-rows.js";
import { createLogger } from "../logger.js";
import { userAuthoredRequest } from "../slash-commands.js";
import { runForSession } from "./private-session.js";
import { isCompactionSummaryText, type Session } from "../types.js";

// A chat's title.
//
// A chat is listed the moment its first message is sent, so it is first named
// from what the user typed (titleFromFirstMessage). The model names it while
// the reply is written (nameChatAtFirstMessage): the first words of a message
// are often not what the chat is about, and the owner does not want to read
// them in the sidebar first (2026-12-22; from 2026-12-12 the name came only
// once the first reply was saved). Every tab is told a name is being written,
// then the name (the `chat_title` frame), so the sidebar holds the row's title
// back and types the name in.
//
// A first message that gives no name (a greeting with no topic yet, a call
// that timed out, a local model not loaded yet) leaves the chat to be named
// after a reply (nameChatAfterReply), this one or a later one.
//
// The model's name replaces only the first-message title. A chat the user
// renamed, or one the app named when it made it (a peer thread, an app's chat,
// a chat started from another), keeps its title: its title no longer equals
// the first-message title, which is the whole test.
//
// The naming call runs on the model the user is on (classifiers/
// classify-with-llm.ts), so it covers Claude, Codex, OpenAI, xAI and
// Ollama/local. On Gemini and custom endpoints that helper returns null, and
// there the chat keeps its first-message title: a wrong provider is not called
// for it.

const logger = createLogger("session.chat-title");

/** A chat's title from its first message, when nothing else named it: what
 *  the user typed, not a slash command's expansion ("**SLASH COMMAND** — The
 *  user invoked `/greenfield`..." named every /greenfield chat, 2026-11-25). */
export function titleFromFirstMessage(message: string): string {
  const typed = userAuthoredRequest(message);
  return typed.slice(0, 60) + (typed.length > 60 ? "..." : "");
}

const MAX_TITLE_CHARS = 60;
const EXCERPT_CHARS = 2000;

const SYSTEM_PROMPT = `You name chats in a chat app's sidebar. Given the first message of a chat, and the latest reply in it once there is one, write a short title that says what the chat is about: 2 to 6 words, in the language of the user's message, sentence case, no quotes, no trailing period, no emoji. Name the topic, not the greeting or the request's wording ("Invoice total is wrong", not "Can you look at this").

Reply with ONLY a JSON object: {"title": "<the title>"}. If the chat is only a greeting or small talk so far and has no topic yet, reply {"title": null}.`;

/** The title the model wrote, cleaned, or null when it is unusable. */
export function cleanModelTitle(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const title = raw.replace(/[\r\n]+/g, " ").trim().replace(/^["'“”‘’`]+|["'“”‘’`]+$/g, "").replace(/\.$/, "").trim();
  if (!title || title.length > MAX_TITLE_CHARS) return null;
  return title;
}

interface Exchange {
  /** The chat's first message, as the user typed it. */
  userMessage: string;
  /** The message `reply` answers, when it is a later one. */
  latestMessage?: string;
  /** Absent while the first reply is still being written. */
  reply?: string;
}
type NameFn = (args: Exchange) => Promise<string | null>;
/** Tells every tab the chat's name: null while one is being written. */
type Announce = (title: string | null) => void;

/** Chats whose first message is being named, each with the end of that call. */
const naming = new Map<string, Promise<void>>();

function namingPrompt({ userMessage, latestMessage, reply }: Exchange): string {
  const parts = [`First message:\n${userMessage.slice(0, EXCERPT_CHARS)}`];
  if (latestMessage !== undefined) parts.push(`Latest message:\n${latestMessage.slice(0, EXCERPT_CHARS)}`);
  if (reply !== undefined) parts.push(`Reply:\n${reply.slice(0, EXCERPT_CHARS)}`);
  return parts.join("\n\n");
}

async function nameWithModel(args: Exchange): Promise<string | null> {
  const result = await classifyJson<{ title: string | null }>({
    category: "chat-title",
    role: "routing",
    systemPrompt: SYSTEM_PROMPT,
    userPrompt: namingPrompt(args),
    envDisableVar: "LAX_LLM_CHAT_TITLE",
    validate: (parsed) => {
      const raw = (parsed as { title?: unknown } | null)?.title;
      if (raw === null) return { title: null };
      const title = cleanModelTitle(raw);
      return title ? { title } : null;
    },
  });
  return result?.title ?? null;
}

/** What the user typed in this chat, in order. The rows the harness saves in
 *  the user's role (recalled memory, the situational digest) are not theirs. */
function typedMessages(session: Session): string[] {
  return userAuthoredRows(session.messages)
    .filter((m) => m.role === "user")
    .map((m) => (typeof m.content === "string" ? m.content : ""));
}

/** The text of a row, its text parts when it holds pictures too. */
function rowText(content: unknown): string {
  if (typeof content === "string") return content;
  return Array.isArray(content) ? content.map((p) => (p as { text?: unknown } | null)?.text).filter((t) => typeof t === "string").join("\n") : "";
}

/**
 * Whether a chat's title is a name, not the start of something its user typed
 * (titleFromFirstMessage), for a reader who may see titles and never messages.
 * `answering` is the message a running turn answers, which the chat may not
 * have saved yet. False where it cannot be told: no typed text is on record,
 * or the first message went into a compaction summary.
 */
export function hasNameOfItsOwn(session: Session, answering?: string): boolean {
  const title = session.title.replace(/\.\.\.$/, "").trim();
  const typed = userAuthoredRows(session.messages).filter((m) => m.role === "user").map((m) => rowText(m.content));
  if (typed.length === 0 && answering) typed.push(answering);
  if (!title || !typed[0]?.trim() || isCompactionSummaryText(rowText(session.messages[0]?.content))) return false;
  // A cut title, or one over a line break, is looked for anywhere: what was
  // sent with the message (a file's note) may stand before the user's words.
  const anywhere = session.title.endsWith("...") || title.includes("\n");
  return !typed.map(userAuthoredRequest).some((m) => (anywhere ? m.includes(title) : m.split("\n").some((line) => line.trim().startsWith(title))));
}

/**
 * At a chat's first message: name it from that message while the reply is
 * written. Returns at once; the turn does not wait for the name. `announce`
 * is called with null when a name is being written, and with the chat's title
 * once that is settled, whichever title it is, so no tab is left waiting.
 */
export function nameChatAtFirstMessage(args: {
  session: Session;
  /** The first message, as the turn received it. */
  message: string;
  save: (session: Session) => unknown;
  announce: Announce;
  name?: NameFn;
}): void {
  const { session, announce } = args;
  const typed = userAuthoredRequest(args.message);
  const autoTitle = titleFromFirstMessage(args.message);
  // Named by the app, or nothing typed to name it from (a picture alone).
  if (!typed.trim() || session.title !== autoTitle) return announce(session.title);
  announce(null);
  const call = Promise.resolve().then(async () => {
    try {
      const title = await runForSession(session.id, () => (args.name ?? nameWithModel)({ userMessage: typed }));
      // Renamed while the call ran: the user's name stands.
      if (!title || session.title !== autoTitle) return;
      session.title = title;
      await args.save(session);
    } catch (e) {
      logger.warn(`naming the chat at its first message failed: ${(e as Error).message}; a reply names it`);
    } finally {
      naming.delete(session.id);
      announce(session.title);
    }
  });
  naming.set(session.id, call);
}

/**
 * After a reply: name the chat from the exchange, when its title is still the
 * first-message one. Never throws; a failed call leaves the title.
 */
export async function nameChatAfterReply(args: {
  session: Session;
  reply: string;
  save: (session: Session) => unknown;
  announce?: Announce;
  name?: NameFn;
}): Promise<void> {
  const { session, reply } = args;
  // A name still being written from the first message is the chat's name.
  await naming.get(session.id);
  const typed = typedMessages(session);
  if (!typed[0] || !reply.trim()) return;
  const autoTitle = titleFromFirstMessage(typed[0]);
  if (session.title !== autoTitle) return;
  try {
    const title = await runForSession(session.id, () => (args.name ?? nameWithModel)({
      userMessage: userAuthoredRequest(typed[0]),
      ...(typed.length > 1 ? { latestMessage: userAuthoredRequest(typed[typed.length - 1]) } : {}),
      reply,
    }));
    // Renamed while the call ran: the user's name stands.
    if (!title || session.title !== autoTitle) return;
    session.title = title;
    await args.save(session);
    args.announce?.(title);
  } catch (e) {
    logger.warn(`naming the chat failed: ${(e as Error).message}; it keeps its first-message title`);
  }
}
