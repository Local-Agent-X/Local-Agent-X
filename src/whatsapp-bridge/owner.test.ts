// Whose message a WhatsApp turn answers. The linked account writing to itself
// is the owner; a number the owner allowed is another person.
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WhatsAppBridge } from "./index.js";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function bridge(): WhatsAppBridge {
  const dir = mkdtempSync(join(tmpdir(), "wa-owner-"));
  dirs.push(dir);
  return new WhatsAppBridge({ dataDir: dir, onMessage: async () => "" });
}

describe("WhatsAppBridge.isOwner", () => {
  it("is the linked account's own number, never an allowed one", () => {
    const b = bridge();
    b.phoneNumber = "15550001111";
    b.setAllowedNumbers(["15559990000"]);
    expect(b.isOwner("15550001111")).toBe(true);
    expect(b.isOwner("15559990000")).toBe(false);
  });

  it("is nobody while no account is linked", () => {
    const b = bridge();
    expect(b.isOwner("15550001111")).toBe(false);
    expect(b.isOwner("")).toBe(false);
  });
});
