/**
 * The sign-in relay, for a service that accepts only an https redirect
 * (Facebook, Instagram, eBay, Shopify outside the app's organization). The
 * user's app registers SIGN_IN_RELAY; the service sends the browser there; the
 * relay (agentxos.ai, workers/signin-relay in the agentxos repo) forwards it,
 * query untouched, to `http://127.0.0.1:<port>/callback`, reading the port
 * from `state`. The relay keeps nothing, and the code it passes is useless
 * without what only LAX holds (the PKCE verifier, the app's secret).
 */

/** The address every relayed service's app registers. */
export const SIGN_IN_RELAY = "https://signin.agentxos.ai/callback";

/** The path the relay forwards to on the loopback listener. */
export const RELAY_CALLBACK_PATH = "/callback";

/** The `state` a relayed sign-in sends: the listener's port, then the nonce.
 *  The relay forwards only to that port on 127.0.0.1. */
export const relayState = (port: number, nonce: string): string => `${port}.${nonce}`;
