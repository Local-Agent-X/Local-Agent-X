// The maskers for chat display, memory and logs hide what their row says: with
// a cell emptied, that kind stays in the text and the rest does not.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SecretEffect, SecretEvidence } from "./evidence.js";

const emptied = vi.hoisted(() => new Set<string>());
vi.mock("./evidence.js", async (original) => {
  const real = await original<typeof import("./evidence.js")>();
  return { ...real, hasSecretEffect: (of: SecretEvidence, effect: SecretEffect) => !emptied.has(`${effect} ${of}`) && real.hasSecretEffect(of, effect) };
});
const { redact } = await import("./credential-patterns.js");
const { maskErrorText } = await import("./error-text-mask.js");
const { redactKnownSecrets, registerRedactedSecretValue, unregisterRedactedSecretValue, vaultSecretSource } = await import("./known-secrets.js");

const BODY = "aB3xK9mQ7zR2tY5wL8nP4vC6hJ1fD0gS";
const TEXTS: Partial<Record<SecretEvidence, string>> = {
  exact: `gsk_${BODY}${BODY.slice(0, 20)}`,
  format: `AKIAQ7RZ2XWMK4TPLN3V`,
  marker: "-----BEGIN CERTIFICATE-----",
  connection: "postgres://app:hunter2x@db.host/shop",
  label: "greeting password=blue7Horse9Kite",
};
afterEach(() => emptied.clear());

describe("redact asks hide:display", () => {
  it.each(Object.keys(TEXTS) as SecretEvidence[])("%s", (evidence) => {
    const text = TEXTS[evidence]!;
    expect(redact(text)).not.toBe(text);
    // A connection's password is a "Password in URL" to the label's row too.
    for (const e of evidence === "connection" ? ["connection", "label"] : [evidence]) emptied.add(`hide:display ${e}`);
    expect(redact(text)).toBe(text);
  });
});

describe("redactKnownSecrets asks hide:known, and maskErrorText hide:error-text", () => {
  const VALUE = "correct-Horse7battery";
  const VAULT = vaultSecretSource("DB");
  afterEach(() => { unregisterRedactedSecretValue(VALUE); unregisterRedactedSecretValue(VALUE, VAULT); });

  it("a value an output only showed, and one the vault holds", () => {
    registerRedactedSecretValue(VALUE);
    emptied.add("hide:known seen").add("hide:error-text seen");
    expect([redactKnownSecrets(VALUE), maskErrorText(VALUE)]).toEqual([VALUE, VALUE]);
    registerRedactedSecretValue(VALUE, VAULT);
    expect(redactKnownSecrets(VALUE)).not.toContain(VALUE);
    expect(maskErrorText(VALUE)).not.toContain(VALUE);
  });

  it("a label in an error", () => {
    expect(maskErrorText("token: aB3x9mQ7")).not.toContain("aB3x9mQ7");
    emptied.add("hide:error-text label");
    expect(maskErrorText("token: aB3x9mQ7")).toBe("token: aB3x9mQ7");
    expect(maskErrorText(`refused sk-${BODY}`)).not.toContain(BODY);
  });
});
