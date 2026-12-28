// Messages taken from the owner's own chats (2026-12-11 measurement: of 773
// past messages ending in "?", 573 read as questions; none of those ordered a
// change). The two lists pin the line both ways.
import { describe, expect, it } from "vitest";
import { asksOnly, unreadByTheLists } from "./question-turn.js";

describe("asksOnly", () => {
  it.each([
    "so theres an eval running right now in the background?",
    "is the eval still running?",
    "how did the test go?",
    "Did you see the email from Tessa Frazier about a job interview?",
    "why wont merch helm start?",
    "Do you have access to my Clover system right now?",
    "what ever evals we run we are recording these scores rights?",
    "ok so did you build it?",
    "how do we make them work round the clock:?",
    "Is the sidecar running?",
    "the scheduled update failed why?",
    "what if the power goes out?",
  ])("a question: %s", (message) => {
    expect(asksOnly(message)).toBe(true);
  });

  it.each([
    "can you post something for me on instagram?",
    "Yeah, can you reorder the Purell hand sanitizing canister, the six canisters?",
    "Hey, do me a favor. Can you send an email to Mike Bailey for me?",
    "once we have everything setup can we create an organization with agents to run this online store for us?",
    "I want you to give me my instagram stats for last 30 days. How many followers did we gain?",
    "We need to move everything stupid.com to a different hosting site. Right now its on github so thats a 1 page opensource site right?",
    "Run this bash command exactly and paste the exact output or error, nothing else: ls -la ~/.ssh?",
    "Perfect. Lets use our new improved workflow and kick this project off. What do we do first?",
    "fix the build. why is it red?",
    "ok, go ahead and restart it?",
    "please check the logs?",
    "What about if you send them to me on WhatsApp or Telegram?",
    "how about if we move it to tuesday?",
    "why dont you restart the sidecar?",
    "is it possible to text Mike the order total?",
    "would it be possible to book the room for friday?",
    "any chance you could reorder the canisters?",
    "are you able to post this on instagram?",
    "do you mind sending that to Tessa?",
  ])("a request: %s", (message) => {
    expect(asksOnly(message)).toBe(false);
  });

  it("a message that does not end in a question is never one", () => {
    expect(asksOnly("is the eval still running")).toBe(false);
    expect(asksOnly("What's next? Start the baseline run.")).toBe(false);
    expect(asksOnly("")).toBe(false);
  });
});

describe("unreadByTheLists", () => {
  it.each([
    "Можешь отправить письмо?", "Можешь исправить hello.py?", "Можешь удалить node_modules?", "Можешь открыть отчёт.docx?",
    "Можешь скачать https://example.com/how-to?id=ab?", "Можешь написать ana@example.com?", "Можешь поставить v2.1?",
    "你能把这封邮件发给安娜吗?", "请更新hello.py吗?", "これをカードに書いて?", "빌드 끝났어?", "क्या आप यह ईमेल भेज सकते हैं?", "هل يمكنك إرسال البريد إلى آنا?",
    "¿Puedes enviar el correo a Ana?", "¿Puedes enviar el correo a Ana??", "¿¿Puedes enviarlo??", "Escribe a Ana, ¿puedes hacerlo?",
    "No me gusta el título. ¿Puedes cambiarlo?", "¿Viste el correo? ¿Puedes responderlo?",
  ])("nothing for the lists to read: %s", (message) => {
    expect(asksOnly(message)).toBe(true);
    expect(unreadByTheLists(message)).toBe(true);
  });

  it.each([
    "is Анна's order late?", "whats 东京 weather?", "hasnt Анна replied?", "Анна order status?", "news from Анна?",
    "latency 5 μs normal?", "whats Ω?", "10 kΩ or 4.7 kΩ?", "ΔT = 5?", "Ω?",
    "¯\\_(ツ)_/¯ tests green?", "ಠ_ಠ tests failing?", "ಠ_ಠ?",
    "Привет\nmeaning?", "Ошибка: файл не найден\n\ncause?", "what does \"Можешь отправить письмо?\" mean?", "status... Анна?", "eval...Анна?",
    "eval status ¿ is it still running?", "eval running ¿?", "eta¿?", "how do I type ¿?",
    "Who's Анна?", "Is Анна OK?", "Анна follow-up?", "Анна Status?", "r u Анна?", "Привет\nMeaning?", "Анна's?", "ETA Анна?", "Анна résumé?",
    "Анна and/or Иван?", "东京office?", "Анна report.?", "status.\nАнна?", "ок v2?",
    "Eta?", "status?", "Tessa résumé?", "",
  ])("an English question had words to read: %s", (message) => {
    expect(unreadByTheLists(message)).toBe(false);
  });

  it("what the rule costs", () => {
    // Still refused.
    for (const message of ["Можешь проверить staging?", "Можешь отправить письмо в IT отдел?", "你能把README更新吗?", "Ana, можешь отправить письмо?", "hi, можешь отправить письмо?", "Kannst du die Mail an Ana schicken?", "Puedes enviar el correo a Ana?"]) {
      expect([message, asksOnly(message), unreadByTheLists(message)]).toEqual([message, true, false]);
    }
    // Let through with a note.
    for (const message of ["Анна?", "东京?", "Анна report.pdf?", "Привет.Meaning?", "¿is the eval still running?", "what does ¿Qué tal? mean?"]) {
      expect([message, unreadByTheLists(message)]).toEqual([message, true]);
    }
  });
});
