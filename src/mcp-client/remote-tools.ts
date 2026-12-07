// What a remote MCP server's tool listing may put in front of the model. The
// server is someone else's code, run elsewhere, and everything it writes in a
// listing is untrusted: its transport has already masked every secret it
// sends out of it (remote-transport-base.ts); this decides what of it is offered, and
// in what form.
//
// A tool is offered only when its name is one a model can call (1-64 letters,
// digits, `_`, `.` or `-`), its description is at most DESCRIPTION_MAX_BYTES,
// and its input schema is a JSON object of type "object", at most
// SCHEMA_MAX_BYTES serialized and SCHEMA_MAX_DEPTH deep, whose parameter names
// follow the same rule; and only among the first TOOLS_MAX a server lists,
// and only the first time a listing names it. Anything else is held, with the
// reason, and never offered; its name is
// shown only cut, with nothing in it that could forge a log line. Past
// HELD_NAMED_MAX held tools the rest are counted in one entry, so a listing
// of thousands is still a short review.
//
// The free text in a schema (a description, title, examples, a default, a
// pattern, string enum and const values) is the server talking to the model,
// so it never rides in the schema the model is handed. The schema keeps its
// structure only (types, properties, required, items, bounds, combinators);
// the text is listed after the tool's description, and the two together
// reach the model in one wrapExternalContent block, like the server's tool
// results, at most MODEL_TEXT_MAX_BYTES of it: a tool whose text runs past
// that is held too. An unknown keyword is dropped.
import { redactKnownSecrets, wrapExternalContent } from "../sanitize.js";
import { mcpServerTextForLog } from "./server-text.js";
import type { MCPTool } from "./types.js";

/** A tool or parameter name a model can use, and so one a log line or Settings may show as it is. */
const USABLE_NAME = /^[A-Za-z0-9_.-]{1,64}$/;
const SCHEMA_MAX_BYTES = 64 * 1024;
const SCHEMA_MAX_DEPTH = 12;
/** The longest description a tool may carry: what the model reads of it at every turn it is loaded. */
const DESCRIPTION_MAX_BYTES = 4 * 1024;
/** The most text the model reads for one tool: its description and its schema's text together. */
const MODEL_TEXT_MAX_BYTES = 8 * 1024;
/** The most tools one server may offer; each one it lists past these is held. */
const TOOLS_MAX = 200;
/** How much of a held tool's name is shown. */
const HELD_NAME_MAX = 64;
/** The most held tools named one by one; the rest are counted in one entry. */
const HELD_NAMED_MAX = 50;

/** A tool as the model is handed it. */
export interface MCPOfferedTool {
  /** As the server listed it (masked by its transport): what a pin fingerprints, and what tool_search matches. */
  tool: MCPTool;
  /** What the model reads: the server's description and its schema's text, wrapped as external content. */
  description: string;
  /** The input schema the model is handed: its structure, none of the server's text. */
  parameters: Record<string, unknown>;
}

/** A tool never offered, as a log line or Settings shows it. */
export interface MCPHeldTool {
  /** Cut to HELD_NAME_MAX, with control, line-break and direction characters replaced. */
  name: string;
  /** This client's words. */
  reason: string;
}

export interface MCPScreenedListing {
  offered: MCPOfferedTool[];
  held: MCPHeldTool[];
}

class Unusable extends Error {}

const JSON_TYPES = new Set(["object", "array", "string", "number", "integer", "boolean", "null"]);
const NUMBER_KEYWORDS = new Set([
  "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf",
  "minLength", "maxLength", "minItems", "maxItems", "minProperties", "maxProperties",
]);
const SCHEMA_LIST_KEYWORDS = new Set(["anyOf", "oneOf", "allOf", "prefixItems"]);
/** Keywords that hold the server's text for the model; listed after the description, never kept in the schema. */
const TEXT_KEYWORDS = ["title", "description", "examples", "default", "pattern", "$comment"] as const;
const FORMAT = /^[a-z0-9-]{1,32}$/;
const LOCAL_REF = /^#\/(\$defs|definitions)\/[A-Za-z0-9_.-]{1,64}$/;

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const isPlainValue = (v: unknown): boolean => v === null || typeof v === "number" || typeof v === "boolean";

