// Loop and stall detection over one run's steps. Pure: callers pass steps in
// the shape below and a transcript pointer; nothing here reads files.
//
// step = { index, toolCalls: [{ name, args }], results: [string] }
// run  = { stopReason?: string, err?: string, timedOut?: boolean, iterationCap?: boolean }

export function stableStringify(value) {
  if (value === undefined) return "null";
  if (typeof value === "string") {
    const t = value.trim();
    if (t.startsWith("{") || t.startsWith("[")) {
      try { return stableStringify(JSON.parse(t)); } catch { /* plain string */ }
    }
    return JSON.stringify(value);
  }
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(",")}}`;
}

const pointer = (transcript, steps) => ({ transcript: transcript ?? null, steps });

/** The same tool with identical args called `threshold`+ times in one run. */
export function detectRepeatedCalls(steps, { threshold = 3, transcript } = {}) {
  const seen = new Map();
  for (const step of steps) {
    for (const call of step.toolCalls ?? []) {
      const key = `${call.name}\u0000${stableStringify(call.args)}`;
      const entry = seen.get(key) ?? { name: call.name, args: call.args, steps: [] };
      entry.steps.push(step.index);
      seen.set(key, entry);
    }
  }
  const events = [];
  for (const e of seen.values()) {
    if (e.steps.length < threshold) continue;
    events.push({
      kind: "repeated-call",
      tool: e.name,
      count: e.steps.length,
      args: truncate(stableStringify(e.args), 200),
      ...pointer(transcript, e.steps),
    });
  }
  return events;
}

const normalize = (text) => String(text ?? "").replace(/\s+/g, " ").trim();

/** `window`+ consecutive steps that added no new tool result content. A step
 *  with no tool calls counts as no progress unless it is the last step (the
 *  final answer). One event per streak. */
export function detectNoProgress(steps, { window = 4, transcript } = {}) {
  const seen = new Set();
  const events = [];
  let streak = [];
  const flush = () => {
    if (streak.length >= window) {
      events.push({ kind: "no-progress", count: streak.length, ...pointer(transcript, streak) });
    }
    streak = [];
  };
  steps.forEach((step, i) => {
    const isLast = i === steps.length - 1;
    const calls = step.toolCalls ?? [];
    const results = (step.results ?? []).map(normalize).filter(Boolean);
    let fresh = false;
    for (const r of results) if (!seen.has(r)) { seen.add(r); fresh = true; }
    if (calls.length === 0 && isLast) { flush(); return; }
    if (fresh) flush();
    else streak.push(step.index);
  });
  flush();
  return events;
}

/** The run ended on the iteration cap or a timeout. */
export function detectCapOrTimeout(run, { transcript, stepCount } = {}) {
  const events = [];
  const last = stepCount ? [stepCount - 1] : [];
  if (run.iterationCap || run.stopReason === "max_iterations") {
    events.push({ kind: "iteration-cap", ...pointer(transcript, last) });
  }
  if (run.timedOut || /^timeout\b/i.test(run.err ?? "")) {
    events.push({ kind: "timeout", detail: run.err || "timed out", ...pointer(transcript, last) });
  }
  return events;
}

export function detectLoops(steps, run = {}, opts = {}) {
  return [
    ...detectRepeatedCalls(steps, { threshold: opts.repeatThreshold, transcript: opts.transcript }),
    ...detectNoProgress(steps, { window: opts.noProgressWindow, transcript: opts.transcript }),
    ...detectCapOrTimeout(run, { transcript: opts.transcript, stepCount: steps.length }),
  ];
}

function truncate(s, n) { return s.length > n ? `${s.slice(0, n)}…` : s; }
