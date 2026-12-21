// Settings → Email's Set up asks what the user decides — read and send or read
// only, provider, address, one password — and submits Email's own credential
// names through the one install route (2026-12-19 report: nine raw fields, the
// app password asked for twice, labels that contradicted each other, and a
// panel taller than the screen).
import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Window } from "happy-dom";

const scripts = ["settings-integrations.js", "settings-email-setup.js"].map((f) => readFileSync(join(process.cwd(), "public", "js", f), "utf-8"));

const EMAIL = { id: "email", builtin: true, name: "Email (SMTP/IMAP)", icon: "📧", credentials: [{ name: "SMTP_PASS" }], savedCredentials: [] as string[], currentSettings: {} as Record<string, string> };

async function open(config: Partial<typeof EMAIL> = {}, testAnswer: Record<string, unknown> = { ok: true, statusText: "authenticated" }) {
  const window = new Window({ url: "http://127.0.0.1" });
  window.document.body.innerHTML = '<div id="integrations-list"></div>';
  const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
  const runtime = window as unknown as Record<string, unknown>;
  runtime.apiJson = vi.fn(async () => ({ ...EMAIL, ...config }));
  runtime.apiPost = vi.fn(async (path: string, body: Record<string, unknown>) => {
    calls.push({ path, body });
    return path.endsWith("/test") ? testAnswer : { ok: true };
  });
  runtime.esc = (value: unknown) => String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  for (const script of scripts) window.eval(script);
  runtime.loadIntegrations = vi.fn();
  await window.eval("showInstallModal('email')");
  const doc = window.document;
  const q = <T extends Element = HTMLInputElement>(sel: string) => doc.querySelector(sel) as unknown as T;
  const type = (sel: string, value: string) => { q<HTMLInputElement>(sel).value = value; };
  const save = async () => { await window.eval("saveEmailSetup()"); };
  return { window, doc, q, type, save, calls };
}

describe("the Email setup form", () => {
  it("is the email form, not the nine raw fields with contradicting labels", async () => {
    const { doc } = await open();
    expect(doc.querySelector("[data-email-setup]")).toBeTruthy();
    expect(doc.body.textContent).not.toContain("leave blank if you fill in");
    expect(doc.querySelectorAll("input[type=password]")).toHaveLength(1);
    expect(doc.body.textContent).toContain("Read only");
  });

  it("fits the window: the body scrolls and the Save button sits outside it", async () => {
    const { q } = await open();
    const dialog = q<HTMLElement>("[data-email-setup] [role=dialog]");
    expect(dialog.getAttribute("style")).toContain("max-height:100%");
    const save = q<HTMLElement>("[data-email-save]");
    const body = dialog.children[1] as unknown as HTMLElement;
    expect(body.getAttribute("style")).toContain("overflow-y:auto");
    expect(body.contains(save)).toBe(false);
  });

  it("read and send with Gmail: one password goes to both halves, the servers come from the preset", async () => {
    const { type, save, calls } = await open();
    type("[data-email-address]", "me@gmail.com");
    type("[data-email-password]", "abcd efgh ijkl mnop");
    await save();
    expect(calls[0]).toEqual({ path: "/api/integrations/install", body: { id: "email", secretValues: {
      IMAP_HOST: "imap.gmail.com", IMAP_PORT: "993", IMAP_USER: "me@gmail.com", IMAP_PASS: "abcdefghijklmnop",
      SMTP_HOST: "smtp.gmail.com", SMTP_PORT: "587", SMTP_USER: "me@gmail.com", SMTP_FROM: "me@gmail.com", SMTP_PASS: "abcdefghijklmnop",
    } } });
    expect(calls[1]).toEqual({ path: "/api/integrations/test", body: { id: "email" } });
  });

  it("read only sends the IMAP half alone, marked read-only", async () => {
    const { q, type, save, calls } = await open();
    q<HTMLInputElement>('input[name="email-mode"][value="read"]').checked = true;
    type("[data-email-address]", "me@gmail.com");
    type("[data-email-password]", "abcdefghijklmnop");
    await save();
    expect(calls[0].body).toEqual({ id: "email", readOnly: true, secretValues: { IMAP_HOST: "imap.gmail.com", IMAP_PORT: "993", IMAP_USER: "me@gmail.com", IMAP_PASS: "abcdefghijklmnop" } });
  });

  it("another provider fills in its own servers", async () => {
    const { window, q } = await open();
    const select = q<HTMLSelectElement>("[data-email-provider]");
    select.value = "outlook";
    select.dispatchEvent(new window.Event("change") as unknown as Event);
    expect(q<HTMLInputElement>("[data-email-smtp-host]").value).toBe("smtp-mail.outlook.com");
    expect(q<HTMLInputElement>("[data-email-imap-host]").value).toBe("outlook.office365.com");
  });

  it("a saved password may be left blank; a missing one is asked for in the form", async () => {
    const kept = await open({ savedCredentials: ["SMTP_PASS", "IMAP_PASS"], currentSettings: { SMTP_HOST: "smtp.gmail.com", SMTP_USER: "me@gmail.com", IMAP_HOST: "imap.gmail.com" } });
    expect(kept.q<HTMLInputElement>("[data-email-address]").value).toBe("me@gmail.com");
    await kept.save();
    expect((kept.calls[0].body.secretValues as Record<string, string>).SMTP_PASS).toBeUndefined();

    const missing = await open();
    missing.type("[data-email-address]", "me@gmail.com");
    await missing.save();
    expect(missing.calls).toHaveLength(0);
    expect(missing.q<HTMLElement>("[data-install-error]").textContent).toContain("Enter the app password");
  });

  it("a saved mailbox that is read-only opens as read only", async () => {
    const { q } = await open({ currentSettings: { IMAP_HOST: "imap.gmail.com", IMAP_USER: "me@gmail.com" } });
    expect(q<HTMLInputElement>('input[name="email-mode"][value="read"]').checked).toBe(true);
  });

  it("a refused login stays in the form with what to check", async () => {
    const help = "IMAP imap.gmail.com:993 — Command failed. Gmail refused the login. Make a new app password at https://myaccount.google.com/apppasswords";
    const { type, save, q, doc } = await open({}, { ok: false, error: help });
    type("[data-email-address]", "me@gmail.com");
    type("[data-email-password]", "abcdefghijklmnop");
    await save();
    expect(doc.getElementById("install-modal")).toBeTruthy();
    const box = q<HTMLElement>("[data-install-error]");
    expect(box.textContent).toContain("Gmail refused the login");
    expect(box.querySelector("a")?.getAttribute("href")).toBe("https://myaccount.google.com/apppasswords");
  });
});
