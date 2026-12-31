import { expect, it } from "vitest";
import { areOpposites, isExactOpposite } from "./fact-opposites.js";

/** Filed under Peter, as every fact that names him is. */
const both = (a: string, b: string, entities = ["peter"]) => [areOpposites({ content: a, entities }, { content: b, entities }), areOpposites({ content: b, entities }, { content: a, entities })];

it.each([
  ["User can swim", "User can't swim"], ["User can swim", "The user CAN’T  swim."], ["User can swim", "User cannot swim"], ["User can swim", "User can not swim"],
  ["User smokes", "User doesn't smoke"], ["User smokes", "User does not smoke anymore"], ["User watches football", "User doesn't watch football"], ["User studies law", "User doesn't study law"],
  ["User has a car", "User doesn't have a car"], ["User is married", "User isn't married"], ["User is married", "User is not married"],
  ["Peter eats fish at work", "Peter never eats fish at work"], ["Peter always eats fish at work", "Peter never eats fish at work"], ["The agent greets in Spanish", "The agent never greets in Spanish"],
])("%s | %s", (a, b) => {
  expect(both(a, b)).toEqual([true, true]);
});

it("knows a subject of several words by the name on file", () => {
  expect(both("Ana Maria can swim", "Ana Maria can't swim", ["ana-maria"])).toEqual([true, true]);
  expect(both("Ana Maria can swim", "Ana Maria can't swim", ["ana"])).toEqual([false, false]);
  expect(both("Peter can swim", "Peter can't swim", [])).toEqual([false, false]);
});

// The negation is about something the statement only mentions, or nothing says whose it is.
it.each([
  ["Peter has a friend who can swim", "Peter has a friend who can't swim"], ["Peter has a cousin who drinks", "Peter has a cousin who doesn't drink"],
  ["User has a son who is married", "User has a son who is not married"], ["User has a car that runs", "User has a car that doesn't run"],
  ["User has clients who always pay on time", "User has clients who never pay on time"], ["User likes the song Stop", "User likes the song Don't Stop"],
  ["Always on Sunday", "Never on Sunday"], ["User's son can swim", "User's son can't swim"], ["Greet Peter in Spanish", "Do not greet Peter in Spanish"],
  ["Greet Peter in Spanish", "Never greet Peter in Spanish"], ["Peter and Ana are married", "Peter and Ana aren't married"],
])("not the main clause's: %s | %s", (a, b) => {
  expect(both(a, b)).toEqual([false, false]);
});

// Anything else may leave both true, or is not known here: no opposite.
it.each([
  ["User works on 911 engines", "User works on 944 engines"], ["User works on 737 jets", "User works on 777 jets"], ["User works at 9 on Mondays", "User works at 10 on Mondays"],
  ["User lives at 12 Oak Street", "User lives at 14 Oak Street"], ["User has a car", "User has no car"], ["User is married", "User is no longer married"],
  ["User can swim", "User can swim"], ["User can swim", "User can't swim in the sea"], ["User can swim", "User can't dive"],
  ["User never eats fish", "User doesn't eat fish"], ["User eats fish", "User doesn't always eat fish"], ["User can't not swim", "User can't swim"],
  ["Odalys is Sam's cousin", "Odalys texted Sam and never explained"], ["User likes tea", "User likes coffee"],
  ["User called Ana", "User did not call Ana"], ["User was at home", "User was not at home"], ["User ate breakfast", "User ate no breakfast"],
  ["User sleeps well", "User hardly sleeps well"], ["User has 2 cats", "User has 3 cats"], ["User takes 5 mg", "User takes 10 mg"],
  ["User lives at 12 Oak Street", "User lives at 14 Elm Street"], ["User lives in Austin", "User lives in Texas"], ["User smokes", "User doesn't smoke?"],
  ["Der Nutzer raucht", "Der Nutzer raucht nicht"], ["Peter come pescado", "Peter no come pescado"],
])("not %s | %s", (a, b) => {
  expect(both(a, b)).toEqual([false, false]);
});