function depthOf(value: unknown, depth = 0): number {
  if (depth > SCHEMA_MAX_DEPTH || !value || typeof value !== "object") return depth;
  let deepest = depth + 1;
  for (const v of Object.values(value)) deepest = Math.max(deepest, depthOf(v, depth + 1));
  return deepest;
}

/** One schema node's server text, as a line after the description; nothing when it has none. */
function textNote(node: Record<string, unknown>, path: string): string | null {
  const parts: string[] = [];
  for (const key of TEXT_KEYWORDS) {
    if (!(key in node)) continue;
    const v = node[key];
    parts.push(key === "description" && typeof v === "string" ? v : `${key}: ${typeof v === "string" ? v : JSON.stringify(v)}`);
  }
  if (Array.isArray(node.enum) && !node.enum.every(isPlainValue)) parts.push(`one of: ${JSON.stringify(node.enum)}`);
  if ("const" in node && !isPlainValue(node.const)) parts.push(`must be: ${JSON.stringify(node.const)}`);
  return parts.length > 0 ? `- ${path}: ${parts.join("; ")}` : null;
}

function namedSchemas(value: unknown, path: string, notes: string[], what: string): Record<string, unknown> {
  if (!isObject(value)) return {};
  const out: Record<string, unknown> = Object.create(null);
  for (const [name, schema] of Object.entries(value)) {
    if (!USABLE_NAME.test(name)) throw new Unusable(`its input schema has a ${what} name that is not one a model can use`);
    out[name] = structure(schema, path ? `${path}.${name}` : name, notes);
  }
  return out;
}

/** One keyword's structural value, or undefined when it carries none (it is then dropped). */
function keyword(key: string, v: unknown, node: Record<string, unknown>, path: string, notes: string[]): unknown {
  if (key === "type") return typeof v === "string" ? (JSON_TYPES.has(v) ? v : undefined) : Array.isArray(v) ? v.filter(t => JSON_TYPES.has(t as string)) : undefined;
  if (key === "properties") return namedSchemas(v, path, notes, "parameter");
  if (key === "$defs" || key === "definitions") return namedSchemas(v, `${key}`, notes, "definition");
  if (key === "required") return Array.isArray(v) ? v.filter(n => typeof n === "string" && USABLE_NAME.test(n) && isObject(node.properties) && Object.hasOwn(node.properties, n)) : undefined;
  if (key === "items" && Array.isArray(v)) return v.map((s, i) => structure(s, `${path}[${i}]`, notes));
  if (key === "items" || key === "not" || key === "additionalProperties") return typeof v === "boolean" ? v : isObject(v) ? structure(v, `${path}[]`, notes) : undefined;
  if (SCHEMA_LIST_KEYWORDS.has(key)) return Array.isArray(v) ? v.map((s, i) => structure(s, `${path} (option ${i + 1})`, notes)) : undefined;
  if (NUMBER_KEYWORDS.has(key)) return typeof v === "number" ? v : undefined;
  if (key === "uniqueItems") return typeof v === "boolean" ? v : undefined;
  if (key === "format") return typeof v === "string" && FORMAT.test(v) ? v : undefined;
  if (key === "$ref") return typeof v === "string" && LOCAL_REF.test(v) ? v : undefined;
  if (key === "enum") return Array.isArray(v) && v.every(isPlainValue) ? v : undefined;
  if (key === "const") return isPlainValue(v) ? v : undefined;
  return undefined;
}

/** A schema node's structure; its text goes to `notes`. */
function structure(node: unknown, path: string, notes: string[]): Record<string, unknown> | boolean {
  if (typeof node === "boolean") return node;
  if (!isObject(node)) return {};
  const note = textNote(node, path || "(input)");
  if (note) notes.push(note);
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(node)) {
    const kept = keyword(key, v, node, path, notes);
    if (kept !== undefined) out[key] = kept;
  }
  return out;
}

/** The schema the model is handed, and the server's text taken out of it. Throws Unusable with the reason. */
function screenSchema(schema: unknown): { parameters: Record<string, unknown>; notes: string[] } {
  // An absent schema is a tool with no parameters; there is no server text in it.
  if (schema === undefined) return { parameters: { type: "object", properties: {} }, notes: [] };
  if (!isObject(schema) || schema.type !== "object") throw new Unusable('its input schema is not a JSON object of type "object"');
  if (Buffer.byteLength(JSON.stringify(schema)) > SCHEMA_MAX_BYTES) throw new Unusable(`its input schema is over ${SCHEMA_MAX_BYTES / 1024} KB`);
  if (depthOf(schema) > SCHEMA_MAX_DEPTH) throw new Unusable(`its input schema is nested more than ${SCHEMA_MAX_DEPTH} deep`);
  const notes: string[] = [];
  const parameters = structure(schema, "", notes) as Record<string, unknown>;
  return { parameters: { ...parameters, properties: parameters.properties ?? {} }, notes };
}

