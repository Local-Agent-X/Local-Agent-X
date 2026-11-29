/**
 * Who each personal agent has written to before. A send to someone not on the
 * agent's list is its first contact with them, which asks the user unless they
 * set the agent free for that (tool-execution/first-contact-gate.ts). A
 * recipient joins the list when a send to them goes out: with the user's yes,
 * or on the agent's own once sending is freed.
 *
 * A leaf beside the binding store (agent-binding.ts): the gate reads it and
 * nothing here imports the agent store.
 */
import { join } from "node:path";
import { getLaxDir } from "../lax-data-dir.js";
import { createJsonStore } from "../util/json-store.js";

interface ContactsFile extends Record<string, unknown> {
  contacts: Record<string, string[]>;
}

/** Per agent; the oldest go first when the list is full. */
const CONTACTS_KEPT = 2000;

const store = createJsonStore<ContactsFile>(() => join(getLaxDir(), "agent-contacts.json"), { defaults: () => ({ contacts: {} }) });

const normal = (recipient: string): string => recipient.trim().toLowerCase();

/** The recipients this agent has written to before. */
export function knownContacts(agentId: string): ReadonlySet<string> {
  return new Set(store.load().contacts[agentId] ?? []);
}

/** Record that this agent wrote to these recipients. */
export function rememberContacts(agentId: string, recipients: readonly string[]): void {
  const fresh = recipients.map(normal).filter(Boolean);
  if (fresh.length === 0) return;
  store.mutate((draft) => {
    const merged = [...new Set([...(draft.contacts[agentId] ?? []), ...fresh])];
    draft.contacts[agentId] = merged.slice(-CONTACTS_KEPT);
  });
}

/** Forget everything about an agent that was deleted. */
export function forgetContacts(agentId: string): void {
  if (!(agentId in store.load().contacts)) return;
  store.mutate((draft) => { delete draft.contacts[agentId]; });
}

/** A recipient as the list keys it. */
export const contactKey = normal;
