/** For a test of a place where the user tries again by hand. Import it at the top of the test:
 *  the renewal that fails first is nobody's. */
import { renewing } from "./renewal-outcome.js";

const renew = (attempt: () => void) => renewing("made-up", "made-up-token", async () => { attempt(); throw new Error("unclear"); }).catch(() => {});
await renew(() => {});

/** Whether what runs here runs as the user's own try: the renewal that waits is asked at once. */
export async function runsAsUsersTry(): Promise<boolean> {
  let isAsked = false;
  await renew(() => { isAsked = true; });
  return isAsked;
}
