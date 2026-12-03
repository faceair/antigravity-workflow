/**
 * Argument checks shared by the browser and computer JavaScript facades.
 * Derived from oh-my-pi (MIT License).
 */

export function validateOptions(label: string, options: unknown): object {
	if (options === undefined) return {};
	if (options === null || typeof options !== "object" || Array.isArray(options)) {
		throw new TypeError(`${label}() expects an options object`);
	}
	return options;
}

export function serializeFunction(label: string, fn: unknown): string {
	const source = String(fn);
	if (source.includes("[native code]")) {
		throw new TypeError(`${label} cannot serialize a native or bound function; pass an arrow or function expression`);
	}
	return source;
}

export function withPreludeArguments(javascript: string): string {
	return javascript.replace(
		"/* PRELUDE_ARGUMENTS */",
		`const validateOptions = ${validateOptions.toString()};\n\tconst serializeFunction = ${serializeFunction.toString()};`,
	);
}
