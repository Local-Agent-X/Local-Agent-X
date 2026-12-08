// @vitest-environment happy-dom
/// <reference lib="dom" />
/**
 * Rename in Settings > mailboxes edits the name in place (settings-mailboxes.js).
 * It used window.prompt, which the desktop app (Electron 20+) turns off, so
 * clicking Rename did nothing. These tests make prompt() return null, as
 * Electron does, and check Rename still works.
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));

type Mailbox = { id: string; label: string; addresses: string[]; first: boolean; canSend: boolean; canRead: boolean };
const w = window as unknown as {
  apiJson: (url: string, opts?: unknown) => Promise<unknown>;
  apiPost: (url: string, body: unknown) => Promise<{ error?: string }>;
  laxMailboxes: { init: () => void; refresh: () => Promise<void> };
};

let mailboxes: Mailbox[];
let posts: { url: string; body: { label?: string } }[];
let postError: string | null;

const flush = () => new Promise((r) => setTimeout(r, 0));
const button = (attr: string, id: string) => document.querySelector(`[${attr}="${id}"]`) as HTMLButtonElement;
const nameOf = (id: string) => (document.querySelector(`[data-mbx-name="${id}"]`) as HTMLElement).textContent;

beforeAll(() => {
  // Electron 20+: prompt() is off and returns null at once.
  window.prompt = () => null;
  w.apiJson = async () => ({ mailboxes });
  w.apiPost = async (url, body) => {
    posts.push({ url, body: body as { label?: string } });
    if (postError) return { error: postError };
    const id = decodeURIComponent(url.split("/").pop() as string);
    const m = mailboxes.find((x) => x.id === id);
    if (m) m.label = (body as { label: string }).label;
    return { ok: true } as never;
  };
  // eslint-disable-next-line no-new-func
  new Function(readFileSync(join(here, "../public/js/settings-mailboxes.js"), "utf8"))();
});

beforeEach(async () => {
  mailboxes = [
    { id: "default", label: "greg.williams0215@gmail.com", addresses: ["greg.williams0215@gmail.com"], first: true, canSend: true, canRead: true },
    { id: "gregii", label: "GregII", addresses: ["greg.williamsii@gmail.com"], first: false, canSend: true, canRead: true },
  ];
  posts = [];
  postError = null;
  document.body.innerHTML = '<div id="mailboxes-section"></div>';
  w.laxMailboxes.init();
  await flush();
});

describe("mailbox Rename", () => {
  it("opens an in-place field holding the current name, without window.prompt", () => {
    button("data-mbx-rename", "default").click();
    const input = document.querySelector('[data-mbx-rename-input="default"]') as HTMLInputElement;
    expect(input).not.toBeNull();
    expect(input.value).toBe("greg.williams0215@gmail.com");
  });

  it("renames the first mailbox with Save", async () => {
    button("data-mbx-rename", "default").click();
    (document.querySelector('[data-mbx-rename-input="default"]') as HTMLInputElement).value = "  Greg0215 ";
    button("data-mbx-rename-save", "default").click();
    await flush();
    await flush();
    expect(posts).toEqual([{ url: "/api/email/mailboxes/default", body: { label: "Greg0215" } }]);
    expect(nameOf("default")).toContain("Greg0215");
  });

  it("saves on Enter and cancels on Escape", async () => {
    button("data-mbx-rename", "gregii").click();
    let input = document.querySelector('[data-mbx-rename-input="gregii"]') as HTMLInputElement;
    input.value = "Greg II";
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await flush();
    await flush();
    expect(posts.map((p) => p.body.label)).toEqual(["Greg II"]);

    button("data-mbx-rename", "gregii").click();
    input = document.querySelector('[data-mbx-rename-input="gregii"]') as HTMLInputElement;
    input.value = "Nope";
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await flush();
    expect(posts).toHaveLength(1);
    expect(document.querySelector('[data-mbx-rename-input="gregii"]')).toBeNull();
  });

  it("refuses an empty name and keeps the field open", async () => {
    button("data-mbx-rename", "default").click();
    (document.querySelector('[data-mbx-rename-input="default"]') as HTMLInputElement).value = "   ";
    button("data-mbx-rename-save", "default").click();
    await flush();
    expect(posts).toHaveLength(0);
    expect(document.querySelector('[data-mbx-rename-input="default"]')).not.toBeNull();
  });

  it("shows the server's error and keeps the old name", async () => {
    postError = "Only the signed-in user can add, change or remove a mailbox.";
    button("data-mbx-rename", "default").click();
    (document.querySelector('[data-mbx-rename-input="default"]') as HTMLInputElement).value = "Greg0215";
    button("data-mbx-rename-save", "default").click();
    await flush();
    const result = document.querySelector('[data-mbx-result="default"]') as HTMLElement;
    expect(result.textContent).toBe(postError);
    expect(mailboxes[0].label).toBe("greg.williams0215@gmail.com");
  });

  it("escapes a name with HTML in it", async () => {
    mailboxes[1].label = '<img src=x onerror="alert(1)">';
    await w.laxMailboxes.refresh();
    button("data-mbx-rename", "gregii").click();
    expect(document.querySelector("img")).toBeNull();
    const input = document.querySelector('[data-mbx-rename-input="gregii"]') as HTMLInputElement;
    expect(input.value).toBe('<img src=x onerror="alert(1)">');
  });
});
