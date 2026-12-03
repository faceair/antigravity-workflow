import type { EvalStatusEvent } from "./types";

/** Synthetic status op emitted when a bridge call or package install leaves the cell runtime. */
export const EVAL_TIMEOUT_PAUSE_OP = "timeout-pause";

/** Synthetic status op emitted when control returns to the runtime. */
export const EVAL_TIMEOUT_RESUME_OP = "timeout-resume";

/** Whether a status event is pure eval-timeout control and should not render. */
export function isEvalTimeoutControlEvent(event: EvalStatusEvent): boolean {
	return event.op === EVAL_TIMEOUT_PAUSE_OP || event.op === EVAL_TIMEOUT_RESUME_OP;
}

export interface BridgeTimeoutPauseOptions {
	deferExternalAbort?: boolean;
}

/** Run `operation` while suspending the eval watchdog through `emitStatus`. */
export async function withBridgeTimeoutPause<T>(
	emitStatus: ((event: EvalStatusEvent) => void) | undefined,
	operation: () => Promise<T>,
	options?: BridgeTimeoutPauseOptions,
): Promise<T> {
	if (!emitStatus) return operation();
	emitStatus(
		options?.deferExternalAbort
			? { op: EVAL_TIMEOUT_PAUSE_OP, deferExternalAbort: true }
			: { op: EVAL_TIMEOUT_PAUSE_OP },
	);
	try {
		return await operation();
	} finally {
		emitStatus(
			options?.deferExternalAbort
				? { op: EVAL_TIMEOUT_RESUME_OP, deferExternalAbort: true }
				: { op: EVAL_TIMEOUT_RESUME_OP },
		);
	}
}
