// email_move files mail into another folder (a Gmail label), creates the folder
// when asked, and never moves anything to Trash: deleting is email_delete's.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const h = vi.hoisted(() => {
  interface Folder { path: string; name: string; specialUse?: string; subscribed: boolean }
  const state = {
    folders: [] as Folder[],
    mailbox: {} as Record<string, number[]>,
    created: [] as string[],
    moves: [] as Array<{ source: string; uids: number[]; destination: string }>,
    /** How the server answers a move, in the shapes imapflow returns: "all" and
     *  a number (only the first N) list what moved in `uidMap`, "refused" is
     *  `false`, "no-detail" has no `uidMap`, "throws" is a socket already gone
     *  before the command (one lost during it comes back as `false`). */
    moveAnswer: "all" as "all" | "refused" | "no-detail" | "throws" | number,
  };
  class FakeImapFlow {
    mailbox: { exists: number; uidValidity: bigint } | undefined;
    selected = "";
    constructor(_opts: unknown) {}
    async connect(): Promise<void> {}
    async logout(): Promise<void> {}
    close(): void {}
    async list(): Promise<Folder[]> { return state.folders; }
    async mailboxCreate(path: string): Promise<unknown> {
      state.created.push(path);
      state.folders = [...state.folders, { path, name: path, subscribed: true }];
      return { path, created: true };
    }
    async getMailboxLock(path: string): Promise<{ release: () => void }> {
      this.selected = path;
      this.mailbox = { exists: (state.mailbox[path] ?? []).length, uidValidity: 7n };
      return { release: () => {} };
    }
    async *fetch(range: number[]): AsyncGenerator<unknown> {
      for (const uid of (state.mailbox[this.selected] ?? []).filter((u) => range.includes(u))) {
        yield { uid, envelope: { from: [{ address: "shop@store.test" }], subject: `Receipt ${uid}`, date: new Date(0), messageId: `<${uid}@x>` } };
      }
    }
    async messageMove(uids: number[], destination: string): Promise<unknown> {
      state.moves.push({ source: this.selected, uids, destination });
      const answer = state.moveAnswer;
      if (answer === "throws") throw new Error("Connection not available");
      if (answer === "refused") return false;
      const moving = typeof answer === "number" ? uids.slice(0, answer) : uids;
      state.mailbox[this.selected] = (state.mailbox[this.selected] ?? []).filter((u) => !moving.includes(u));
      (state.mailbox[destination] ??= []).push(...moving);
      if (answer === "no-detail") return { path: this.selected, destination };
      return { path: this.selected, destination, uidMap: new Map(moving.map((u, i) => [u, 500 + i])) };
    }
  }
  return { state, FakeImapFlow };
});

vi.mock("imapflow", () => ({ ImapFlow: h.FakeImapFlow }));

const { emailMove } = await import("./email-move-tool.js");
const state = h.state;
const GMAIL = [
  { path: "INBOX", name: "INBOX", subscribed: true },
  { path: "[Gmail]/Bin", name: "Bin", specialUse: "\\Trash", subscribed: true },
  { path: "Receipts", name: "Receipts", subscribed: true },
];
const IMAP_ENV = ["IMAP_HOST", "IMAP_USER", "IMAP_PASS", "LAX_DATA_DIR"];
let saved: Record<string, string | undefined>;
let dataDir: string;

beforeEach(() => {
  saved = Object.fromEntries(IMAP_ENV.map((k) => [k, process.env[k]]));
  dataDir = mkdtempSync(join(tmpdir(), "email-move-"));
  Object.assign(process.env, { LAX_DATA_DIR: dataDir, IMAP_HOST: "imap.example.com", IMAP_USER: "me@example.com", IMAP_PASS: "secret" });
  state.folders = GMAIL;
  state.mailbox = { INBOX: [1000, 1001, 1002] };
  state.created = [];
  state.moves = [];
  state.moveAnswer = "all";
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(dataDir, { recursive: true, force: true });
});

