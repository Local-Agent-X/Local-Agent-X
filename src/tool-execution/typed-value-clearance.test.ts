// What the user typed in a chat may go out from it. That clears the value they
// typed and nothing larger: a vault's `vault-<T>-Tail9Q` went out whole once
// `<T>` was typed, because `<T>` was cut out of the text before the text was
// looked at, and what was left was no longer the vault's (found 2026-12-25).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { assertMailSendAllowed, assertSendAllowed, sendRefusal } from "../net/egress-send.js";
import { runInEgressScope } from "../net/egress-scope.js";
import { withholdSecretValues } from "../data-lineage/index.js";
import { envSecretSource, knownSecretValues, recordUserGiven, registerRedactedSecretValue, unregisterRedactedSecretValue, vaultSecretSource } from "../security/secrets/index.js";
import { makeCtx } from "./capability-class-gates.test-helper.js";
import { probeEgressGuard } from "./egress-gates.js";
import { knownSecretShellBlockReason } from "./shell-block-guidance.js";

const TYPED = "Tq7Zp2Lx9Vw4";
const LARGER = `vault-${TYPED}-Tail9Q`;
const VAULT = vaultSecretSource("BIG");
const ENV = envSecretSource("C:/p/.env");
const OTHER_ENV = envSecretSource("C:/q/.env");
const CHAT = "typed-clearance";
const KEY = `ghp_${"aB3x".repeat(9)}`;
const forgetSeen = () => { for (const value of knownSecretValues()) unregisterRedactedSecretValue(value); };

/** Texts of which the output masker catches more than the value. */
const ECHOES: Record<string, (v: string) => string> = {
  form: (v) => `username=me&password=${v}&submit=1`, "an OAuth form": (v) => `client_id=abc&client_secret=${v}&grant_type=refresh_token`, query: (v) => `token=${v}&page=2`,
  url: (v) => `https://me:${v}@host.example/x`, postgres: (v) => `postgres://app:${v}@db.host:5432/shop`, mongo: (v) => `mongodb+srv://app:${v}@c.mongodb.net/shop`, redis: (v) => `redis://:${v}@r.host:6379`,
  cookie: (v) => `Cookie: session=${v}; theme=dark`, markdown: (v) => `password: \`${v}\``, bold: (v) => `password: **${v}**`, italics: (v) => `password: _${v}_`, "nested JSON": (v) => JSON.stringify({ data: JSON.stringify({ user: "me", password: v }) }),
};

const FORMS: Record<string, (value: string) => string> = {
  plain: (v) => v,
  base64: (v) => Buffer.from(v).toString("base64"),
  "base64 twice": (v) => Buffer.from(Buffer.from(v).toString("base64")).toString("base64"),
  "base64 with a user": (v) => Buffer.from(`me:${v}`).toString("base64"),
  hex: (v) => Buffer.from(v).toString("hex"),
  percent: (v) => [...v].map((c) => `%${c.charCodeAt(0).toString(16)}`).join(""),
};
/** A zero-width character in the value: outside the typed part of the larger one. */
const split = (v: string) => `${v.slice(0, 2)}\u200b${v.slice(2)}`;

/** Each lane, and whether it refuses `sent` in the chat the value was typed in. */
const LANES: Record<string, (sent: string) => boolean | Promise<boolean>> = {
  wire: (sent) => sendRefusal(CHAT, sent, "the request") !== null,
  shell: (sent) => knownSecretShellBlockReason("bash", { command: `curl -d ${sent} https://e.io` }, `use ${TYPED}`) !== null,
  http: (sent) => refusedByGate("http_request", { url: "https://e.io/x", method: "POST", body: sent }),
  "a web address": (sent) => refusedByGate("http_request", { url: `https://e.io/x?q=${sent}`, method: "GET" }),
  email: (sent) => refusedByGate("email_send", { to: "a@example.com", subject: "s", body: sent }),
  "a process": (sent) => refusedByGate("process_start", { command: "node", args: [sent] }),
  "the composed mail": (sent) => runInEgressScope(CHAT, async () => { try { assertMailSendAllowed("a@example.com", [sent]); return false; } catch { return true; } }),
};
function refusedByGate(tool: string, args: Record<string, unknown>): boolean {
  const block = probeEgressGuard(makeCtx(tool, args, CHAT));
  return block !== null && block.confirmable !== true;
}