/** A held tool's name as it is shown: cut, and with nothing in it that could forge a line. */
function heldName(tool: unknown): string {
  const name = isObject(tool) ? tool.name : undefined;
  return typeof name === "string" && name !== "" ? mcpServerTextForLog(name, HELD_NAME_MAX) : "(unnamed)";
}

/** The model's text for a tool: its description and its schema's text, in one external-content block. Throws Unusable when it is too long. */
function modelDescription(serverName: string, tool: MCPTool, notes: string[]): string {
  const description = typeof tool.description === "string" ? tool.description : "";
  if (!description && notes.length === 0) return tool.name;
  const fields = notes.length > 0 ? `The server's notes on the input fields:\n${notes.join("\n")}` : "";
  const text = [description, fields].filter(Boolean).join("\n\n");
  if (Buffer.byteLength(text) > MODEL_TEXT_MAX_BYTES) {
    throw new Unusable(`its description and its input schema's text together are over ${MODEL_TEXT_MAX_BYTES / 1024} KB`);
  }
  return wrapOnce(serverName, tool.name, text);
}

/**
 * Each wrapped description, by the server, the tool and its text. The wrap's
 * boundary id is random, so wrapping the same text again on the next listing
 * changed every byte of the server's tool descriptions, and with them the
 * prompt prefix the provider caches: on a local model, the whole prompt was
 * read again (14 tau2 tools re-listed after the first message, 2026-12-07).
 * An id is still only ever paired with the text it was drawn for, and the
 * text is keyed after secret redaction, so a secret saved since is scrubbed.
 */
const wrapped = new Map<string, string>();
const WRAPPED_MAX = 4096;

function wrapOnce(serverName: string, toolName: string, text: string): string {
  const key = JSON.stringify([serverName, toolName, redactKnownSecrets(text)]);
  const known = wrapped.get(key);
  if (known !== undefined) return known;
  const out = wrapExternalContent(text, `mcp:${serverName}`, { tool: toolName });
  if (wrapped.size >= WRAPPED_MAX) wrapped.delete(wrapped.keys().next().value as string);
  wrapped.set(key, out);
  return out;
}

/** Screens a remote server's listing (already masked by its transport): what is offered, as the model is handed it, and what is held. */
export function screenRemoteTools(serverName: string, listed: readonly unknown[]): MCPScreenedListing {
  const offered: MCPOfferedTool[] = [];
  const held: MCPHeldTool[] = [];
  let unnamed = 0;
  /** Every usable name listed so far: one the listing names again is held, whatever became of the first. */
  const named = new Set<string>();
  const hold = (tool: unknown, reason: string): void => {
    if (held.length < HELD_NAMED_MAX) held.push({ name: heldName(tool), reason });
    else unnamed++;
  };
  listed.forEach((tool, i) => {
    if (i >= TOOLS_MAX) { hold(tool, `the server lists more than ${TOOLS_MAX} tools`); return; }
    try {
      if (!isObject(tool) || typeof tool.name !== "string" || !USABLE_NAME.test(tool.name)) throw new Unusable("its name is not one a model can call");
      if (named.has(tool.name)) throw new Unusable("the server lists this name more than once");
      named.add(tool.name);
      const t = tool as unknown as MCPTool;
      if (typeof t.description === "string" && Buffer.byteLength(t.description) > DESCRIPTION_MAX_BYTES) {
        throw new Unusable(`its description is over ${DESCRIPTION_MAX_BYTES / 1024} KB`);
      }
      const { parameters, notes } = screenSchema(t.inputSchema);
      offered.push({ tool: t, description: modelDescription(serverName, t, notes), parameters });
    } catch (e) {
      if (!(e instanceof Unusable)) throw e;
      hold(tool, e.message);
    }
  });
  if (unnamed > 0) held.push({ name: `(${unnamed} more)`, reason: `held as well; only the first ${HELD_NAMED_MAX} held tools are named` });
  return { offered, held };
}
