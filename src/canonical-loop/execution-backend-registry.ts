import {
  ExecutionBackendRegistry,
  IN_PROCESS_EXECUTION_BACKEND_ID,
  type ExecutionBackend,
} from "./execution-backend.js";
import { InProcessExecutionBackend } from "./in-process-execution-backend.js";
import {
  PROCESS_EXECUTION_BACKEND_ID,
  ProcessExecutionBackend,
  defaultEntryPath,
} from "./process-execution-backend.js";
import { runWorker } from "./worker.js";
import { watchWorkerCode } from "./worker-code-freshness.js";
import type { Op } from "../ops/types.js";
import { createLogger } from "../logger.js";
import {
  CONTAINER_EXECUTION_BACKEND_ID,
  ContainerExecutionBackend,
} from "./container-execution-backend.js";
import {
  createContainerRuntimeProjection,
  createProductionContainerRuntime,
  reopenContainerRuntimeProjection,
} from "./container-runtime-projection.js";

// Read when this module loads, at boot: the code a worker child would load
// is compared with it at every placement (worker-code-freshness.ts).
const workerCode = watchWorkerCode(defaultEntryPath());

const logger = createLogger("canonical-loop.execution-backend-registry");
const registry = new ExecutionBackendRegistry(IN_PROCESS_EXECUTION_BACKEND_ID);
registry.register(new InProcessExecutionBackend(runWorker));
registry.register(new ProcessExecutionBackend());
registry.register(new ContainerExecutionBackend({
  runtime: createProductionContainerRuntime(),
  projectionFactory: createContainerRuntimeProjection,
  projectionRecovery: reopenContainerRuntimeProjection,
}));

export function resolveRegisteredExecutionBackend(id?: string, op?: Op): ExecutionBackend {
  if (id) return registry.resolve(id);
  const selected = configuredExecutionBackend();
  if (selected) return registry.resolve(selected);
  if (op && ProcessExecutionBackend.isEligible(op) && workerCode.current()) return registry.resolve(PROCESS_EXECUTION_BACKEND_ID);
  if (op && ProcessExecutionBackend.runtimeFits(op)) {
    const held = ProcessExecutionBackend.stateHeldHere(op);
    if (held.length) logger.info(`[placement] op ${op.id} runs in this process: its session holds ${held.join(", ")}, which the worker process cannot see`);
  }
  return registry.resolve();
}

function configuredExecutionBackend(): string | null {
  const selected = process.env.LAX_CANONICAL_EXECUTION_BACKEND?.trim();
  if (!selected) return null;
  if (selected === "container" || selected === CONTAINER_EXECUTION_BACKEND_ID) {
    return CONTAINER_EXECUTION_BACKEND_ID;
  }
  if (selected === "process" || selected === PROCESS_EXECUTION_BACKEND_ID) {
    return PROCESS_EXECUTION_BACKEND_ID;
  }
  if (selected === "in-process" || selected === IN_PROCESS_EXECUTION_BACKEND_ID) {
    return IN_PROCESS_EXECUTION_BACKEND_ID;
  }
  throw new Error(`Unknown configured execution backend "${selected}"`);
}
