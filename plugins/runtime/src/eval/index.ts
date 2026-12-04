import * as fs from "node:fs";
import * as path from "node:path";
import {
	type ContentBlock,
	type EvalPrelude,
	type ImageContentBlock,
	type RuntimeSessionContext,
	type ToolResult,
	throwIfAborted,
} from "../contracts";
import { EVAL_TIMEOUT_PAUSE_OP, EVAL_TIMEOUT_RESUME_OP } from "./bridge-timeout";
import { IdleTimeout } from "./idle-timeout";
import { prepareEvalSource } from "./input";
import { executeJs } from "./js";
import { disposeAllVmContexts, resetVmContext } from "./js/context-manager";
import { disposeAllPySessions, executePy, resetPySession } from "./py";
import type { EvalDisplayOutput, EvalLanguage, EvalStatusEvent } from "./types";

export { IdleTimeout } from "./idle-timeout";
export { prepareEvalSource, type EvalSourceInput, type PreparedEvalSource } from "./input";
export { JsRuntime, type RuntimeHooks, type RuntimeOptions } from "./js/shared/runtime";
export {
	type EvalDisplayOutput,
	type EvalLanguage,
	type EvalStatusEvent,
	type EvalTableColumn,
	type EvalView,
} from "./types";

export interface EvalExecuteParams {
	language: EvalLanguage;
	code: string;
	title?: string;
	timeout?: number; // seconds, default 30, 0 disables
	reset?: boolean;
}

export interface EvalExecutionDetails {
	language: EvalLanguage;
	title?: string;
	exitCode: number | undefined;
	cancelled: boolean;
	truncated: boolean;
	totalBytes: number;
	artifactPath?: string;
	imageCount: number;
}

const DEFAULT_TIMEOUT_SECONDS = 30;
const INLINE_OUTPUT_MAX_BYTES = 64 * 1024;

function resolveTimeoutMs(timeoutSeconds: number | undefined): number | undefined {
	if (timeoutSeconds === 0) return undefined;
	const effective = timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS;
	if (!Number.isFinite(effective) || effective <= 0) return undefined;
	return Math.max(1, Math.round(effective * 1000));
}

function truncateUtf8Bytes(text: string, maxBytes: number): string {
	const buf = Buffer.from(text, "utf8");
	if (buf.byteLength <= maxBytes) return text;
	let end = maxBytes;
	while (end > 0 && (buf[end] & 0xc0) === 0x80) {
		end--;
	}
	return buf.subarray(0, end).toString("utf8");
}

function extractImages(displayOutputs: readonly EvalDisplayOutput[]): ImageContentBlock[] {
	const images: ImageContentBlock[] = [];
	for (const output of displayOutputs) {
		if (output.type === "image") {
			images.push(output);
		}
	}
	return images;
}

async function formatToolResult(
	rawOutput: string,
	displayOutputs: readonly EvalDisplayOutput[],
	outcome: {
		language: EvalLanguage;
		title?: string;
		exitCode: number | undefined;
		cancelled: boolean;
		stateDir: string;
	},
): Promise<ToolResult<EvalExecutionDetails>> {
	const images = extractImages(displayOutputs);
	const totalBytes = Buffer.byteLength(rawOutput, "utf8");
	let truncated = false;
	let artifactPath: string | undefined;
	let text: string;

	if (totalBytes > INLINE_OUTPUT_MAX_BYTES) {
		truncated = true;
		const artifactId = crypto.randomUUID();
		const artifactsDir = path.join(outcome.stateDir, "artifacts");
		await fs.promises.mkdir(artifactsDir, { recursive: true });
		artifactPath = path.join(artifactsDir, `eval-${artifactId}.log`);
		await Bun.write(artifactPath, rawOutput);
		const notice = `\n\n[output truncated at 64 KiB (${totalBytes} bytes total); full output saved to ${artifactPath}]`;
		const headBudget = Math.max(0, INLINE_OUTPUT_MAX_BYTES - Buffer.byteLength(notice, "utf8"));
		text = `${truncateUtf8Bytes(rawOutput, headBudget)}${notice}`;
	} else if (rawOutput.length === 0) {
		text = images.length > 0 ? `(displayed ${images.length} image(s); no text output)` : "(no output)";
	} else {
		text = rawOutput;
	}

	const content: ContentBlock[] = [{ type: "text", text }, ...images];
	const isError = outcome.cancelled || outcome.exitCode !== 0;

	return {
		content,
		isError,
		details: {
			language: outcome.language,
			...(outcome.title !== undefined ? { title: outcome.title } : {}),
			exitCode: outcome.exitCode,
			cancelled: outcome.cancelled,
			truncated,
			totalBytes,
			...(artifactPath !== undefined ? { artifactPath } : {}),
			imageCount: images.length,
		},
	};
}

export class EvalService {
	readonly #preludes = new Map<string, EvalPrelude>();

	constructor(options: { preludes?: EvalPrelude[] } = {}) {
		for (const prelude of options.preludes ?? []) {
			this.registerPrelude(prelude);
		}
	}

	registerPrelude(prelude: EvalPrelude): void {
		this.#preludes.set(prelude.name, prelude);
	}

	async execute(
		params: EvalExecuteParams,
		session: RuntimeSessionContext,
		signal?: AbortSignal,
	): Promise<ToolResult<EvalExecutionDetails>> {
		throwIfAborted(signal);
		const prepared = await prepareEvalSource(
			{ language: params.language, code: params.code },
			session,
			signal,
		);

		const timeoutMs = resolveTimeoutMs(params.timeout);
		const watchdog = timeoutMs !== undefined ? new IdleTimeout(timeoutMs) : undefined;
		const combinedSignal =
			signal && watchdog
				? AbortSignal.any([signal, watchdog.signal])
				: (watchdog?.signal ?? signal);

		const onStatus = (event: EvalStatusEvent): void => {
			if (!watchdog) return;
			if (event.op === EVAL_TIMEOUT_PAUSE_OP) watchdog.pause();
			else if (event.op === EVAL_TIMEOUT_RESUME_OP) watchdog.resume();
		};

		try {
			if (params.language === "js") {
				const result = await executeJs({
					code: prepared.code,
					session,
					preludes: this.#preludes,
					filename: prepared.filename,
					packages: prepared.packages,
					reset: params.reset,
					timeoutMs,
					signal: combinedSignal,
					onStatus,
				});
				return await formatToolResult(result.output, result.displayOutputs, {
					language: "js",
					title: params.title,
					exitCode: result.exitCode,
					cancelled: result.cancelled,
					stateDir: session.stateDir,
				});
			}

			const result = await executePy({
				code: prepared.code,
				session,
				preludes: this.#preludes,
				filename: prepared.filename,
				reset: params.reset,
				timeoutMs,
				signal: combinedSignal,
				onStatus,
			});
			return await formatToolResult(result.output, result.displayOutputs, {
				language: "py",
				title: params.title,
				exitCode: result.exitCode,
				cancelled: result.cancelled,
				stateDir: session.stateDir,
			});
		} finally {
			watchdog?.dispose();
		}
	}

	async disposeSession(sessionId: string): Promise<void> {
		await Promise.allSettled([resetVmContext(sessionId), resetPySession(sessionId)]);
		await Promise.allSettled(Array.from(this.#preludes.values(), prelude => prelude.disposeSession?.(sessionId)));
	}

	async disposeAll(): Promise<void> {
		await Promise.allSettled([disposeAllVmContexts(), disposeAllPySessions()]);
		await Promise.allSettled(Array.from(this.#preludes.values(), prelude => prelude.disposeAll?.()));
	}
}
