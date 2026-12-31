import { expect, it } from "vitest";
import { areOpposites } from "./fact-opposites.js";

it.each([
  ["User can swim", "User can't swim"], ["User can swim", "The user CAN’T  swim."], ["User can swim", "User cannot swim"], ["User can swim", "User can not swim"],
  ["User smokes", "User doesn't smoke"], ["User smokes", "User does not smoke anymore"], ["User watches football", "User doesn't watch football"], ["User studies law", "User doesn't study law"],
  ["User has a car", "User doesn't have a car"], ["User has a car", "User has no car"], ["User has allergies", "User has no allergies"],
  ["User is married", "User isn't married"], ["User is married", "User is no longer married"], ["User plays the piano", "User no longer plays the piano"],
  ["Peter eats fish at work", "Peter never eats fish at work"], ["Always greet Peter in Spanish", "Never greet Peter in Spanish"],
  ["Greet Peter in Spanish", "Do not greet Peter in Spanish"], ["Greet Peter in Spanish", "Don't greet Peter in Spanish"],
  ["User lives at 12 Oak Street", "User lives at 14 Oak Street"], ["User lives at 12", "User lives at 14"],
])("%s | %s", (a, b) => {
  expect([areOpposites(a, b), areOpposites(b, a)]).toEqual([true, true]);
});

// Anything else may leave both true, or is not known here: no opposite.
it.each([
  ["User can swim", "User can swim"], ["User can swim", "User can't swim in the sea"], ["User can swim", "User can't dive"],
  ["User never eats fish", "User doesn't eat fish"], ["User eats fish", "User doesn't always eat fish"], ["User can't not swim", "User can't swim"],
  ["Odalys is Sam's cousin", "Odalys texted Sam and never explained"], ["User likes tea", "User likes coffee"],
  ["User called Ana", "User did not call Ana"], ["User was at home", "User was not at home"], ["User ate breakfast", "User ate no breakfast"],
  ["User sleeps well", "User hardly sleeps well"], ["User has 2 cats", "User has 3 cats"], ["User takes 5 mg", "User takes 10 mg"],
  ["User lives at 12 Oak Street", "User lives at 14 Elm Street"], ["User lives in Austin", "User lives in Texas"], ["User smokes", "User doesn't smoke?"],
  ["Der Nutzer raucht", "Der Nutzer raucht nicht"], ["Peter come pescado", "Peter no come pescado"],
])("not %s | %s", (a, b) => {
  expect([areOpposites(a, b), areOpposites(b, a)]).toEqual([false, false]);
});
