import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { BrowserContext } from "playwright";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keepSignInsOf, mergeSignIns, rememberSignIns, savedSignIns } from "./saved-sign-ins.js";

type State = ReturnType<typeof savedSignIns>;
const cookie = (name: string, value = "1", domain = "a.test"): State["cookies"][number] =>
  ({ name, value, domain, path: "/", expires: -1, httpOnly: true, secure: true, sameSite: "Lax" });
const state = (...cookies: State["cookies"]): State => ({ cookies, origins: [] });
const contextWith = (now: State) => ({ storageState: async () => now }) as unknown as BrowserContext;

let dir: string;
const before = process.env.LAX_DATA_DIR;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "lax-sign-ins-")); process.env.LAX_DATA_DIR = dir; });
afterEach(() => {
  if (before === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = before;
  rmSync(dir, { recursive: true, force: true });
});

describe("mergeSignIns", () => {
  it("keeps what another chat saved while this one was open", () => {
    const merged = mergeSignIns(state(cookie("theirs")), state(), state(cookie("mine")));
    expect(merged.cookies.map((c) => c.name).sort()).toEqual(["mine", "theirs"]);
  });
  it("a sign-out here removes the sign-in, and only that one", () => {
    const seed = state(cookie("a"), cookie("b"));
    expect(mergeSignIns(seed, seed, state(cookie("b"))).cookies.map((c) => c.name)).toEqual(["b"]);
  });
  it("does not bring back an entry this chat never touched and another signed out of", () => {
    const seed = state(cookie("a"));
    expect(mergeSignIns(state(), seed, seed).cookies).toEqual([]);
  });
  it("tells one site's cookie from another's of the same name", () => {
    const merged = mergeSignIns(state(cookie("sid", "x", "a.test")), state(), state(cookie("sid", "y", "b.test")));
    expect(merged.cookies).toHaveLength(2);
  });
});

describe("rememberSignIns", () => {
  it("saves to a file the next browser starts from", async () => {
    const context = contextWith(state(cookie("sid", "ok")));
    keepSignInsOf(context, savedSignIns());
    await rememberSignIns(context);
    expect(savedSignIns().cookies).toMatchObject([{ name: "sid", value: "ok" }]);
    if (process.platform !== "win32") expect(statSync(join(dir, "browser-signed-in-state.json")).mode & 0o777).toBe(0o600);
  });
  it("two chats saving at once both keep their sign-in", async () => {
    const one = contextWith(state(cookie("one"))), two = contextWith(state(cookie("two")));
    keepSignInsOf(one, state()); keepSignInsOf(two, state());
    await Promise.all([rememberSignIns(one), rememberSignIns(two)]);
    expect(savedSignIns().cookies.map((c) => c.name).sort()).toEqual(["one", "two"]);
  });
  it("saves nothing from a context it was not told to keep", async () => {
    await rememberSignIns(contextWith(state(cookie("private"))));
    expect(savedSignIns().cookies).toEqual([]);
  });
  it("an unreadable file means signed out, not a browser that will not open", () => {
    writeFileSync(join(dir, "browser-signed-in-state.json"), "{ half");
    expect(savedSignIns()).toEqual({ cookies: [], origins: [] });
  });
});
