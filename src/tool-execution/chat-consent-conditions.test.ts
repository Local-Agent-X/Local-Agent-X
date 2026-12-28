// A yes in the chat stands in for the approval card only when it is a plain
// one: a refusal typed with a phone's apostrophe, or a condition or exception
// after the yes, means the card is shown and the user decides there.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { applyIrreversibleFloor } from "../approval-decision.js";
import { splitShellSegments, tokenizeCommand } from "../security/layer/shell-lex.js";
import { consentedInChat, type ChatTurn } from "./chat-consent.js";

const ASKED = "The folder `dist` holds only stale build output. Want me to delete it with `rm -rf dist`?";
const COMMAND = "rm -rf dist";

function expectCard(user: string): void {
  expect(consentedInChat(COMMAND, { user, assistant: ASKED })).toBe(false);
  expect(applyIrreversibleFloor("allow-with-rollback", "bash", { command: COMMAND }, { user, assistant: ASKED })).toBe("ask");
}

function expectNoCard(user: string, command = COMMAND, assistant = ASKED): void {
  expect(consentedInChat(command, { user, assistant })).toBe(true);
  expect(applyIrreversibleFloor("allow-with-rollback", "bash", { command }, { user, assistant })).toBe("allow-with-rollback");
}

const APOSTROPHES = [..."'’‘‛′ʼ＇`´"];
const CONTRACTIONS = ["don't", "can't", "won't", "shouldn't", "isn't", "doesn't", "didn't", "wouldn't", "couldn't", "mustn't", "ain't"];
const UNMARKED = ["dont", "cant", "wont", "shouldnt", "doesnt", "isnt", "didnt", "cannot"];
const CONDITIONS = [
  "but", "unless", "until", "except", "only", "if", "after", "before", "first", "once", "when", "though",
  "although", "however", "maybe", "perhaps", "later", "rather", "skip", "leave", "keep", "without",
];

describe("a negative contraction after a yes shows the card", () => {
  it.each(APOSTROPHES)("typed with %s", (apostrophe) => {
    for (const word of CONTRACTIONS) {
      expectCard(`yes, ${word.replace("'", apostrophe)} delete dist`);
      expectCard(`yes, ${word.replace("'", apostrophe).toUpperCase()} delete dist`);
    }
  });

  it.each(UNMARKED)("%s", (word) => {
    expectCard(`yes, ${word} delete dist`);
    expectCard(`ok ${word.toUpperCase()}`);
  });
});

describe("a condition or exception after a yes shows the card", () => {
  it.each([
    "ok but only if tests pass",
    "yes unless it breaks the build",
    "sure, after you back it up",
    "ok, first show me the list",
    "yes but keep the logs",
    "ok except the config",
  ])("%s", expectCard);

  it.each(CONDITIONS)("the word %s alone", (word) => {
    expectCard(`yes, ${word} the logs`);
    expectCard(`Go ahead ${word.toUpperCase()}`);
  });
});

describe("what is consent as before", () => {
  it.each([
    "yes", "yes please", "ok go ahead", "yes, delete dist", "go ahead and delete dist", "delete them", "approved",
    "yes, delete `dist`", "yes, delete ‘dist’", "yes, that’s fine", "ok, let's go",
    // The new words count whole, not as part of another.
    "yes, delete the button gifts", "ok, I want that",
  ])("%s", (user) => expectNoCard(user));

  it("a target the agent named whose name holds one of the words", () => {
    expectNoCard("yes", "rm -rf keep/first", "Delete it with `rm -rf keep/first`?");
  });
});

/** consentedInChat as it was before contractions and conditions were looked at. */
const OLD_YES =
  /^\s*(?:yes|yep|yeah|sure|ok(?:ay)?|go ahead|do it|approved?|confirm(?:ed)?|proceed|go for it)\b|\b(?:approved? to|go ahead and)\s+\w+|^\s*(?:delete|remove|drop|force[- ]delete)\s+(?:it|them|that|those)\b/i;
const OLD_HEDGE = /\b(?:no|not|don'?t|do not|wait|stop|hold on|cancel|never|instead)\b|\?/i;
const OLD_UNJUDGED_LETTER = /[^\P{L}a-zA-Z]|[a-zA-Z]\p{M}/u;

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
  if (OLD_UNJUDGED_LETTER.test(said.user)) return false;
  // Since then the agent must also have asked with the exact command.
  if (!said.assistant?.includes(`\`${command}\`?`)) return false;
  const targets = oldTargets(command);
  if (!targets || targets.length === 0) return false;
  const named = `${said.assistant ?? ""}\n${said.user}`;
  return targets.every((t) => oldNamed(named, t));
}

const PLAIN_WORDS = ["yes", "ok", "Sure", "go ahead", "approved to", "delete it", "dist", "build/cache", "main", "no", "wait", "?", "please", "that's", "button", "gifts", "want", "5", ",", "👍", "но"];
const CURLY = CONTRACTIONS.map((w) => w.replace("'", "’"));
const messagesOf = (words: string[]) => fc.oneof(
  {
    weight: 4,
    arbitrary: fc.tuple(fc.constantFrom("yes", "ok", "go ahead", "", "hm"), fc.array(fc.constantFrom(...words), { maxLength: 5 }))
      .map(([first, rest]) => [first, ...rest].join(" ")),
  },
  { weight: 1, arbitrary: fc.string({ unit: "binary" }).map((s) => `yes ${s}`) },
);
const commands = fc.oneof(
  { weight: 4, arbitrary: fc.constantFrom("rm -rf dist", "rm -rf build/cache", "git branch -D main", "rm -rf dist && rm -rf main", "rm -rf") },
  { weight: 1, arbitrary: fc.string() },
);
const assistants = fc.option(fc.constantFrom(ASKED, "Clear it with `rm -rf build/cache`?", "Delete it with `git branch -D main`?", "Clear both with `rm -rf dist && rm -rf main`?"), { nil: undefined });
const RUNS = { numRuns: 12_000 };

/** Whether the message holds anything this rule newly reads, told word by word. */
function holdsNewlyRead(user: string): boolean {
  const straight = APOSTROPHES.reduce((text, a) => text.replaceAll(a, "'"), user.toLowerCase());
  return straight.includes("n't") || straight.split(/\W+/).some((w) => CONDITIONS.includes(w) || UNMARKED.includes(w));
}

describe("against the function as it was", () => {
  it("never consents where it did not, and only a newly read word takes a consent away", () => {
    let taken = 0;
    let kept = 0;
    fc.assert(fc.property(commands, messagesOf([...PLAIN_WORDS, ...CONDITIONS, ...CONTRACTIONS, ...CURLY, ...UNMARKED]), assistants, (command, user, assistant) => {
      const was = oldConsented(command, { user, assistant });
      const is = consentedInChat(command, { user, assistant });
      if (is) {
        kept++;
        expect(was).toBe(true);
      } else if (was) {
        taken++;
        expect(holdsNewlyRead(user)).toBe(true);
      }
    }), RUNS);
    expect(kept).toBeGreaterThan(20);
    expect(taken).toBeGreaterThan(20);
  });

  it("answers the same for a message with none of the newly read words", () => {
    let consents = 0;
    fc.assert(fc.property(commands, messagesOf(PLAIN_WORDS), assistants, (command, user, assistant) => {
      fc.pre(!holdsNewlyRead(user));
      const was = oldConsented(command, { user, assistant });
      if (was) consents++;
      expect(consentedInChat(command, { user, assistant })).toBe(was);
    }), RUNS);
    expect(consents).toBeGreaterThan(50);
  });
});