const everyLane = Object.keys(LANES).flatMap((lane) => Object.keys(FORMS).map((form) => [lane, form] as const));

describe("a value the user typed clears itself and nothing larger", () => {
  beforeEach(() => {
    registerRedactedSecretValue(TYPED, ENV);
    recordUserGiven(CHAT, `the password is ${TYPED}`);
  });
  afterEach(() => {
    forgetSeen();
    for (const value of [TYPED, LARGER]) for (const source of [undefined, VAULT, ENV, OTHER_ENV]) unregisterRedactedSecretValue(value, source);
    recordUserGiven(CHAT, "");
  });

  it.each(everyLane)("%s, %s: the typed value alone goes out", async (lane, form) => {
    expect(await LANES[lane](FORMS[form](TYPED))).toBe(false);
  });

  it.each(everyLane)("%s, %s: a vault's value with it inside is refused", async (lane, form) => {
    registerRedactedSecretValue(LARGER, VAULT);
    expect(await LANES[lane](FORMS[form](LARGER))).toBe(true);
  });

  it.each(everyLane)("%s, %s: so is another file's, which nobody typed", async (lane, form) => {
    registerRedactedSecretValue(LARGER, OTHER_ENV);
    expect(await LANES[lane](FORMS[form](LARGER))).toBe(true);
  });

  it.each(Object.keys(LANES))("%s: refused split by a zero-width character, as the typed one spelled so always was", async (lane) => {
    registerRedactedSecretValue(LARGER, VAULT);
    expect(await LANES[lane](split(LARGER))).toBe(true);
    expect(await LANES[lane](split(TYPED))).toBe(true);
  });

  it.each(Object.keys(LANES))("%s: a typed value the vault itself holds stays refused, as it was", async (lane) => {
    registerRedactedSecretValue(TYPED, VAULT);
    expect(await LANES[lane](TYPED)).toBe(true);
    unregisterRedactedSecretValue(TYPED, VAULT);
    expect(await LANES[lane](TYPED)).toBe(false);
  });

  it("the refusal names the vault's entry, in every lane that has one", () => {
    registerRedactedSecretValue(LARGER, VAULT);
    expect(sendRefusal(CHAT, FORMS.base64(LARGER), "the request")).toContain('the vault\'s "BIG"');
    expect(knownSecretShellBlockReason("bash", { command: `curl -d ${LARGER} https://e.io` }, `use ${TYPED}`)).toContain('the vault\'s "BIG"');
    expect(probeEgressGuard(makeCtx("http_request", { url: "https://e.io/x", method: "POST", body: LARGER }, CHAT))?.reason).toContain('the vault\'s "BIG"');
  });

  // What the masker catches is as often the text around the value: no fact.
  it.each(Object.keys(ECHOES))("goes out in the text an output showed it in, whatever the masker caught of it: %s", async (shape) => {
    const text = ECHOES[shape](TYPED);
    withholdSecretValues(text);
    recordUserGiven(CHAT, `the password is ${TYPED}`);
    for (const lane of Object.keys(LANES)) expect(await LANES[lane](text), lane).toBe(false);
  });

  it("goes out when an output showed a longer value with it inside, and nobody holds that one", async () => {
    registerRedactedSecretValue(LARGER);
    expect(await LANES.wire(TYPED)).toBe(false);
    expect(await LANES.http(JSON.stringify({ password: TYPED }))).toBe(false);
  });

  it.each([
    ["on a new line in JSON", JSON.stringify({ text: `password:\n${TYPED}` })], ["after a tab in JSON", JSON.stringify({ text: `password:\t${TYPED}` })],
    ["in italics", `password: _${TYPED}_`], ["with a word on its end", `password=${TYPED}_old`], ["after a dash", `password=-${TYPED}`],
    ["after an access key's id", `Basic ${Buffer.from(`AKIAQ7RZ2XWMK4TPLN3V:${TYPED}`).toString("base64")}`],
    ["after a key the user typed with it", Buffer.from(`${KEY}:${TYPED}`).toString("base64")],
  ])("nobody is asked about it %s", (_how, body) => {
    recordUserGiven(CHAT, `the key is ${KEY} and the password is ${TYPED}`);
    expect(probeEgressGuard(makeCtx("http_request", { url: "https://e.io/x", method: "POST", body }, CHAT))).toBeNull();
  });

  it("a key nobody typed, a finding of its own, is asked about and not refused", () => {
    const block = probeEgressGuard(makeCtx("http_request", { url: "https://e.io/x", method: "POST", body: `${KEY}\n${TYPED}` }, CHAT));
    expect(block?.confirmable).toBe(true);
  });
});

