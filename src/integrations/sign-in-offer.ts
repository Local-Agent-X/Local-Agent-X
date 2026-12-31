/**
 * What a sign-in card in the chat offers for a service: the same access
 * choices its Settings card has. An error when the button could not work, so
 * the agent is told what is missing instead of the user pressing a dead one.
 */
import { splitWords } from "../memory/text-utils.js";
import { getSecretsStoreSingleton } from "../secrets.js";
import { oauthClientFor } from "./oauth-clients.js";
import { activeIntegrationRegistry } from "./registry.js";
import type { IntegrationConfig } from "./types.js";

export interface SignInOffer {
  id: string;
  name: string;
  /** The access the user may add; ticked when an account signed in has it. */
  options: Array<{ id: string; label: string; checked: boolean }>;
  /** Who is signed in already. */
  accounts: string[];
}

function signInNamed(service: string, all: readonly IntegrationConfig[]): IntegrationConfig | undefined {
  const asked = service.trim().toLowerCase();
  const signIns = all.filter((integration) => integration.builtin && integration.auth?.type === "oauth");
  return signIns.find((integration) => integration.name.toLowerCase() === asked)
    ?? signIns.find((integration) => integration.id === asked)
    ?? signIns.find((integration) => asked !== "" && splitWords(`${integration.id} ${integration.name}`).includes(asked));
}

export function signInOffer(service: string): SignInOffer | { error: string } {
  const registry = activeIntegrationRegistry();
  const vault = getSecretsStoreSingleton();
  if (!registry || !vault) return { error: "The integrations are not loaded yet; try again in a moment." };
  const config = signInNamed(service, registry.list());
  if (config?.auth?.type !== "oauth") return { error: `No built-in sign-in is named "${service}". connection_options lists how each service connects.` };
  const auth = config.auth;
  if (!oauthClientFor(auth, vault)) {
    const names = [auth.clientId, ...(auth.clientSecret ? [auth.clientSecret] : [])].join(" and ");
    return { error: `The ${config.name} button cannot work yet: the user's own app has to be saved first, under exactly ${names}. connection_options has the steps.` };
  }
  const accounts = registry.accounts(config);
  const granted = new Set(accounts.flatMap((account) => account.options));
  return {
    id: config.id,
    name: config.name,
    options: (auth.options ?? []).map((option) => ({ id: option.id, label: option.label, checked: granted.has(option.id) })),
    accounts: accounts.flatMap((account) => (account.account ? [account.account] : [])),
  };
}
