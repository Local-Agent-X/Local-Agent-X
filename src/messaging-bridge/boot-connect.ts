// A bot channel's connect at startup. The network is often not up yet when
// the app starts (a laptop waking, Wi-Fi joining), and a connect that failed
// then used to stay failed until the user pressed Connect again: the bot sat
// silent while Settings said Error. A failure the network caused is tried
// again with the gateways' backoff, for as long as the channel is still in
// that error; a token the service refused, or anything the user did since
// (Disconnect, a new Connect), ends it.

import { createLogger } from "../logger.js";
import { backoffDelay, type ConnectionState, type BotConnectResult } from "./connection.js";

const logger = createLogger("messaging-bridge");

export interface BootConnectable {
  connect(): Promise<BotConnectResult>;
  getStatus(): { state: ConnectionState };
}

export interface BootConnectOptions {
  onConnected?: (result: BotConnectResult) => void;
  /** Stands in for setTimeout under test. */
  schedule?: (run: () => void, ms: number) => void;
}

function laterUnref(run: () => void, ms: number): void {
  setTimeout(run, ms).unref?.();
}

export function connectAtBoot(name: string, bridge: BootConnectable, options: BootConnectOptions = {}): void {
  const schedule = options.schedule ?? laterUnref;
  const attempt = (failures: number): void => {
    bridge.connect().then((result) => {
      if (result.state === "connected") {
        if (failures > 0) logger.info(`[${name}] Connected after ${failures} failed attempt${failures === 1 ? "" : "s"}`);
        options.onConnected?.(result);
        return;
      }
      if (!result.retryable) return;
      const wait = backoffDelay(failures + 1);
      logger.warn(`[${name}] Could not connect (${result.error ?? "network"}); trying again in ${Math.round(wait / 1000)}s`);
      schedule(() => {
        if (bridge.getStatus().state === "error") attempt(failures + 1);
      }, wait);
    }).catch((e: Error) => logger.warn(`[${name}] Connect at startup failed: ${e.message}`));
  };
  attempt(0);
}
