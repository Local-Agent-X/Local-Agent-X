/**
 * A gate's or build's output cut to fit a message: its end, where npm and tsc
 * put the error. Cutting from the front kept npm's command header and lost the
 * reason (2026-12-05: an update rejected as "build gate failed: >
 * local-agent-x@0.5.13 ..."). A leaf with no imports, so the dependency-free
 * update-health store can use it too.
 */
export function gateDetailTail(detail: string, max = 600): string {
  return detail.length <= max ? detail : `…${detail.slice(-max)}`;
}
