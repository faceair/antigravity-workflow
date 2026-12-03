/**
 * Shared contracts across eval, browser, computer, and the MCP server.
 * Derived from oh-my-pi (MIT License).
 */

export interface TextContentBlock {
	type: "text";
	text: string;
}

export interface ImageContentBlock {
	type: "image";
	data: string;
	mimeType: string;
	detail?: "original" | "auto" | "low" | "high";
}

export type ContentBlock = TextContentBlock | ImageContentBlock;

export interface ToolResult<TDetails = unknown> {
	content: ContentBlock[];
	details?: TDetails;
	isError?: boolean;
}

export interface RuntimeSessionContext {
	/** Antigravity conversationId (or fallback default session). */
	readonly sessionId: string;
	/** Active working directory for this session. */
	cwd: string;
	/** Active model name reported by Antigravity hooks (e.g. claude-*, gemini-*). */
	modelName: string;
	/** Persistent runtime state directory (~/.gemini/omp-runtime). */
	readonly stateDir: string;
	/** Optional interactive confirmation callback for desktop takeover/control. */
	confirmControl?: (
		reason: string,
		timeoutMs: number,
		signal?: AbortSignal,
	) => Promise<"granted" | "denied" | "no-ui" | "unanswered">;
}

export interface PreludeCallInfo {
	call: string;
	budgetMs?: number;
	cleanupMs?: number;
}

export interface PreludeInvokeContext {
	session: RuntimeSessionContext;
	toolCallId: string;
	signal?: AbortSignal;
	cellTimeoutMs?: number;
	print?: (text: string) => void;
}

export interface EvalPrelude {
	readonly name: string;
	readonly exports: readonly string[];
	readonly javascript: string;
	readonly python: string;
	invoke(parameters: unknown, context: PreludeInvokeContext): Promise<ToolResult>;
	describeCall?(parameters: unknown, cellTimeoutMs: number | undefined): PreludeCallInfo;
	status?(parameters: unknown, result: ToolResult): string | undefined;
	onTurnStart?(
		sessionId: string,
		options?: { acknowledgeEscape?: boolean; beginTurn?: boolean },
	): Promise<void> | void;
	onTurnEnd?(sessionId: string): Promise<void> | void;
	disposeSession?(sessionId: string): Promise<void> | void;
	disposeAll?(): Promise<void> | void;
}

export type BridgeToolValue =
	| string
	| {
			text: string;
			details?: unknown;
			images?: Array<Omit<ImageContentBlock, "type">>;
			hasError?: boolean;
	  };

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function toolResultHasError(result: ToolResult): boolean {
	if (result.isError === true) return true;
	return isRecord(result.details) && result.details.isError === true;
}

/**
 * Convert a host prelude ToolResult into the exact value shape consumed by
 * oh-my-pi's JavaScript and Python prelude facades (`__omp_prelude__`).
 */
export function bridgeValueFromToolResult(result: ToolResult): BridgeToolValue {
	const textBlocks = result.content.filter(
		(c): c is TextContentBlock => c.type === "text" && typeof c.text === "string",
	);
	const imageBlocks = result.content.filter(
		(c): c is ImageContentBlock =>
			c.type === "image" && typeof c.mimeType === "string" && typeof c.data === "string",
	);
	const text = textBlocks.map(b => b.text).join("");
	const hasError = toolResultHasError(result);
	if (result.details === undefined && imageBlocks.length === 0 && !hasError) {
		return text;
	}
	const out: Exclude<BridgeToolValue, string> = {
		text,
		details: result.details,
	};
	if (imageBlocks.length > 0) {
		out.images = imageBlocks.map(({ type: _type, ...rest }) => rest);
	}
	if (hasError) {
		out.hasError = true;
	}
	return out;
}

export class ToolError extends Error {
	readonly code?: string;
	constructor(message: string, options?: { code?: string; cause?: unknown }) {
		super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
		this.name = "ToolError";
		this.code = options?.code;
	}
}

export class ToolAbortError extends Error {
	constructor(message = "Operation aborted") {
		super(message);
		this.name = "ToolAbortError";
	}
}

export function throwIfAborted(signal?: AbortSignal): void {
	if (!signal?.aborted) return;
	const reason = signal.reason;
	if (reason instanceof Error) throw reason;
	throw new ToolAbortError(typeof reason === "string" && reason.length > 0 ? reason : "Operation aborted");
}

/**
 * True when the active model silently rescales large images on the provider wire
 * (e.g. Anthropic Claude family), requiring 1280x896 coordinate-safe capture caps.
 */
export function usesCoordinateSafeImageSizing(modelName: string | undefined): boolean {
	if (!modelName) return true;
	const lower = modelName.trim().toLowerCase();
	if (!lower || lower === "auto" || lower === "unknown") return true;
	if (
		lower.includes("claude") ||
		lower.includes("anthropic") ||
		lower.includes("sonnet") ||
		lower.includes("opus") ||
		lower.includes("haiku")
	) {
		return true;
	}
	return false;
}