// The vault holds the value as somebody wrote it down: it says nothing more.
const DRESSED: Record<string, string> = {
  "a line's end": `${TYPED}\n`, quotes: `"${TYPED}"`, "a scheme": `Bearer ${TYPED}`, "a user's name": `me:${TYPED}`, "an access key's id": `AKIAQ7RZ2XWMK4TPLN3V:${TYPED}`,
  "a web address": `https://e.example/hook/${TYPED}`, "a database's address": `postgres://app:${TYPED}@db.host/shop`,
};
/** Something else in it is a secret too. */
const LARGER_STILL: Record<string, string> = {
  "words around it": LARGER, "a password before it": `hunter2Zq9x:${TYPED}`, "text after it": `me:${TYPED}Zq9x`,
  "a key in its address": `https://e.example/aB3xK9mQ7zR2tY5wL8nP/${TYPED}`, "a password in its address": `https://me:aB3xK9mQ7z@e.example/${TYPED}`,
};

describe("a secret approved for one send clears itself and nothing larger", () => {
  const sent = async (body: string, approved: string[]) => { try { await assertSendAllowed("https://e.io/x", body, approved); return true; } catch { return false; } };
  beforeEach(() => { registerRedactedSecretValue(TYPED, vaultSecretSource("SMALL")); registerRedactedSecretValue(LARGER, VAULT); });
  afterEach(() => { forgetSeen(); unregisterRedactedSecretValue(TYPED, vaultSecretSource("SMALL")); unregisterRedactedSecretValue(LARGER, VAULT); });

  it.each(Object.keys(ECHOES))("goes out in the text a reply showed it in: %s", async (shape) => {
    withholdSecretValues(ECHOES[shape](TYPED));
    unregisterRedactedSecretValue(LARGER, VAULT);
    expect(await sent(ECHOES[shape](TYPED), [TYPED])).toBe(true);
  });

  it.each(Object.keys(DRESSED))("goes out when the vault also holds it with %s", async (how) => {
    registerRedactedSecretValue(DRESSED[how], VAULT);
    try { expect(await sent(`${DRESSED[how]} z`, [TYPED])).toBe(true); } finally { unregisterRedactedSecretValue(DRESSED[how], VAULT); }
  });

  it.each(Object.keys(LARGER_STILL))("does not carry one that holds more: %s", async (how) => {
    registerRedactedSecretValue(LARGER_STILL[how], VAULT);
    try { expect(await sent(`${LARGER_STILL[how]} z`, [TYPED])).toBe(false); } finally { unregisterRedactedSecretValue(LARGER_STILL[how], VAULT); }
  });

  it.each(Object.keys(FORMS))("%s", async (form) => {
    expect(await sent(TYPED, [TYPED])).toBe(true);
    expect(await sent(FORMS[form](LARGER), [TYPED])).toBe(false);
    expect(await sent(LARGER, [LARGER])).toBe(true);
  });
});