describe("email_move", () => {
  it("files the named messages into the destination and names each one", async () => {
    const result = await emailMove.execute({ uids: [1000, 1001], folder: "inbox", destination: "receipts" });
    expect(result.isError).toBeFalsy();
    const payload = JSON.parse(String(result.content));
    expect(payload).toMatchObject({ source: "INBOX", destination: "Receipts", moved: 2, confirmed: true, created: false });
    expect(payload.messages.map((m: { subject: string }) => m.subject)).toEqual(["Receipt 1000", "Receipt 1001"]);
    expect(state.mailbox.INBOX).toEqual([1002]);
    expect(state.mailbox.Receipts).toEqual([1000, 1001]);
  });

  it("creates the destination first only when asked", async () => {
    const refused = await emailMove.execute({ uids: [1000], folder: "INBOX", destination: "Travel" });
    expect(refused.isError).toBe(true);
    expect(String(refused.content)).toMatch(/create: true/);
    expect(state.created).toEqual([]);
    expect(state.moves).toEqual([]);

    const result = await emailMove.execute({ uids: [1000], folder: "INBOX", destination: "Travel", create: true });
    expect(result.isError).toBeFalsy();
    expect(state.created).toEqual(["Travel"]);
    expect(JSON.parse(String(result.content))).toMatchObject({ destination: "Travel", created: true, moved: 1 });
  });

  it("refuses Trash as a destination, found by its role and not its name", async () => {
    const result = await emailMove.execute({ uids: [1000], folder: "INBOX", destination: "[Gmail]/Bin" });
    expect(result.isError).toBe(true);
    expect(String(result.content)).toMatch(/email_delete/);
    expect(state.moves).toEqual([]);
  });

  it("needs the folder the uids came from, and refuses uids that are not in it", async () => {
    const noFolder = await emailMove.execute({ uids: [1000], destination: "Receipts" });
    expect(noFolder.isError).toBe(true);
    expect(String(noFolder.content)).toMatch(/`uids` needs `folder`/);

    const wrongFolder = await emailMove.execute({ uids: [1000, 4000], folder: "INBOX", destination: "Receipts" });
    expect(wrongFolder.isError).toBe(true);
    expect(String(wrongFolder.content)).toMatch(/4000/);
    expect(state.moves).toEqual([]);
  });
});

describe("email_move - reporting what the server answered", () => {
  const moveThree = () => emailMove.execute({ uids: [1000, 1001, 1002], folder: "INBOX", destination: "Receipts" });

  it("reports a move the server refused as an error that says 0 moved", async () => {
    state.moveAnswer = "refused";
    const result = await moveThree();
    expect(state.moves).toHaveLength(1);
    expect(result.isError).toBe(true);
    const payload = JSON.parse(String(result.content));
    expect(payload).toMatchObject({ requested: 3, moved: 0, confirmed: true });
    expect(payload.note).toMatch(/\b0\b\D+\b3\b/);
  });

  it("reports a move the server confirmed in full as a success with the count", async () => {
    const result = await moveThree();
    expect(result.isError).toBeFalsy();
    const payload = JSON.parse(String(result.content));
    expect(payload).toMatchObject({ requested: 3, moved: 3, confirmed: true });
    expect(payload.note).toMatch(/\b3\b\D+\b3\b/);
  });

  it("counts only the messages the server confirmed when some stayed behind", async () => {
    state.moveAnswer = 2;
    const result = await moveThree();
    expect(state.mailbox.INBOX).toEqual([1002]);
    const payload = JSON.parse(String(result.content));
    expect(payload).toMatchObject({ requested: 3, moved: 2, confirmed: true });
    expect(payload.note).toMatch(/\b2\b\D+\b3\b/);
  });

  it("says the number is unknown when the server accepts without saying which moved", async () => {
    state.moveAnswer = "no-detail";
    const result = await moveThree();
    expect(result.isError).toBeFalsy();
    const payload = JSON.parse(String(result.content));
    expect(payload).toMatchObject({ requested: 3, moved: null, confirmed: false });
    expect(payload.note).toMatch(/unknown/i);
    expect(payload.note).toMatch(/re-read "INBOX"/);
  });

  it("reports a move that throws as an error naming the folder, claiming nothing moved", async () => {
    state.moveAnswer = "throws";
    const result = await moveThree();
    expect(state.moves).toHaveLength(1);
    expect(result.isError).toBe(true);
    const text = String(result.content);
    expect(text).toContain('"INBOX"');
    expect(text).toContain("Connection not available");
    expect(text).not.toMatch(/\bmoved\s+\d+/i);
  });
});
