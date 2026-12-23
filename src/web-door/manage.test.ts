import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runDoorCommand } from "./manage.js";
import { checkDoorPassword } from "./passwords.js";
import { readDoorSettings } from "./settings.js";
import { SignInTries } from "./sign-in-tries.js";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "web-door-")); vi.stubEnv("LAX_DATA_DIR", dir); });
afterEach(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });

async function run(...args: string[]): Promise<string> {
  const lines: string[] = [];
  await runDoorCommand(args, (line) => lines.push(line));
  return lines.join("\n");
}

it("makes a sign-in that works, keeps no password, and gives a new one on a second add", async () => {
  await expect(run("add", "apple")).rejects.toThrow("No web address");
  await run("address", "https://agent.example.com");
  const first = (await run("add", "Apple")).match(/Password: (\S+)/)![1];
  expect(JSON.stringify(readDoorSettings())).not.toContain(first);
  expect(await checkDoorPassword(readDoorSettings()!, "apple", first)).toBe(true);
  const second = (await run("add", "apple")).match(/Password: (\S+)/)![1];
  expect(await checkDoorPassword(readDoorSettings()!, "apple", first)).toBe(false);
  expect(await checkDoorPassword(readDoorSettings()!, "apple", second)).toBe(true);
});

it("changing the address keeps the people and their sessions' key", async () => {
  await run("address", "https://a.example.com");
  await run("add", "google");
  const before = readDoorSettings()!;
  await run("address", "https://b.example.com");
  expect(readDoorSettings()).toEqual({ ...before, address: "https://b.example.com" });
  await run("remove", "google");
  expect(await run("list")).toContain("nobody can sign in yet");
});

it("refuses an address that is not a plain https one, and a bad name", async () => {
  for (const bad of ["http://a.example.com", "https://a.example.com/", "https://a.example.com/x", "a.example.com", ""]) {
    await expect(run("address", bad), bad).rejects.toThrow();
  }
  await run("address", "https://a.example.com");
  for (const bad of ["__proto__", "a b", ""]) await expect(run("add", bad), bad).rejects.toThrow("username");
});

it("counts one IPv6 network as one visitor, and forgets after the wait", () => {
  const tries = new SignInTries();
  for (let i = 0; i < 10; i++) tries.failed(`2001:db8::${i}`, 0);
  expect(tries.blocked("2001:db8:0:0:ffff::1", 1)).toBe(true);
  expect(tries.blocked("2001:db8:0:1::1", 1)).toBe(false);
  expect(tries.blocked("2001:db8::1", 15 * 60_000 + 1)).toBe(false);
});
