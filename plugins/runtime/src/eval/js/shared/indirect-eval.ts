/**
 * Indirect eval — runs in the host's global scope, isolating bindings declared with
 * `const`/`let` from this module's closure. Used by both the JS eval worker and the
 * browser/computer tab workers to execute user-supplied source without `node:vm`.
 *
 * Why not vm.runInContext: Bun crashes the parent process with SIGTRAP when
 * `Worker.terminate()` fires while a worker is mid-`vm.runInContext` synchronous loop.
 * Indirect eval does not trip that bug.
 */
export function indirectEval(source: string, filename?: string): unknown {
	const sourceUrl = filename?.replace(/[\r\n\u2028\u2029]/g, separator => encodeURIComponent(separator));
	const withPragma = sourceUrl ? `${source}\n//# sourceURL=${sourceUrl}` : source;
	const geval = globalThis.eval as (src: string) => unknown;
	return geval(withPragma);
}

export async function awaitMaybePromise<T>(value: T | Promise<T>): Promise<T> {
	if (!value || typeof value !== "object" || typeof (value as { then?: unknown }).then !== "function") {
		return value;
	}
	return await (value as Promise<T>);
}
