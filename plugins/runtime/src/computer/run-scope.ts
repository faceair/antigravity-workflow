/**
 * Run-scoped abort gating and wait() helpers for the computer worker.
 * Derived from oh-my-pi (MIT License).
 */
import { ToolAbortError, ToolError, throwIfAborted } from "../contracts";

export async function untilAborted<T>(signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
	throwIfAborted(signal);
	if (!signal) return await fn();
	const aborted = Promise.withResolvers<never>();
	const onAbort = (): void => {
		const reason = signal.reason;
		aborted.reject(reason instanceof Error ? reason : new ToolAbortError(typeof reason === "string" ? reason : undefined));
	};
	signal.addEventListener("abort", onAbort, { once: true });
	try {
		return await Promise.race([fn(), aborted.promise]);
	} finally {
		signal.removeEventListener("abort", onAbort);
	}
}

export function markHandled<T>(promise: Promise<T>): Promise<T> {
	void promise.catch(() => undefined);
	return promise;
}

/** Headroom subtracted from the cell budget so an in-run deadline fires before the opaque whole-cell timeout. */
export const CELL_BUDGET_SLACK_MS = 1_000;

/** Default poll deadline for `wait(predicate)` before clamping to the cell budget. */
export const DEFAULT_PREDICATE_TIMEOUT_MS = 30_000;

/** Options for the predicate form of the run-scoped `wait()` helper. */
export interface WaitPredicateOptions {
	timeout?: number;
	interval?: number;
}

export function resolvePredicateTimeout(cellTimeoutMs: number, explicit?: number): number {
	const budgetBound = Math.max(1, cellTimeoutMs - CELL_BUDGET_SLACK_MS);
	if (explicit === 0 || explicit === Number.POSITIVE_INFINITY) return budgetBound;
	if (explicit !== undefined && Number.isFinite(explicit) && explicit > 0) return Math.min(explicit, budgetBound);
	return Math.min(DEFAULT_PREDICATE_TIMEOUT_MS, budgetBound);
}

export function waitForRun(
	msOrPredicate: number | (() => unknown),
	signal: AbortSignal,
	opts?: WaitPredicateOptions,
): Promise<unknown> {
	const promise = (async (): Promise<unknown> => {
		throwIfAborted(signal);
		if (typeof msOrPredicate === "number") {
			await untilAborted(signal, async () => await Bun.sleep(msOrPredicate));
			throwIfAborted(signal);
			return undefined;
		}
		if (typeof msOrPredicate !== "function") {
			throw new ToolError("wait(...) expects milliseconds (number) or a predicate function to poll");
		}
		const timeout =
			opts?.timeout !== undefined && Number.isFinite(opts.timeout) && opts.timeout > 0
				? opts.timeout
				: DEFAULT_PREDICATE_TIMEOUT_MS;
		const interval = Math.max(opts?.interval ?? 100, 10);
		const deadline = Date.now() + timeout;
		for (;;) {
			const value = await untilAborted(signal, async () => await msOrPredicate());
			throwIfAborted(signal);
			if (value) return value;
			if (Date.now() + interval > deadline) {
				throw new ToolError(`wait(predicate) timed out after ${timeout}ms — predicate never returned truthy`);
			}
			await untilAborted(signal, async () => await Bun.sleep(interval));
		}
	})();
	return markHandled(promise);
}

const NativePromise = Promise;

/** Binds a long-lived scope facade (desktop/window/element objects) to one evaluated run's abort signal. */
export function bindRunFacade<T extends object>(target: T, signal: AbortSignal): T {
	const cache = new Map<PropertyKey, unknown>();
	return new Proxy(target, {
		get(current, prop) {
			throwIfAborted(signal);
			const cached = cache.get(prop);
			if (cached) return cached;
			const value = Reflect.get(current, prop, current);
			if (typeof value === "function") {
				const wrapped = (...args: unknown[]): unknown => {
					throwIfAborted(signal);
					const result = Reflect.apply(value, current, args);
					if (result && typeof result === "object") {
						const then = Reflect.get(result, "then");
						if (typeof then === "function") {
							let settled: Promise<unknown> | undefined;
							const settle = (): Promise<unknown> => {
								settled ??= markHandled(
									Promise.resolve(result).then(resolved => {
										throwIfAborted(signal);
										return resolved;
									}),
								);
								return settled;
							};
							if (result instanceof NativePromise) return settle();
							// A handle that is also thenable (`desktop.ref("e5")`) keeps its gated methods,
							// and awaiting it settles through the same tracked, abort-checked promise.
							const handle = bindRunFacade(result, signal);
							return new Proxy(handle, {
								get(innerTarget, key) {
									if (key === "then" || key === "catch" || key === "finally") {
										const promise = settle();
										return Reflect.get(promise, key, promise).bind(promise);
									}
									return Reflect.get(innerTarget, key);
								},
							});
						}
					}
					throwIfAborted(signal);
					return result;
				};
				cache.set(prop, wrapped);
				return wrapped;
			}
			if (value && typeof value === "object") {
				if (value instanceof AbortSignal) return value;
				const wrapped = bindRunFacade(value, signal);
				cache.set(prop, wrapped);
				return wrapped;
			}
			return value;
		},
	});
}
