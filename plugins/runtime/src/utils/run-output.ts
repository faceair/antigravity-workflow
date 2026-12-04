/**
 * Derived from oh-my-pi (MIT License).
 */
import type { ContentBlock } from "../contracts";

export class RunOutput {
	readonly #displays: ContentBlock[] = [];
	#textBuffer = "";

	pushText(chunk: string): void {
		this.#textBuffer += chunk;
	}

	push(entry: ContentBlock): void {
		this.#flush();
		this.#displays.push(entry);
	}

	finish(): ContentBlock[] {
		this.#flush();
		return this.#displays;
	}

	#flush(): void {
		if (!this.#textBuffer) return;
		this.#displays.push({ type: "text", text: this.#textBuffer.replace(/\n$/, "") });
		this.#textBuffer = "";
	}
}

export function safeJsonStringify(value: unknown): string {
	try {
		return JSON.stringify(value, null, 2);
	} catch {
		return String(value);
	}
}

export function describeThrown(value: unknown): string {
	if (value instanceof Error) return value.message;
	if (typeof value !== "object" || value === null) return String(value);
	if ("message" in value && typeof value.message === "string") {
		const code = "code" in value && value.code !== undefined ? ` (code ${String(value.code)})` : "";
		const data = "data" in value && value.data !== undefined ? `: ${compactJson(value.data)}` : "";
		return `${value.message}${code}${data}`;
	}
	return compactJson(value);
}

function compactJson(value: unknown): string {
	if (typeof value === "string") return value;
	try {
		return JSON.stringify(value) ?? Bun.inspect(value);
	} catch {
		return Bun.inspect(value);
	}
}

export function cloneSafe(value: unknown): unknown {
	if (value === undefined) return undefined;
	try {
		structuredClone(value);
		return value;
	} catch {}
	try {
		return JSON.parse(JSON.stringify(value)) as unknown;
	} catch {}
	return String(value);
}
