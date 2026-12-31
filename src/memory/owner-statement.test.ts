// Whether a message is a statement and nothing else. What is forgiven is the closed
// list at the top of owner-statement.ts; anything else is not proven.
import { describe, expect, it } from "vitest";
import { saysOnly } from "./owner-statement.js";

const GREET = "Greet Peter Marsh in Spanish";

describe("saysOnly", () => {
  it.each([
    ["greet me in Spanish", GREET],
    ["  Greet   me in SPANISH!! ", GREET],
    ["Greet me in Spanish", "Greet the user in Spanish"],
    ["Greet me in Spanish", "Greet User in Spanish"],
    ["Greet me in Spanish", "Greet the user in Spanish."],
    ["Hey, please greet me in Spanish, from now on, thank you.", GREET],
    ["Hi.\nFrom now on greet me in Spanish.\nThanks!", GREET],
    ["I want you to greet me in Spanish", GREET],
    ["I would like you to always greet me in Spanish", GREET],
    ["Please always greet me in Spanish", "Always greet Peter Marsh in Spanish"],
    ["I weigh 82.5 kilos", "User weighs 82.5 kilos"],
    ["J\u2019habite \u00e0 Paris", "J'habite \u00e0 Paris"],
    ["\u092e\u0941\u091d\u0947 \u0939\u093f\u0902\u0926\u0940 \u092a\u0938\u0902\u0926 \u0939\u0948", "\u092e\u0941\u091d\u0947 \u0939\u093f\u0902\u0926\u0940 \u092a\u0938\u0902\u0926 \u0939\u0948"],
    ["I eat meat", "User eats meat"],
    ["I'm vegan", "Peter Marsh is vegan"],
    ["I\u2019ve a dog", "User has a dog"],
    ["I carry a pen", "The user carries a pen"],
    ["I don't eat meat", "User does not eat meat"],
    ["My car is blue", "Peter Marsh's car is blue"],
    ["Never greet me in Spanish", "Never greet @Peter Marsh in Spanish"],
  ])("%s = %s", (message, statement) => expect(saysOnly(message, statement, "Peter Marsh")).toBe(true));

  it.each([
    ["Greet me in Spanish", "Always greet Peter in Spanish"],
    ["Greet me in Spanish", "Greet Ana in Spanish"],
    ["Greet me in Spanish", "Greet Marsh in Spanish"],
    ["Greet me in Spanish?", GREET],
    ["\u00abGreet me in Spanish\u00bb", GREET],
    ["`Greet me in Spanish`", GREET],
    ["Don't greet me in Spanish", GREET],
    ["Do not greet me in Spanish", GREET],
    ["No, greet me in Spanish", GREET],
    ["Greet me in Spanish, not", GREET],
    ["Greet me in Spanish...", GREET],
    ["Greet me. In Spanish", GREET],
    ["Greet me in Spanish. Greet me in Spanish", GREET],
    ["Greet me in Spanish :)", GREET],
    ["Greet me in Spa\u200bnish", GREET],
    ["You eat meat", "User eats meat"],
    ["You can't trust Ana", "The agent can't trust Ana"],
    ["Your name is Primal", "The agent's name is Primal"],
    ["Greet me in Spanish", "Greet Peter in Spanish"],
    ["Hello Kitty is my cat", "Kitty is Peter Marsh's cat"],
    ["Actually funny is my show", "Funny is Peter Marsh's show"],
    ["Never say thank you", "Never say"],
    ["Never say please", "Never say"],
    ["Never say from now on", "Never say"],
    ["Greet me in Spanish please", GREET],
    ["Greet me in Spanish lol", GREET],
    ["Greet me, Ana, in Spanish", "Greet Peter Marsh, Ana, in Spanish"],
    ["G\u0336r\u0336e\u0336e\u0336t\u0336 me in Spanish", "G\u0336r\u0336e\u0336e\u0336t\u0336 Peter Marsh in Spanish"],
    ["Greet me in Spanish\ufe0f", "Greet Peter Marsh in Spanish\ufe0f"],
    ["I eat meat", "Peter ate meat"],
    ["", ""],
    ["Greet me in Spanish", ""],
  ])("%s is not %s", (message, statement) => expect(saysOnly(message, statement, "Peter Marsh")).toBe(false));

  // Whatever stands in the message stands in the statement too: a sign copied by the model.
  it.each(["\u274C", "\u{1F6AB}", "\u{1F44E}", "~~", "\u2260", "-", "\u2014", ">", "[ ]", "(!)", "*", "#", "/", "\\", "_", "|", "=", "+", "$", "^", "<", ";", ":", "@", "'", "\"", "\u2019",
    "\u2026", "...", "..", "?", "\u00bf", "\u00a1", "\u200b", "\u200d", "\ufeff", "\u20e0", "no", "not", ", no", ", not", ", nope", ", lol", ", jk", "! no"])("nothing is proven with %s before or after", (sign) => {
    for (const around of [`${sign} #`, `# ${sign}`, `${sign}#`, `#${sign}`]) {
      if (/^(?:no|not)\b/.test(around) || /^(?:, |! )?[a-z]+#|#[a-z]/.test(around)) continue; // "No emojis" is a rule; a glued word is another word
      const [message, statement] = [around.replace("#", "Greet me in Spanish"), around.replace("#", GREET)];
      expect(saysOnly(message, statement, "Peter Marsh", true), message).toBe(false);
      expect(saysOnly(message, GREET, "Peter Marsh", true), message).toBe(false);
    }
  });

  it("a closing \"from now on\" with no mark adds nothing only to words known to be a whole rule", () => {
    expect(saysOnly("Greet me in Spanish from now on", GREET, "Peter Marsh")).toBe(false);
    expect(saysOnly("Greet me in Spanish from now on", GREET, "Peter Marsh", true)).toBe(true);
    expect(saysOnly("Greet me in Spanish thank you", GREET, "Peter Marsh", true)).toBe(false);
  });

  it.each([
    ["The user can export data", "The user can export data"], ["the user can export data", "User can export data"], ["User can export data", "User can export data"],
    ["The user can't log in", "The user can't log in"], ["The USER\u2019s car is blue", "The user's car is blue"], ["Greet the user in Spanish", "Greet the user in Spanish"],
    ["The agent can send mail", "The agent can send mail"], ["The assistant can't log in", "The assistant can't log in"], ["Assistant's name is Primal", "Assistant's name is Primal"],
    ["Peter can swim", "Peter can swim"], ["Peter's car is blue", "Peter's car is blue"],
  ])("does not show whom \"user\", \"agent\" or half a name means: %s", (message, statement) => expect(saysOnly(message, statement, "Peter Marsh")).toBe(false));

  it.each([["I can export data", "The user can export data"], ["Peter Marsh can swim", "Peter Marsh can swim"], ["Peter Marsh's car is blue", "Peter Marsh's car is blue"], ["Peterborough is cold", "Peterborough is cold"]])(
    "is shown by \"I\" and by the whole name: %s", (message, statement) => expect(saysOnly(message, statement, "Peter Marsh")).toBe(true));

  it("does not take a first name for the user, whom others may share it with", () => {
    expect(saysOnly("I can swim", "Mary can swim", "Mary Ann")).toBe(false);
    expect(saysOnly("I can swim", "Mary Ann can swim", "Mary Ann")).toBe(true);
  });

  it("reads a very long message in no time", () => {
    expect(saysOnly(`${"please, ".repeat(100_000)}greet me`, "Greet User", "")).toBe(false);
    expect(saysOnly(`${"please, ".repeat(100)}greet me`, "Greet Ana", "")).toBe(false);
  });

  it("knows the user by \"User\" alone when USER.md gives no name", () => {
    expect(saysOnly("Greet me in Spanish", "Greet the user in Spanish", "")).toBe(true);
    expect(saysOnly("Greet me in Spanish", GREET, "")).toBe(false);
  });
});
