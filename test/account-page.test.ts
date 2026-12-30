// The account page (public/account.html) says of the phone only what is known.
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { expect, it, vi } from "vitest";

const PAIRED = { signedIn: true, email: "a@b.co", paired: true, phoneVerified: true, disconnectUnconfirmed: false, login: null, pairing: null, error: null };
const SCRIPT = /<script>([\s\S]*?)<\/script>/.exec(readFileSync("public/account.html", "utf8"))![1];

/** What the page draws for this status, its error line with it. */
async function shown(status: object): Promise<string> {
  const elements: Record<string, { innerHTML: string; textContent: string; hidden?: boolean }> = {};
  runInNewContext(SCRIPT, {
    document: { getElementById: (id: string) => (elements[id] ??= { innerHTML: "", textContent: "" }) },
    location: { search: "?token=t" }, URLSearchParams, setInterval: () => 0, setTimeout: () => 0, clearTimeout: () => {},
    fetch: async () => ({ ok: true, json: async () => status }),
  });
  await vi.waitFor(() => expect(elements.body.innerHTML).not.toBe(""));
  return `${elements.body.innerHTML}\n${elements.err.textContent}`;
}

it("a paired phone is connected", async () => {
  expect(await shown(PAIRED)).toMatch(/Connected.*reachable/s);
});

it("one whose Disconnect could not be confirmed is not called connected, and Disconnect is there to try again", async () => {
  const page = await shown({ ...PAIRED, disconnectUnconfirmed: true, error: "It could not be confirmed. Try again." });
  expect(page).not.toMatch(/Connected|reachable|paired with your phone|Verified/);
  expect(page).toContain("It could not be confirmed. Try again.");
  expect(page).toContain('id="unpair"');
});

it("a Disconnect on its way is said to be, with nothing to press that would wait on it", async () => {
  for (const disconnectUnconfirmed of [false, true]) {
    const page = await shown({ ...PAIRED, disconnecting: true, disconnectUnconfirmed });
    expect(page).toContain("Disconnecting");
    expect(page).not.toMatch(/Connected|reachable|not confirmed/);
    expect(page).not.toMatch(/id="(unpair|repair|out)"/);
  }
});
