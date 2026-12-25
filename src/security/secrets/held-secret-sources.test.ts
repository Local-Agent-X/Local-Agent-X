// A credential the app holds is registered under a source that says so. Left
// out, the source is `seen`, the standing of a value the output masker only
// guessed at: `write` puts it in a file, and a command line may carry it once
// the user has typed it. The app's own token was registered so until 2026-12-25.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { appSecretSource, envSecretSource, heldSecretsIn, isHeldSecret, keepOnlyFromSource, knownSecretValues, registerRedactedSecretValue, unregisterRedactedSecretValue } from "./known-secrets.js";

const SRC = fileURLToPath(new URL("../..", import.meta.url));
/** The one caller that registers a value nobody vouches for: the output masker. */
const MASKER = "data-lineage/secret-values.ts";

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? sources(join(dir, e.name)) : e.name.endsWith(".ts") && !/\.(?:test|test-helper)\.ts$/.test(e.name) ? [join(dir, e.name)] : []);
}

describe("who vouches for a registered value", () => {
  it("every registration in the app but the output masker's names its source", () => {
    const calls = sources(SRC).flatMap((file) => {
      const name = relative(SRC, file).replace(/\\/g, "/");
      return [...readFileSync(file, "utf-8").matchAll(/(?<!function )registerRedactedSecretValue\((.*)\);/g)].map((m) => ({ name, args: m[1] }));
    });
    expect(calls.length).toBeGreaterThan(5);
    expect(calls.filter((c) => !c.args.includes(", ")).map((c) => c.name)).toEqual([MASKER]);
  });

  const TOKEN = "3f9c1a7be2d04685a1c97be04f6d2e83";
  afterEach(() => { unregisterRedactedSecretValue(TOKEN); unregisterRedactedSecretValue(TOKEN, appSecretSource("operator-token")); });

  it("a held value stays held once an output showed it too; a seen one is not held", () => {
    registerRedactedSecretValue(TOKEN);
    expect(heldSecretsIn(`token ${TOKEN}`)).toEqual([]);
    registerRedactedSecretValue(TOKEN, appSecretSource("operator-token"));
    expect(isHeldSecret(TOKEN)).toBe(true);
    expect(heldSecretsIn(`token ${TOKEN}`)).toEqual([{ value: TOKEN, sources: [appSecretSource("operator-token")] }]);
    expect(heldSecretsIn("no token")).toEqual([]);
  });

  it("a source withdraws what it no longer holds, and no one else's claim", () => {
    const [a, b] = [envSecretSource("/a/.env"), envSecretSource("/b/.env")];
    for (const source of [a, b]) registerRedactedSecretValue(TOKEN, source);
    keepOnlyFromSource(a, new Set());
    expect(knownSecretValues()).toContain(TOKEN);
    keepOnlyFromSource(b, new Set([TOKEN]));
    expect(knownSecretValues()).toContain(TOKEN);
    keepOnlyFromSource(b, new Set());
    expect(knownSecretValues()).not.toContain(TOKEN);
  });
});
