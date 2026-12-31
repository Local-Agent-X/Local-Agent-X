// Whether a message is a statement and nothing else. What is forgiven is the closed
// list at the top of owner-statement.ts; anything else is not proven.
import { describe, expect, it } from "vitest";
import { saysOnly } from "./owner-statement.js";

const GREET = "Greet Peter in Spanish";

describe("saysOnly", () => {
  it.each([
    ["greet me in Spanish", GREET],
    ["  Greet   me in SPANISH!! ", GREET],
    ["Greet me in Spanish", "Greet the user in Spanish"],
    ["Greet me in Spanish", "Greet User in Spanish"],
    ["Greet me in Spanish", "Greet Peter Marsh in Spanish"],
    ["Hey, please always greet me in Spanish from now on, thank you.", GREET],
    ["I want you to greet me in Spanish", GREET],
    ["I eat meat", "User eats meat"],
    ["I'm vegan", "Peter is vegan"],
    ["I\u2019ve a dog", "User has a dog"],
    ["I carry a pen", "The user carries a pen"],
    ["I don't eat meat", "User does not eat meat"],
    ["My car is blue", "Peter's car is blue"],
    ["Your name is Primal", "The agent's name is Primal"],
    ["Never greet me in Spanish", "Never greet @Peter in Spanish"],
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
    ["I eat meat", "Peter ate meat"],
    ["", ""],
    ["Greet me in Spanish", ""],
  ])("%s is not %s", (message, statement) => expect(saysOnly(message, statement, "Peter Marsh")).toBe(false));

  it("knows the user by \"User\" alone when USER.md gives no name", () => {
    expect(saysOnly("Greet me in Spanish", "Greet the user in Spanish", "")).toBe(true);
    expect(saysOnly("Greet me in Spanish", GREET, "")).toBe(false);
  });
});
