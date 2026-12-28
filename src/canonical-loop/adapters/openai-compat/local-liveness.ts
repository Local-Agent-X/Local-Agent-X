/**
 * Is a silent local model call still alive?
 *
 * A local runtime can say nothing for many minutes and be hard at work:
 * loading the model, reading a long prompt, or (Ollama) holding a tool call
 * back until its arguments are complete. The turn loop's idle watchdog reads
 * silence as a stall and ends the turn. So while a local call is silent, the
 * runtime is asked whether it is there, and each answer is reported as life. A
 * runtime that does not answer reports nothing, and the watchdog ends the call
 * as before. The call that waits for its turn on the GPU is alive by our own
 * knowledge. What still bounds a runtime that answers and never finishes: the
 * run's own time limit, and Stop.
 */
import type { AdapterReport } from "../../adapter-contract.js";

/** How long a call may be silent before the runtime is asked, and how often. */
const ASK_EVERY_MS = 30_000;
const ANSWER_WITHIN_MS = 10_000;

/** Any answer but a server error shows a runtime that is up; one that wants a
 *  key refuses this with a 401 and is up all the same. */
async function runtimeAnswers(baseURL: string): Promise<boolean> {
  try {
    const res = await fetch(`${baseURL.replace(/\/+$/, "")}/models`, { redirect: "manual", signal: AbortSignal.timeout(ANSWER_WITHIN_MS) });
    void res.body?.cancel().catch(() => {});
    return res.status < 500;
  } catch {
    return false;
  }
}

export interface LocalCallWatch {
  /** The request is on its way: from here the runtime is asked. */
  sent(): void;
  /** The model produced something. */
  heard(): void;
  stop(): void;
}

export function watchLocalCall(baseURL: string, report: (r: AdapterReport) => void, onReading: () => void): LocalCallWatch {
  let sent = false;
  let answered = false;
  let stopped = false;
  let lastHeard = Date.now();
  const ask = async () => {
    if (Date.now() - lastHeard < ASK_EVERY_MS) return;
    if (sent && !(await runtimeAnswers(baseURL))) return;
    if (stopped) return;
    report({ kind: "heartbeat", silent: true });
    if (sent && !answered) onReading();
  };
  const timer = setInterval(() => { void ask(); }, ASK_EVERY_MS);
  timer.unref?.();
  return {
    sent: () => { sent = true; lastHeard = Date.now(); },
    heard: () => { answered = true; lastHeard = Date.now(); },
    stop: () => { stopped = true; clearInterval(timer); },
  };
}
