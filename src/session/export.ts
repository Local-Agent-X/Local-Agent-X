import { readFileSync, existsSync } from "node:fs";

export type ExportFormat = "json" | "markdown";

interface SessionMessage {
  role: string;
  content: string | Array<{ type: string; text?: string; image_url?: { url: string } }>;
  timestamp?: number;
}

interface SessionData {
  id: string;
  title: string;
  messages: SessionMessage[];
  createdAt: number;
  updatedAt: number;
  attachments?: Array<{ name: string; path: string; mimeType: string }>;
}

interface ExportedSession {
  version: 1;
  exportedAt: number;
  format: ExportFormat;
  session: SessionData;
  attachments?: Array<{ name: string; mimeType: string; base64: string }>;
}

function encodeAttachment(filePath: string): string | null {
  if (!existsSync(filePath)) return null;
  return readFileSync(filePath).toString("base64");
}

function messageToText(msg: SessionMessage): string {
  if (typeof msg.content === "string") return msg.content;
  return msg.content
    .map((part) => {
      if (part.type === "text" && part.text) return part.text;
      if (part.type === "image_url") return "[image]";
      return "";
    })
    .join("");
}

function formatTimestamp(ts: number): string {
  return new Date(ts).toISOString().replace("T", " ").replace(/\.\d+Z$/, " UTC");
}

/** A message without the app's own marks of who wrote it (sent-by.ts, harness-rows.ts):
 *  they serve this install's gates, and say nothing to whoever reads the export. */
function withoutWriterMarks(message: SessionMessage): SessionMessage {
  const { _sentBy, _appWritten, _repeats, ...rest } = message as SessionMessage & { _sentBy?: unknown; _appWritten?: unknown; _repeats?: unknown };
  return rest;
}

/** `raw`: the messages as they are stored, marks and all. The caller loads the session through the SessionStore (routes/sessions.ts);
 *  this used to look for `<dataDir>/<id>.json`, which no store writes. */
export function exportSession(session: SessionData, format: ExportFormat, raw = false): string {

  if (format === "json") {
    const exported: ExportedSession = {
      version: 1,
      exportedAt: Date.now(),
      format: "json",
      session: raw ? session : { ...session, messages: session.messages.map(withoutWriterMarks) },
    };

    // Encode attachments as base64
    if (session.attachments && session.attachments.length > 0) {
      exported.attachments = session.attachments
        .map((att) => {
          const b64 = encodeAttachment(att.path);
          if (!b64) return null;
          return { name: att.name, mimeType: att.mimeType, base64: b64 };
        })
        .filter((a): a is NonNullable<typeof a> => a !== null);
    }

    return JSON.stringify(exported, null, 2);
  }

  // Markdown format
  const lines: string[] = [];
  lines.push(`# ${session.title || "Untitled Session"}`);
  lines.push("");
  lines.push(`**Session ID:** ${session.id}`);
  lines.push(`**Created:** ${formatTimestamp(session.createdAt)}`);
  lines.push(`**Updated:** ${formatTimestamp(session.updatedAt)}`);
  lines.push("");
  lines.push("---");
  lines.push("");

  for (const msg of session.messages) {
    const role = msg.role === "assistant" ? "Agent" : msg.role === "user" ? "User" : msg.role;
    const text = messageToText(msg);
    if (!text.trim()) continue;

    lines.push(`### ${role}`);
    if (msg.timestamp) {
      lines.push(`*${formatTimestamp(msg.timestamp)}*`);
    }
    lines.push("");
    lines.push(text);
    lines.push("");
  }

  if (session.attachments && session.attachments.length > 0) {
    lines.push("---");
    lines.push("");
    lines.push("### Attachments");
    lines.push("");
    for (const att of session.attachments) {
      lines.push(`- [${att.name}](${att.path})`);
    }
    lines.push("");
  }

  return lines.join("\n");
}

export function importSession(data: string): SessionData {
  let parsed: ExportedSession;
  try {
    parsed = JSON.parse(data);
  } catch {
    throw new Error("Invalid session data: not valid JSON");
  }

  if (!parsed.version || !parsed.session) {
    throw new Error("Invalid session export format");
  }

  if (!parsed.session.id || !Array.isArray(parsed.session.messages)) {
    throw new Error("Session data missing required fields (id, messages)");
  }

  return parsed.session;
}
