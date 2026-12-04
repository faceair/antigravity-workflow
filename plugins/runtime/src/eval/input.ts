import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { type RuntimeSessionContext, ToolError, throwIfAborted } from "../contracts";
import { normalizePackageRequirements } from "./package-requirements";

export interface EvalSourceInput {
	language: "py" | "js";
	code: string;
}

export interface PreparedEvalSource {
	code: string;
	filename?: string;
	packages?: string[];
}

/** Parse shell-like arguments respecting single quotes, double quotes, and backslash escapes. */
export function parseCommandArgs(raw: string): string[] {
	const args: string[] = [];
	let current = "";
	let hasToken = false;
	let quote: "'" | '"' | null = null;
	let i = 0;
	while (i < raw.length) {
		const ch = raw[i];
		if (quote === "'") {
			if (ch === "'") {
				quote = null;
			} else {
				current += ch;
			}
			hasToken = true;
			i++;
			continue;
		}
		if (quote === '"') {
			if (ch === '"') {
				quote = null;
			} else if (ch === "\\" && i + 1 < raw.length) {
				i++;
				current += raw[i];
			} else {
				current += ch;
			}
			hasToken = true;
			i++;
			continue;
		}
		if (/\s/.test(ch)) {
			if (hasToken) {
				args.push(current);
				current = "";
				hasToken = false;
			}
			i++;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			hasToken = true;
			i++;
			continue;
		}
		if (ch === "\\" && i + 1 < raw.length) {
			i++;
			current += raw[i];
			hasToken = true;
			i++;
			continue;
		}
		current += ch;
		hasToken = true;
		i++;
	}
	if (quote !== null) {
		throw new ToolError(`Unterminated ${quote} quote in command arguments.`);
	}
	if (hasToken) args.push(current);
	return args;
}

function resolveLocalEvalPath(rawPath: string, cwd: string): string {
	if (rawPath.startsWith("file://")) {
		return fileURLToPath(rawPath);
	}
	if (/^[a-z][a-z0-9+.-]*:\/\//i.test(rawPath)) {
		throw new ToolError("Eval scripts must be local. Download and inspect remote scripts before executing them.");
	}
	const expanded =
		rawPath === "~"
			? os.homedir()
			: rawPath.startsWith("~/")
				? path.join(os.homedir(), rawPath.slice(2))
				: rawPath;
	return path.resolve(cwd, expanded);
}

/**
 * Resolve standalone percent commands (`%load`, `%bun add`, and language guards for `%pip`/`%bun`).
 * For Python, `%pip` runs directly through `runner.py`'s `@line_magic("pip")` inside the kernel.
 */
export async function prepareEvalSource(
	input: EvalSourceInput,
	session: RuntimeSessionContext,
	signal?: AbortSignal,
): Promise<PreparedEvalSource> {
	throwIfAborted(signal);
	const command = /^%(load|pip|bun)(?:[ \t]+([\s\S]*))?$/.exec(input.code.trim());
	if (!command) return { code: input.code };
	if (input.language === "py" && command[1] === "pip") {
		return { code: input.code };
	}

	const rawArgs = command[2] ?? "";
	if (/[\r\n]/.test(rawArgs)) {
		throw new ToolError(
			"Use %load, %pip, and %bun as standalone cells; run subsequent code in another eval call.",
		);
	}

	const args = parseCommandArgs(rawArgs);
	if (command[1] === "pip") {
		throw new ToolError("Use %bun add for JavaScript dependencies.");
	}
	if (command[1] === "bun") {
		if (input.language === "py") {
			throw new ToolError("Use %pip install for Python dependencies.");
		}
		if (args[0] !== "add" || args.length < 2) {
			throw new ToolError("Usage: %bun add <package requirements...>. Quote requirements containing spaces.");
		}
		return { code: "", packages: normalizePackageRequirements(args.slice(1)) };
	}

	// %load <path>
	const [file] = args;
	if (args.length !== 1 || !file) {
		throw new ToolError("Usage: %load <script path>. Quote paths containing spaces.");
	}
	const filename = resolveLocalEvalPath(file, session.cwd);
	let code: string;
	try {
		code = await Bun.file(filename).text();
	} catch (error) {
		throw new ToolError(`Cannot load eval script ${file}: ${error instanceof Error ? error.message : String(error)}`);
	}
	throwIfAborted(signal);
	return { code, filename };
}
