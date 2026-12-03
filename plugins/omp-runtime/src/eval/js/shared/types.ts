import type { EvalStatusEvent } from "../../types";

/**
 * Structured status payload emitted by helpers (`read`, `write`, `env`, etc.) and the
 * prelude bridge.
 */
export type JsStatusEvent = EvalStatusEvent;
