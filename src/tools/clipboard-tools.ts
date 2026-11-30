import { execFile } from "node:child_process";
import type { ToolDefinition, ToolResult } from "../types.js";
import { wrapExternalContent } from "../sanitize.js";

// Values clipboard_write_from_secret placed, by secret name. The known-secret
// registry (sanitize.ts) masks a value everywhere only when it is secret-
// shaped — six or more varied characters, not purely numeric — so a short PIN
// or a numeric code would otherwise come straight back out of clipboard_read.
// This map is exact and local to the clipboard, so it can hold any value
// without the registry's substring-clobber risk.
const placedSecrets = new Map<string, string>();

function maskPlacedSecrets(text: string): string {
  for (const [name, value] of placedSecrets) {
    if (value && text.includes(value)) text = text.split(value).join(`[REDACTED_SECRET:${name}]`);
  }
  return text;
}

type ClipboardCommand = { file: string; args: string[] };

/** The platform's own clipboard programs, in the order tried. Linux has no
 *  single one: Wayland's wl-clipboard, then the two common X11 tools. */
export function clipboardCommands(direction: "read" | "write", platform: NodeJS.Platform = process.platform): ClipboardCommand[] {
  if (platform === "win32") {
    return [{ file: "powershell", args: ["-NoProfile", "-Command", direction === "read" ? "Get-Clipboard" : "$input | Set-Clipboard"] }];
  }
  if (platform === "darwin") return [{ file: direction === "read" ? "pbpaste" : "pbcopy", args: [] }];
  return direction === "read"
    ? [{ file: "wl-paste", args: ["--no-newline"] }, { file: "xclip", args: ["-selection", "clipboard", "-o"] }, { file: "xsel", args: ["--clipboard", "--output"] }]
    : [{ file: "wl-copy", args: [] }, { file: "xclip", args: ["-selection", "clipboard"] }, { file: "xsel", args: ["--clipboard", "--input"] }];
}

function runOne(cmd: ClipboardCommand, stdin?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(cmd.file, cmd.args, { timeout: 5000 }, (err, stdout, stderr) => {
      if (err) return reject(Object.assign(new Error(stderr || err.message), { code: (err as NodeJS.ErrnoException).code }));
      resolve(stdout.trimEnd());
    });
    if (stdin !== undefined) {
      child.stdin?.write(stdin);
      child.stdin?.end();
    }
  });
}

