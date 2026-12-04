import { ToolError } from "../contracts";

export function pressArgs<S>(
	key: string,
	options?: { selector?: S } | string,
): { key: string; opts?: { selector?: S } } {
	if (typeof options === "string") return { key: options, opts: { selector: key as S } };
	return { key, opts: options };
}

export type PendingElement<T extends object> = Promise<T> & {
	[K in keyof T]: T[K] extends (...args: infer A) => infer R ? (...args: A) => Promise<Awaited<R>> : never;
};

export function pendingElement<T extends object>(pending: Promise<T>): PendingElement<T> {
	pending.catch(() => undefined);
	return new Proxy(pending, {
		get(target, property) {
			if (property === "then" || property === "catch" || property === "finally") {
				const method = Reflect.get(target, property) as (...args: unknown[]) => unknown;
				return method.bind(target);
			}
			if (typeof property === "symbol") return Reflect.get(target, property);
			return async (...args: unknown[]) => {
				const handle = (await target) as Record<string, unknown>;
				const method = handle[property];
				if (typeof method !== "function") throw new ToolError(`element.${property} is not a function`);
				return await method.apply(handle, args);
			};
		},
	}) as PendingElement<T>;
}

function isPlainOptions(value: unknown): value is Record<string, unknown> {
	if (value === null || typeof value !== "object") return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

export function optionalSelectorArgs<O extends object>(
	selector: unknown,
	opts: O | undefined,
): { selector: unknown; opts: O | undefined } {
	if (opts === undefined && isPlainOptions(selector)) return { selector: undefined, opts: selector as O };
	return { selector: selector ?? undefined, opts };
}

const SCROLL_DELTA_KEYS = ["deltaX", "deltaY", "x", "y"] as const;

const SCROLL_DIRECTIONS: Record<string, (amount: number) => [number, number]> = {
	down: amount => [0, amount],
	up: amount => [0, -amount],
	right: amount => [amount, 0],
	left: amount => [-amount, 0],
};

function scrollCallHint(label: string, options: Record<string, unknown>): string {
	const key = typeof options.direction === "string" ? options.direction.toLowerCase() : undefined;
	const direction = key !== undefined && Object.hasOwn(SCROLL_DIRECTIONS, key) ? SCROLL_DIRECTIONS[key] : undefined;
	const amount = options.amount;
	if (!direction || typeof amount !== "number" || !Number.isFinite(amount)) return "";
	const [dx, dy] = direction(amount);
	return ` Did you mean ${label.replace(/\(\)$/, "")}(${dx}, ${dy})?`;
}

export function scrollDeltas(label: string, deltaX: unknown, deltaY: unknown): { deltaX: number; deltaY: number } {
	if (isPlainOptions(deltaX)) {
		if (!SCROLL_DELTA_KEYS.some(key => deltaX[key] !== undefined)) {
			throw new ToolError(
				`${label} takes pixel deltas as numbers: (dx, dy) or ({x, y}); got ${JSON.stringify(deltaX)}.${scrollCallHint(label, deltaX)}`,
			);
		}
		const x = deltaX.deltaX ?? deltaX.x ?? 0;
		const y = deltaX.deltaY ?? deltaX.y ?? 0;
		return scrollDeltas(label, x, y);
	}
	const x = deltaX ?? 0;
	const y = deltaY ?? 0;
	if (typeof x !== "number" || typeof y !== "number" || !Number.isFinite(x) || !Number.isFinite(y)) {
		throw new ToolError(
			`${label} takes pixel deltas as numbers: (dx, dy) or ({x, y}); got (${String(deltaX)}, ${String(deltaY)})`,
		);
	}
	return { deltaX: x, deltaY: y };
}

export function scrollArgs(
	dxArg: unknown,
	dyArg: unknown,
	scrollOpts: { selector?: string } | undefined,
): { dx: number; dy: number; opts: { selector?: string } | undefined } {
	const objectForm = typeof dxArg === "object" && dxArg !== null;
	const { deltaX: dx, deltaY: dy } = scrollDeltas("tab.scroll()", dxArg, objectForm ? undefined : dyArg);
	const opts = objectForm ? (dyArg as { selector?: string } | undefined) : scrollOpts;
	return { dx, dy, opts };
}
