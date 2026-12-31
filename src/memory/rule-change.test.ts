import { expect, it } from "vitest";
import { mayBeChangedRule, saysOtherLanguage } from "./rule-change.js";

it.each([
  ["Reply in English", "Reply in German"], ["Always reply in English", "Reply in any language"], ["Respond in French", "Please always answer in Brazilian Portuguese"],
  ["Always reply to Peter in English", "Reply to Peter in German."],
])("one language takes the other's place: %s, %s", (a, b) => {
  expect([saysOtherLanguage(a, b), saysOtherLanguage(b, a)]).toEqual([true, true]);
});

it.each([
  ["Reply in English", "Always reply in English"], ["Reply in English", "Reply in bullets"], ["Reply in English", "Reply to Ana in German"], ["Reply in English", "Reply in German at work"],
  ["Reply in English", "Never reply in German"], ["Never reply in English", "Never reply in German"], ["Reply in English", "Speak German"], ["User replies in English", "User replies in German"], ["Reply in English", "Reply in English and German"],
])("is not known of %s, %s", (a, b) => {
  expect([saysOtherLanguage(a, b), saysOtherLanguage(b, a)]).toEqual([false, false]);
});

it.each([["Use metric units", "Use imperial units", true], ["Keep answers short", "Please keep answers formal", true], ["Reply in bullets", "Reply in prose", true],
  ["Reply in English", "Reply in bullets", false], ["Reply in English", "Reply in detail", false], ["Reply in English", "Reply in German", false], ["Always reply in kind", "Reply in Klingon", false],
  ["Use emojis", "Use tables", false], ["Avoid long answers", "Avoid short answers", false], ["Never use long words", "Never use rude words", false], ["Use metric units", "Quote metric units", false],
  ["Use metric units", "Use metric units", false], ["Use metric units", "Use metric units always", false],
])("a rule may be changed where one word of it is: %s, %s: %s", (a, b, may) => {
  expect([mayBeChangedRule(a, b), mayBeChangedRule(b, a)]).toEqual([may, may]);
});