/** Runs the first of the platform's clipboard programs that is installed. */
async function run(direction: "read" | "write", stdin?: string): Promise<string> {
  const commands = clipboardCommands(direction);
  for (const cmd of commands) {
    try {
      return await runOne(cmd, stdin);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
  }
  throw new Error(`no clipboard program found (tried ${commands.map((c) => c.file).join(", ")})`);
}

function ok(content: string, meta?: Record<string, unknown>): ToolResult {
  return { content, metadata: meta };
}
function fail(msg: string): ToolResult {
  return { content: msg, isError: true };
}

const clipboardRead: ToolDefinition = {
  name: "clipboard_read",
  effect: { class: "read-only" },
  description:
    "Read the current text content from the system clipboard. The text is whatever was last copied, by anyone — it comes back " +
    "as untrusted external content, and a value clipboard_write_from_secret placed is masked.",
  parameters: { type: "object", properties: {}, required: [] },
  async execute(_args, signal) {
    try {
      signal?.throwIfAborted();
      const text = await run("read");
      if (!text) return ok("(clipboard is empty)");
      return ok(wrapExternalContent(maskPlacedSecrets(text), "clipboard_read"), { length: text.length });
    } catch (e: unknown) {
      return fail(`Clipboard read failed: ${(e as Error).message}`);
    }
  },
};

const clipboardWrite: ToolDefinition = {
  name: "clipboard_write",
  effect: { class: "idempotent-mutation" },
  description:
    'Write text to the system clipboard. Example: text="Hello, copied to clipboard!"',
  parameters: {
    type: "object",
    properties: { text: { type: "string", description: "Text to copy" } },
    required: ["text"],
  },
  async execute(args, signal) {
    try {
      signal?.throwIfAborted();
      const text = String(args.text ?? "");
      if (!text) return fail("No text provided.");
      await run("write", text);
      return ok(`Copied ${text.length} chars to clipboard.`);
    } catch (e: unknown) {
      return fail(`Clipboard write failed: ${(e as Error).message}`);
    }
  },
};

/**
 * Server-side: copy a vault-stored secret to the clipboard WITHOUT the model
 * ever seeing the value. Counterpart to `browser_fill_from_secret` for the
 * "user wants the secret on their clipboard for use elsewhere" flow.
 *
 * Security model:
 *   - Tool reads the value from the secrets vault server-side (DPAPI-decrypted)
 *   - Pipes the value via stdin to the platform clipboard program
 *   - Returns ONLY a length confirmation — the value never appears in tool
 *     output, so it never enters the conversation history sent to the model
 *     provider (Anthropic / OpenAI / etc.)
 *   - Registers the value with the redactor so any later snapshot/extract
 *     accidentally containing it gets scrubbed before reaching the model
 */
const clipboardWriteFromSecret: ToolDefinition = {
  name: "clipboard_write_from_secret",
  effect: { class: "idempotent-mutation" },
  compactDescription:
    "Copy a vault secret to the clipboard without ever seeing its value. Use whenever a stored credential is needed — never read a credential file, never ask the user to paste one. Example: {\"name\":\"VERCEL_TOKEN\"}.",
  description:
    "Copy a vault-stored secret value to the system clipboard WITHOUT the model ever seeing it. " +
    "Use this when the user wants a secret on their clipboard (to paste into a 3rd-party UI) but the " +
    "value should never enter your context. Pass the secret name (the same name used by " +
    "browser_capture_to_secret / browser_fill_from_secret). Tool returns only a length confirmation; " +
    "a later clipboard_read masks the value. Elsewhere (page snapshots, command output) it is masked " +
    "only when secret-shaped — six or more varied characters, not purely numeric.",
  parameters: {
    type: "object",
    properties: {
      name: { type: "string", description: "The secret name in the vault (e.g. 'VERCEL_TOKEN', 'GITHUB_TOKEN')." },
    },
    required: ["name"],
  },
  async execute(args, signal) {
    try {
      signal?.throwIfAborted();
      const name = String(args.name ?? "").trim();
      if (!name) return fail("Missing 'name'.");

      // Lazy-load secrets module — keeps the clipboard tool decoupled when
      // the vault isn't initialized (test envs, CLI bootstrap, etc.)
      const { appHeldSecretRefusal, getSecretsStoreSingleton } = await import("../secrets.js");
      // The vault would read an app-held name as absent anyway; this says why.
      const appHeld = appHeldSecretRefusal(name);
      if (appHeld) return fail(`${appHeld}.`);
      const store = getSecretsStoreSingleton();
      if (!store) return fail("Secrets vault not initialized.");
      const value = store.get(name);
      if (!value) return fail(`Secret "${name}" not found in vault. Capture it first via browser_capture_to_secret or the secret modal.`);

      // Belt-and-suspenders: register the value with the redactor so if it
      // EVER appears in subsequent tool output (snapshot, extract, page read),
      // sanitize.ts strips it before the model ingests the result.
      try {
        const { registerRedactedSecretValue, vaultSecretSource } = await import("../security/secrets/index.js");
        registerRedactedSecretValue(value, vaultSecretSource(name));
      } catch { /* redactor optional */ }

      await run("write", value);
      placedSecrets.set(name, value);
      // Deliberately do NOT include the value or any prefix in the response.
      // Length is a useful sanity check ("yes, something was copied") without
      // exposing the actual content.
      return ok(`Wrote secret "${name}" (${value.length} chars) to clipboard. The value never entered the chat context.`);
    } catch (e: unknown) {
      return fail(`Clipboard write from secret failed: ${(e as Error).message}`);
    }
  },
};

export const clipboardTools: ToolDefinition[] = [clipboardRead, clipboardWrite, clipboardWriteFromSecret];
export function createClipboardTools(): ToolDefinition[] {
  return clipboardTools;
}
