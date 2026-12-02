// The serve listeners this process runs, kept in step with the setting. Boot
// starts them (startServing, from src/server/lifecycle.ts
// startCallerListeners); when the owner turns serving or the home network on
// in Settings, or moves a port, and when serving or the home network is
// turned off, the route that wrote the setting calls applyServingSetting,
// which starts what should run and closes what should not, each listener on
// its own, so a change to the home network leaves this computer's sessions
// alone. A listener answers only while the setting names it anyway
// (listener.ts servingAt), so a listener still open for a moment answers 503,
// never a request the setting refuses.
import { getLaxDir } from "../lax-data-dir.js";
import { readMcpServeConfig, serveLanPort, type McpServeConfig } from "./config.js";
import {
  startHomeNetworkServing, startLoopbackServing, startMcpServing, type McpServeListener, type McpServing, type McpServingOptions,
} from "./listener.js";

/** The ports the listeners are bound to now; null where one is not running. */
export interface ServingNow { loopback: number | null; homeNetwork: number | null }

let options: McpServingOptions | null = null;
let loopback: McpServeListener | null = null;
let homeNetwork: McpServeListener | null = null;
let applying: Promise<unknown> = Promise.resolve();

/** Boot: starts serving as the setting says and remembers how, so a later change of the setting can start or stop a listener. */
export async function startServing(opts: McpServingOptions): Promise<McpServing | null> {
  options = opts;
  const serving = await startMcpServing(opts);
  loopback = serving?.loopback ?? null;
  homeNetwork = serving?.homeNetwork ?? null;
  return serving;
}

/** Closes every listener and forgets how serving was started (shutdown, a test's end). */
export async function stopServing(): Promise<void> {
  await applying;
  options = null;
  homeNetwork = await closeListener(homeNetwork);
  loopback = await closeListener(loopback);
}

/** What is listening now. */
export function servingNow(): ServingNow {
  return { loopback: loopback?.port ?? null, homeNetwork: homeNetwork?.port ?? null };
}

async function closeListener(listener: McpServeListener | null): Promise<null> {
  await listener?.close();
  return null;
}

async function apply(config: McpServeConfig, opts: McpServingOptions, dataDir: string): Promise<void> {
  const loopbackWanted = config.enabled;
  if (loopback && (!loopbackWanted || loopback.port !== config.port)) {
    homeNetwork = await closeListener(homeNetwork);
    loopback = await closeListener(loopback);
  }
  if (loopbackWanted && !loopback) loopback = await startLoopbackServing(config, opts, dataDir);
  // The home network's listener runs only beside this computer's, as at boot.
  const homeWanted = loopback !== null && config.homeNetwork === true;
  if (homeNetwork && (!homeWanted || homeNetwork.port !== serveLanPort(config))) homeNetwork = await closeListener(homeNetwork);
  if (homeWanted && !homeNetwork) homeNetwork = await startHomeNetworkServing(config, opts, dataDir);
}

/**
 * Starts or closes listeners so they match the setting as stored now. Before
 * boot started serving (a test, a tool run outside the server) it changes
 * nothing. Calls run one after another. Never throws: a port that cannot be
 * bound is logged and shows as not listening.
 */
export async function applyServingSetting(): Promise<ServingNow> {
  const opts = options;
  if (!opts) return servingNow();
  const dataDir = opts.dataDir ?? getLaxDir();
  const run = applying.then(() => apply(readMcpServeConfig(dataDir), opts, dataDir));
  applying = run.catch(() => undefined);
  await applying;
  return servingNow();
}
