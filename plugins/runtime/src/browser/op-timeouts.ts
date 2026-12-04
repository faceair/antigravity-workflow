import { ToolError } from "../contracts";
import { CELL_BUDGET_SLACK_MS } from "./run-scope";
import { untilAborted } from "./utils";

const QUICK_OP_TIMEOUT_MS = 20_000;
const ACTION_OP_TIMEOUT_MS = 8_000;

export const ZERO_MATCH_FAIL_FAST_MS = 2_000;
export const ZERO_MATCH_POLL_MS = 250;

export interface OpTimeouts {
	budgetBound: number;
	quickOpMs: number;
	actionOpMs: number;
}

export function clickOpTimeout(
	{ actionOpMs, budgetBound }: Pick<OpTimeouts, "actionOpMs" | "budgetBound">,
	waitUnobscured: number | undefined,
): number {
	if (waitUnobscured === undefined) return actionOpMs;
	if (!Number.isFinite(waitUnobscured) || waitUnobscured < 0)
		throw new ToolError("waitUnobscured must be a non-negative number of milliseconds");
	return Math.min(budgetBound, actionOpMs + waitUnobscured);
}

export function resolveOpTimeouts(cellTimeoutMs: number): OpTimeouts {
	const budgetBound = Math.max(1, cellTimeoutMs - CELL_BUDGET_SLACK_MS);
	return {
		budgetBound,
		quickOpMs: Math.min(budgetBound, QUICK_OP_TIMEOUT_MS),
		actionOpMs: Math.min(budgetBound, ACTION_OP_TIMEOUT_MS),
	};
}

export function resolveWaitTimeout(cellTimeoutMs: number, explicit?: number): number {
	const { budgetBound, actionOpMs } = resolveOpTimeouts(cellTimeoutMs);
	if (explicit === undefined) return budgetBound;
	if (explicit === 0 || explicit === Number.POSITIVE_INFINITY) return budgetBound;
	if (Number.isFinite(explicit) && explicit > 0) return Math.min(explicit, budgetBound);
	return actionOpMs;
}

export async function untilAbortedOrReleased<T>(
	signal: AbortSignal | undefined,
	pending: Promise<T>,
	release: (late: T) => Promise<unknown>,
): Promise<T> {
	return await untilAborted(signal, () => pending).catch(error => {
		void pending.then(release).catch(() => undefined);
		throw error;
	});
}
