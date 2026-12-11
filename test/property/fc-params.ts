// Shared fast-check run parameters for the property suites.
//
// The seed is fixed so a run is reproducible and a CI failure can be replayed
// locally. Override with FC_SEED to explore new inputs, and FC_NUM_RUNS to run
// a deeper sweep (e.g. FC_NUM_RUNS=5000 npx vitest run test/property).
const seed = Number(process.env.FC_SEED ?? 20261211);
const numRuns = Number(process.env.FC_NUM_RUNS ?? 200);

export const FC_PARAMS = { seed, numRuns } as const;

/** For properties whose single case is costly (async, many turns). */
export const FC_PARAMS_LIGHT = { seed, numRuns: Math.max(1, Math.floor(numRuns / 4)) } as const;
