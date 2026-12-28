// A yes in the chat stands in for the approval card only when nothing in the
// message was left unread. The yes and hedge lists are English, so a letter
// they cannot judge means the card is shown and the user decides there.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { applyIrreversibleFloor } from "../approval-decision.js";
import { splitShellSegments, tokenizeCommand } from "../security/layer/shell-lex.js";
import { consentedInChat, type ChatTurn } from "./chat-consent.js";

const ASKED = "The folder `dist` holds only stale build output. Want me to delete it with `rm -rf dist`?";
const COMMAND = "rm -rf dist";
const floor = (user: string, command = COMMAND, assistant = ASKED) =>
  applyIrreversibleFloor("allow-with-rollback", "bash", { command }, { user, assistant });

const REFUSED_AFTER_A_YES: ReadonlyArray<readonly [string, string]> = [
  ["Russian", "yes, но не удаляй dist"],
  ["Chinese", "ok 不要删除"],
  ["Spanish", "sure, pero todavía lo necesito"],
  ["German", "ok, aber erst später löschen"],
  ["Arabic", "yes, لكن لا تحذفه"],
  ["Hindi", "ok, लेकिन अभी मत हटाओ"],
  ["Korean", "sure, 아직 지우지 마"],
  ["a fullwidth no", "ok ｎｏ"],
  ["one accented letter", "ok, à 18"],
  ["an accent typed as its own character", "ok, no\u0301tese que lo necesito"],
];

describe("a yes with words the English lists cannot judge", () => {
  it.each(REFUSED_AFTER_A_YES)("%s: %s still shows the card", (_language, user) => {
    expect(consentedInChat(COMMAND, { user, assistant: ASKED })).toBe(false);
    expect(floor(user)).toBe("ask");
  });

  // The model writes the command, so a refusal's words can be made its targets:
  // a target's name in the user's message is no reason to skip those words.
  it("still shows the card when the command takes the refusal's own words as targets", () => {
    expect(floor("yes, но не удаляй dist", "rm -rf dist но не удаляй", "Delete it with `rm -rf dist но не удаляй`?")).toBe("ask");
    expect(floor("yes, delete проект/dist", "rm -rf проект/dist", "Delete it with `rm -rf проект/dist`?")).toBe("ask");
  });
});

describe("what is consent as before", () => {
  it("a plain yes to a target the agent named in any script", () => {
    expect(floor("yes", "rm -rf проект/dist", "Delete it with `rm -rf проект/dist`?")).toBe("allow-with-rollback");
    expect(floor("go ahead", "rm -rf café-build", "Delete it with `rm -rf café-build`?")).toBe("allow-with-rollback");
  });

  it.each(["ok 👍", "yes ❤️", "ok…", "yes — go ahead, “please”.", "ok 5", "yes\u00a0please"])("%j", (user) => {
    expect(floor(user)).toBe("allow-with-rollback");
  });
});

/** consentedInChat as it was before letters outside a-z were looked at. */
const OLD_YES =
  /^\s*(?:yes|yep|yeah|sure|ok(?:ay)?|go ahead|do it|approved?|confirm(?:ed)?|proceed|go for it)\b|\b(?:approved? to|go ahead and)\s+\w+|^\s*(?:delete|remove|drop|force[- ]delete)\s+(?:it|them|that|those)\b/i;
const OLD_HEDGE = /\b(?:no|not|don'?t|do not|wait|stop|hold on|cancel|never|instead)\b|\?/i;

function oldTargets(command: string): string[] | null {
  const parts = splitShellSegments(command).map((s) => s.trim()).filter(Boolean);
  if (parts.length !== 1) return null;
  const words = tokenizeCommand(parts[0]).filter((w) => !/^\w+=/.test(w));
  const program = (words.shift() ?? "").toLowerCase();
  const sub = program === "git" ? words.findIndex((w) => !w.startsWith("-")) : -1;
  if (sub >= 0) words.splice(sub, 1);
  return words.filter((w) => !w.startsWith("-"));
}

function oldNamed(text: string, target: string): boolean {
  const escaped = target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[^\\w./~-])${escaped}(?:$|[^\\w./~-])`, "i").test(text);
}

function oldConsented(command: string, said: ChatTurn | undefined): boolean {
  if (!said || !OLD_YES.test(said.user) || OLD_HEDGE.test(said.user)) return false;
  // Since then the agent must also have asked with the exact command.
  if (!said.assistant?.includes(`\`${command}\`?`)) return false;
  const targets = oldTargets(command);
  if (!targets || targets.length === 0) return false;
  const named = `${said.assistant ?? ""}\n${said.user}`;
  return targets.every((t) => oldNamed(named, t));
}

const ASCII_WORDS = ["yes", "ok", "Sure", "go ahead", "approved to", "delete it", "dist", "build/cache", "main", "no", "don't", "wait", "?", "please", "si pero", "5", ","];
const OTHER_WORDS = ["но", "не удаляй", "不要删除", "später", "todavía", "проект/dist", "o\u0301", "ｎｏ", "👍", "…"];
const wordsOf = (words: string[]) =>
  fc.tuple(fc.constantFrom("yes", "ok", "go ahead", "", "hm"), fc.array(fc.constantFrom(...words), { maxLength: 5 }))
    .map(([first, rest]) => [first, ...rest].join(" "));
const commands = fc.oneof(
  fc.constantFrom("rm -rf dist", "rm -rf build/cache", "git branch -D main", "rm -rf dist && rm -rf main", "rm -rf проект/dist", "rm -rf", ""),
  fc.string(),
);
const assistants = fc.option(fc.constantFrom(ASKED, "Clear it with `rm -rf build/cache`?", "Delete it with `git branch -D main`?", "Clear both with `rm -rf dist && rm -rf main`?", "Удалить: `rm -rf проект/dist`?"), { nil: undefined });
const RUNS = { numRuns: 12_000 };

describe("against the function as it was", () => {
  it("answers the same for every message typed in ASCII", () => {
    const messages = fc.oneof({ weight: 4, arbitrary: wordsOf(ASCII_WORDS) }, { weight: 1, arbitrary: fc.string({ unit: "binary-ascii" }) });
    let consents = 0;
    fc.assert(fc.property(commands, messages, assistants, (command, user, assistant) => {
      const was = oldConsented(command, { user, assistant });
      if (was) consents++;
      expect(consentedInChat(command, { user, assistant })).toBe(was);
    }), RUNS);
    expect(consents).toBeGreaterThan(50);
    expect(consentedInChat(COMMAND, undefined)).toBe(false);
  });

  it("never consents where it did not, and only another script's letter takes a consent away", () => {
    const messages = fc.oneof({ weight: 4, arbitrary: wordsOf([...ASCII_WORDS, ...OTHER_WORDS]) }, { weight: 1, arbitrary: fc.string({ unit: "binary" }) });
    let taken = 0;
    let kept = 0;
    fc.assert(fc.property(commands, messages, assistants, (command, user, assistant) => {
      const was = oldConsented(command, { user, assistant });
      const is = consentedInChat(command, { user, assistant });
      if (is) expect(was).toBe(true);
      if (is) kept++;
      if (was && !is) {
        taken++;
        expect(user.replace(/[a-z]/gi, "")).toMatch(/[\p{L}\p{M}]/u);
      }
    }), RUNS);
    expect(kept).toBeGreaterThan(20);
    expect(taken).toBeGreaterThan(20);
  });
});
