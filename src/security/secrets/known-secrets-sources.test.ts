// Each registered value carries who vouches for it. A vault entry withdraws
// only its own claim on delete or overwrite; a value some channel has already
// treated as a secret (masked out of output, typed into a page) stays one.
// Before sources, unregisterRedactedSecretValue existed for "rotation or
// deletion" but nothing called it: a deleted vault secret stayed masked and
// egress-blocked for the life of the process.
import { afterEach, describe, expect, it } from "vitest";
import { knownSecretsIn, knownSecretValues, redactKnownSecrets, registerRedactedSecretValue, unregisterRedactedSecretValue, vaultSecretSource } from "./known-secrets.js";

const V = "Vault-Held-Secret-Value-9x7";
const SOURCES = ["seen", vaultSecretSource("A"), vaultSecretSource("B")];

afterEach(() => { for (const s of SOURCES) unregisterRedactedSecretValue(V, s); });

describe("a registered value stays while any source vouches for it", () => {
  it("leaves only when the last vault entry holding it withdraws", () => {
    registerRedactedSecretValue(V, vaultSecretSource("A"));
    registerRedactedSecretValue(V, vaultSecretSource("B"));
    unregisterRedactedSecretValue(V, vaultSecretSource("A"));
    expect(knownSecretValues()).toContain(V);
    unregisterRedactedSecretValue(V, vaultSecretSource("B"));
    expect(knownSecretValues()).not.toContain(V);
  });

  it("outlives the vault entry when a channel has also treated it as a secret", () => {
    registerRedactedSecretValue(V, vaultSecretSource("A"));
    registerRedactedSecretValue(V);
    unregisterRedactedSecretValue(V, vaultSecretSource("A"));
    expect(knownSecretValues()).toContain(V);
  });

  it("an unregister without a source cannot pull a value the vault still holds", () => {
    registerRedactedSecretValue(V, vaultSecretSource("A"));
    unregisterRedactedSecretValue(V);
    expect(knownSecretValues()).toContain(V);
  });
});

describe("finding registered values by their first characters", () => {
  const escaped = (value: string) => [...value].flatMap((c) => c.split("")).map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`).join("");

  it("finds one whose fourth character is half of a pair, written out or escaped", () => {
    for (const value of ["abc\u{1f389}-secret-1", "abc\ud83c-secret-1", "a\"<\u00e9-secret-1", "\\u003c-secret-1"]) {
      registerRedactedSecretValue(value, SOURCES[1]);
      try {
        for (const form of [value, JSON.stringify(value).slice(1, -1), escaped(value), escaped(value).toUpperCase().replace(/U/g, "u")]) {
          expect(redactKnownSecrets(`x ${form} y`), form).toBe("x [REDACTED_SECRET] y");
        }
      } finally { unregisterRedactedSecretValue(value, SOURCES[1]); }
      expect(redactKnownSecrets(value)).toBe(value);
    }
  });

  it("still finds one after another that starts alike is withdrawn", () => {
    const other = `${V}-and-more`;
    registerRedactedSecretValue(V, SOURCES[1]);
    registerRedactedSecretValue(other, SOURCES[1]);
    expect(knownSecretsIn(`a ${other} b`)).toEqual([other, V]);
    unregisterRedactedSecretValue(other, SOURCES[1]);
    expect(knownSecretsIn(`a ${other} b`)).toEqual([V]);
    unregisterRedactedSecretValue(V, SOURCES[1]);
    expect(knownSecretsIn(`a ${other} b`)).toEqual([]);
  });
});
