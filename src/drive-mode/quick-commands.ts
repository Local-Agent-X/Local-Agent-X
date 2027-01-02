/**
 * Drive mode's fast path: a one-word command said to the orb ("down",
 * "pause", "next") is a key press, done at once, without a model turn.
 *
 * Through the model, "Down." on YouTube Shorts was ~9 s: ~2 s to choose the
 * key, then a screenshot and ~5 s more to describe what it saw (live,
 * 2026-12-18). The words already say which key; there is nothing to decide.
 *
 * Like the phone's remote control (screen-stream/screen-input.ts), this is
 * the owner commanding their own desktop, not a model's tool call, so it
 * goes to the input driver directly, behind the same switch as the
 * `computer` tool (enableComputerControl): off, and the words go to the model
 * as any message, which says it is off. It runs only when no turn is live in
 * the chat (the chat handler is reached only then); during a turn the words
 * steer that turn. The exchange is added to the chat, so the next turn knows
 * what was pressed.
 */
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import { isDriveTurn } from "./turn-surface.js";
import { broadcastToSession } from "../chat-ws/broadcast.js";
import { getRuntimeConfig } from "../config.js";
import { killSwitchBlock } from "../tool-execution/kill-switch-gates.js";
import { pressKeys } from "../tools/input-driver.js";
import { withControlGlow } from "../tools/computer-control-glow.js";
import { appendTurnToSession } from "../routes/chat/append-turn.js";
import type { ServerEvent } from "../types.js";

/** One fast-path command: the keys pressed together, and what the orb says. */
export interface QuickCommand { keys: string[]; said: string }

const press = (said: string, ...keys: string[]): QuickCommand => ({ keys, said });

/** The phrases, normalized (quickCommand), each with its key. A media key
 *  for play and pause: it reaches the video or song that is playing, in
 *  whichever app, where a letter key would type into a focused text box.
 *  Only words that name one key wherever they are said: "go back" on YouTube
 *  Shorts meant the previous video, and browser-back left Shorts (live,
 *  2026-12-18), so "back" and "forward" go to the model, which sees the page. */
const COMMANDS: ReadonlyArray<[readonly string[], QuickCommand]> = [
  [["down", "next", "next one", "next video", "next short", "go down"], press("Pressed Down.", "down")],
  [["up", "previous", "previous one", "previous video", "previous short", "go up"], press("Pressed Up.", "up")],
  [["left"], press("Pressed Left.", "left")],
  [["right"], press("Pressed Right.", "right")],
  [["pause", "play", "resume", "pause it", "play it", "unpause", "pause the video", "play the video"], press("Play/pause.", "playpause")],
  [["mute", "unmute"], press("Mute toggled.", "mute")],
  [["volume up", "louder", "turn it up"], press("Volume up.", "volumeup")],
  [["volume down", "quieter", "turn it down"], press("Volume down.", "volumedown")],
  [["page down", "scroll down"], press("Page down.", "pagedown")],
  [["page up", "scroll up"], press("Page up.", "pageup")],
  [["enter", "press enter", "hit enter"], press("Pressed Enter.", "enter")],
  [["escape", "press escape"], press("Pressed Escape.", "escape")],
  [["space", "press space"], press("Pressed Space.", "space")],
  [["tab", "press tab"], press("Pressed Tab.", "tab")],
  [["refresh", "reload"], press("Refreshed.", "f5")],
];

const BY_PHRASE: ReadonlyMap<string, QuickCommand> = new Map(COMMANDS.flatMap(([phrases, cmd]) => phrases.map((p) => [p, cmd] as const)));

/** The words without case, punctuation, a polite "please", or the filler
 *  speech recognition leaves ("okay, down."). */
export function normalizeCommand(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim()
    .replace(/^(?:ok(?:ay)?|now|and|then|please)\s+/, "").replace(/\s+please$/, "");
}

/** The fast-path command these words are, or null for anything else. Whole
 *  words only: "scroll down to the comments" is a task for the model. */
export function quickCommand(text: string): QuickCommand | null {
  return BY_PHRASE.get(normalizeCommand(text)) ?? null;
}

export interface QuickCommandDeps {
  /** The `computer` tool's switch is on (enableComputerControl). */
  computerAllowed(): boolean;
  /** Press the keys together, with the control glow, as `computer` would. */
  pressKeys(keys: string[]): Promise<void>;
  /** The chat's stored messages, to add the exchange to and save. */
  addToChat(sessionId: string, rows: ChatCompletionMessageParam[]): void;
  /** Tell the chat's subscribers (the orb), as a turn's events would. */
  emit(sessionId: string, event: Record<string, unknown> & { type: string }): void;
  log(line: string): void;
}

/**
 * Run `text` as a fast-path command in a drive chat. True when it was one
 * (pressed, or failed and said so); false when the words are for the model.
 */
export async function runQuickCommand(sessionId: string, text: string, deps: QuickCommandDeps): Promise<boolean> {
  if (!isDriveTurn(sessionId)) return false;
  const cmd = quickCommand(text);
  if (!cmd || !deps.computerAllowed()) return false;
  const opId = `quick-${Date.now()}`;
  const started = Date.now();
  deps.emit(sessionId, { type: "chat_op_started", opId, startedAt: started });
  deps.emit(sessionId, { type: "tool_start", toolName: "computer", args: { action: "press", keys: cmd.keys }, opId, startedAt: started });
  let said = cmd.said;
  let ok = true;
  try {
    await deps.pressKeys(cmd.keys);
  } catch (e) {
    ok = false;
    said = `Couldn't press ${cmd.keys.join("+")}: ${(e as Error).message}`;
  }
  deps.emit(sessionId, { type: "tool_end", toolName: "computer", result: said, allowed: true, opId });
  deps.emit(sessionId, { type: "stream", delta: said, opId });
  deps.emit(sessionId, { type: "done", usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }, opId });
  deps.addToChat(sessionId, [
    { role: "user", content: text },
    { role: "assistant", content: `${said} (fast path: pressed ${cmd.keys.join("+")} without a model turn)` },
  ]);
  deps.log(`[drive] quick command sess=${sessionId.slice(0, 20)} keys=${cmd.keys.join("+")} ok=${ok} ${Date.now() - started}ms`);
  return true;
}

/** The live wiring: the chat-ws fan-out, the `computer` switch, the input
 *  driver under the control glow, and the session store. */
export function liveQuickCommandDeps(store: {
  getOrCreateSession: (id: string) => { messages: ChatCompletionMessageParam[]; updatedAt?: number };
  saveSession: (session: never) => unknown;
}, log: (line: string) => void): QuickCommandDeps {
  return {
    computerAllowed: () => killSwitchBlock("computer", getRuntimeConfig()) === null,
    pressKeys: (keys) => withControlGlow(() => pressKeys(keys, undefined, 0, "owner")),
    addToChat: (sessionId, rows) => {
      const session = store.getOrCreateSession(sessionId);
      appendTurnToSession(session, rows);
      session.updatedAt = Date.now();
      void store.saveSession(session as never);
    },
    emit: (sessionId, event) => broadcastToSession(sessionId, event as unknown as ServerEvent),
    log,
  };
}
