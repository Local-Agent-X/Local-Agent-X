/**
 * A model call to a local runtime waits for as long as the runtime works.
 *
 * Node's fetch gives up when response headers take 300 s, and again when 300 s
 * pass between two pieces of the body. A hosted API answers its headers at
 * once. A local runtime may not: Ollama sends none until the first token, so a
 * long prompt read on a card that holds part of the model was dropped at five
 * minutes with 90% read, and the retry read it again from zero (2026-12-27).
 * Whether a silent runtime is still there is asked of the runtime
 * (canonical-loop/adapters/openai-compat/local-liveness.ts), never of a clock.
 *
 * The option goes on the ordinary global fetch. The package's Agent speaks a
 * newer handler protocol than the undici inside Node, which Dispatcher1Wrapper
 * bridges; handed over bare, Node's fetch refuses it.
 */
import { Agent, Dispatcher1Wrapper } from "undici";
import { isLocalModelEndpoint } from "./model-endpoint.js";

let dispatcher: unknown;

/** The fetch option that lifts those limits for a request to a local model;
 *  nothing for a hosted one. */
export function patientFetchInit(baseURL: string | undefined): RequestInit {
  if (!isLocalModelEndpoint(baseURL)) return {};
  dispatcher ??= new Dispatcher1Wrapper(new Agent({ headersTimeout: 0, bodyTimeout: 0 }));
  return { dispatcher } as unknown as RequestInit;
}