it.each([
  ["Greet Peter in Spanish", "Never greet Peter in Spanish"], ["greet Peter in Spanish.", "Do not greet Peter in Spanish!"], ["Greet Peter in Spanish", "Don’t  greet Peter in Spanish"],
  ["Always greet Peter in Spanish", "Never greet Peter in Spanish"], ["Please greet Peter in Spanish", "Never greet Peter in Spanish"], ["Greet Peter in Spanish", "Please never greet Peter in Spanish"],
  ["Please always greet Peter in Spanish", "From now on, don’t greet Peter in Spanish"], ["I'd like you to greet Peter in Spanish", "I want you to never greet Peter in Spanish"],
  ["Avoid emojis", "Don't avoid emojis"], ["Please avoid emojis", "Never avoid emojis"], ["Always reply in English", "Don't always reply in English"], ["Keep answers short", "Don't keep answers short"],
  ["Use emojis", "Avoid emojis"], ["use emojis.", "Please avoid using emojis"], ["You can use emojis again", "Avoid emojis"], ["You can use emojis again", "Never use emojis"], ["Feel free to use emojis", "Don't use emojis"], ["Say it again", "Never say it again"],
  ["Saludar a Peter en español", "Nunca saludar a Peter en español"], ["Étudier le soir", "never étudier le soir"],
])("%s is what %s forbids", (rule, prohibition) => {
  expect([isExactOpposite(rule, prohibition), isExactOpposite(prohibition, rule)]).toEqual([true, false]);
});

it.each([
  "Greet Peter in Spanish ❌", "🚫 Greet Peter in Spanish", "Greet Peter in Spanish 👎", "~~Greet Peter in Spanish~~", "≠ Greet Peter in Spanish", "Greet Peter in Spanish, no", "Greet Peter in Spanish - no",
  "Greet Peter in Spanish 🙄", "> Greet Peter in Spanish", "[ ] Greet Peter in Spanish", "Greet Peter in Spanish (!)", "No, greet Peter in Spanish", "Greet Peter in Spanish?", "Greet, Peter, in Spanish",
  "G\u0336r\u0336eet Peter in Spanish", "Greet Peter in Spanish\u20e0", "Greet Peter\u200b in Spanish", "Greet Peter always in Spanish", "Always Greet Peter in Spanish", "Greet Peter in Spanish...", "Never greet Peter in Spanish",
  "Greet Peter\nin Spanish", "Nunca greet Peter in Spanish", "- Greet Peter in Spanish", "Greet Peter in Spanish x", "Stop greet Peter in Spanish",
])("is not exact: %s", (rule) => {
  expect(isExactOpposite(rule, "Never greet Peter in Spanish")).toBe(false);
});

it.each([
  ["Nunca saludar a Peter en español", "No saludar a Peter en español"], ["No saludar a Peter en español", "Nunca saludar a Peter en español"], ["Nunca saludar a Peter", "No nunca saludar a Peter"],
  ["Saludar a Peter en español", "No saludar a Peter en español"], ["Doubt is my favourite band", "No Doubt is my favourite band"], ["7 is my locker", "No 7 is my locker"], ["One knows", "No one knows"],
  ["Eat Alone is a book I own", "Never Eat Alone is a book I own"], ["Google people", "Never Google people"], ["GREET PETER", "NEVER GREET PETER"], ["पीटर को नमस्ते", "never पीटर को नमस्ते"],
  ["Avoid emojis and avoid tables", "Don't avoid emojis and avoid tables"], ["Never always greet Peter", "Don't never always greet Peter"], ["Eat gluten", "Avoid gluten"], ["Use emojis at work", "Avoid emojis"], ["You can use emojis today", "Avoid emojis"], ["Use Emojis is a book", "Avoid Emojis is a book"], ["You can never use emojis", "Never use emojis"],
  ["Never greet Peter", "Never never greet Peter"], ["Peter has a friend who is married", "Peter has a friend who is not married"], ["", "Never"], ["Greet Peter in Spanish", "Never greet Peter in Spanish ❌"],
])("nor is %s of %s", (rule, prohibition) => {
  expect(isExactOpposite(rule, prohibition)).toBe(false);
});

it("still reads a prohibition in words that only run into a name: a known limit", () => {
  expect(isExactOpposite("Disturb mode is on", "Do not disturb mode is on")).toBe(true);
});
