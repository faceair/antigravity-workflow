import {
	bridgeValueFromToolResult,
	type BridgeToolValue,
	type EvalPrelude,
	type PreludeCallInfo,
	type PreludeInvokeContext,
	type RuntimeSessionContext,
	type ToolResult,
	ToolError,
	isRecord,
	throwIfAborted,
	toolResultHasError,
} from "../contracts";
import { withBridgeTimeoutPause } from "./bridge-timeout";
import type { EvalStatusEvent } from "./types";

export interface PreludeBridgeHostContext {
	preludes: ReadonlyMap<string, EvalPrelude>;
	session: RuntimeSessionContext;
	signal?: AbortSignal;
	cellTimeoutMs?: number;
	emitStatus?: (event: EvalStatusEvent) => void;
	onText?: (chunk: string) => void;
}

function parsePreludeRequest(args: unknown): { name: string; parameters: unknown } {
	if (!isRecord(args)) throw new ToolError("Invalid eval prelude bridge request");
	const name = args.name;
	if (typeof name !== "string" || name.length === 0) {
		throw new ToolError("Invalid eval prelude bridge name");
	}
	return { name, parameters: args.parameters };
}

export function describePreludeCall(
	preludes: ReadonlyMap<string, EvalPrelude>,
	name: string,
	parameters: unknown,
	cellTimeoutMs: number | undefined,
): PreludeCallInfo {
	const action = isRecord(parameters) && typeof parameters.action === "string" ? `.${parameters.action}` : "";
	return preludes.get(name)?.describeCall?.(parameters, cellTimeoutMs) ?? { call: `${name}${action}()` };
}

function formatDurationMs(ms: number): string {
	if (ms >= 1000 && ms % 1000 === 0) return `${ms / 1000}s`;
	if (ms >= 1000) return `${(ms / 1000).toFixed(1)}s`;
	return `${Math.round(ms)}ms`;
}

async function withinCallBudget<T>(
	info: PreludeCallInfo,
	signal: AbortSignal | undefined,
	run: (signal: AbortSignal | undefined) => Promise<T>,
): Promise<T> {
	const { budgetMs } = info;
	if (budgetMs === undefined) return await run(signal);
	const cleanupMs = info.cleanupMs ?? 0;
	const stall = new AbortController();
	const stalled = Promise.withResolvers<never>();
	const timer = setTimeout(() => {
		const within =
			cleanupMs > 0
				? `within its ${formatDurationMs(budgetMs)} budget plus ${formatDurationMs(cleanupMs)} for cleanup`
				: `within its ${formatDurationMs(budgetMs)} budget`;
		const error = new ToolError(`${info.call} got no answer ${within}, so omp stopped waiting and cancelled it`);
		stall.abort(error);
		stalled.reject(error);
	}, budgetMs + cleanupMs);
	timer.unref?.();
	const call = run(signal ? AbortSignal.any([signal, stall.signal]) : stall.signal);
	try {
		return await Promise.race([call, stalled.promise]);
	} finally {
		clearTimeout(timer);
		void call.catch(() => undefined);
	}
}

function summarizePreludeStatus(
	prelude: EvalPrelude,
	parameters: unknown,
	result: ToolResult,
	text: string,
): EvalStatusEvent | undefined {
	if (toolResultHasError(result)) {
		const details = isRecord(result.details) ? result.details : {};
		const error = isRecord(details.error) ? details.error : {};
		return {
			op: prelude.name,
			error: (typeof error.message === "string" ? error.message : text).slice(0, 500),
		};
	}
	const detail = prelude.status?.(parameters, result);
	return detail === undefined ? undefined : { op: prelude.name, detail };
}

/**
 * Execute a `__prelude__` bridge call against the registered {@link EvalPrelude} set.
 * Pauses the cell's `IdleTimeout` watchdog while the prelude runs, enforces any
 * `describeCall` budget, and converts the resulting {@link ToolResult} using
 * `bridgeValueFromToolResult`.
 */
export async function invokePreludeBridge(args: unknown, host: PreludeBridgeHostContext): Promise<BridgeToolValue> {
	const request = parsePreludeRequest(args);
	throwIfAborted(host.signal);
	const prelude = host.preludes.get(request.name);
	if (!prelude) {
		throw new ToolError(`Eval prelude "${request.name}" is not registered in this runtime.`);
	}
	const toolCallId = `prelude-${request.name}-${crypto.randomUUID()}`;
	const info = describePreludeCall(host.preludes, request.name, request.parameters, host.cellTimeoutMs);

	try {
		const result = await withBridgeTimeoutPause(host.emitStatus, () =>
			withinCallBudget(info, host.signal, async callSignal => {
				throwIfAborted(callSignal);
				const context: PreludeInvokeContext = {
					session: host.session,
					toolCallId,
					signal: callSignal,
					cellTimeoutMs: host.cellTimeoutMs,
					print: host.onText,
				};
				return await prelude.invoke(request.parameters, context);
			}),
		);
		const value = bridgeValueFromToolResult(result);
		if (host.emitStatus) {
			const text = typeof value === "string" ? value : value.text;
			const statusEvent = summarizePreludeStatus(prelude, request.parameters, result, text);
			if (statusEvent) host.emitStatus(statusEvent);
		}
		return value;
	} catch (error) {
		host.emitStatus?.({
			op: request.name,
			error: error instanceof Error ? error.message : String(error),
		});
		throw error;
	}
}
