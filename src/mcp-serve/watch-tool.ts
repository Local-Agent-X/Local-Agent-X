// The served tool `watch`: what the agents on this machine are doing, for an
// app the owner approved to watch and for no one else (rpc-server.ts lists and
// answers it only for that access). It starts no turn and counts against no
// day's turns; it has a rate of its own, since each look lists the open runs,
// and past it is refused and counted like any other refusal.
import { RateLimiter } from "../app-runtime/rate-limiter.js";
import type { ServerContext } from "../server-context.js";
import type { ServePeer } from "./config.js";
import { refusePeer, type PeerAskResult } from "./peer-turn.js";
import type { ServedCallScope } from "./rpc-server.js";
import { watchRuns, type WatchAnswer } from "./watch-feed.js";

/** Looks a watching app may take in a minute. */
export const WATCH_CALLS_PER_MINUTE = 120;
const looks = new RateLimiter(WATCH_CALLS_PER_MINUTE, 60_000);

type Refused = Extract<PeerAskResult, { status: "refused" }>;

export async function watchForPeer(ctx: ServerContext, peer: Pick<ServePeer, "id">, args: Record<string, unknown>, scope: ServedCallScope): Promise<WatchAnswer | Refused> {
  if (!looks.check(peer.id)) {
    return refusePeer(peer, { status: 429, code: "rate_limited", error: `Too many looks (${WATCH_CALLS_PER_MINUTE} a minute at most).` }) as Refused;
  }
  if (args.cursor !== undefined && typeof args.cursor !== "string") {
    return refusePeer(peer, { status: 400, code: "bad_request", error: "cursor is the one the last watch answered with." }) as Refused;
  }
  const answer = await watchRuns(ctx, args.cursor, scope.stillServed);
  // Not counted: a revoked app's refusal counts went with it.
  return answer ?? { status: "refused", code: "not_served", error: "This machine no longer serves you." };
}
