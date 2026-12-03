import * as fs from "node:fs";
import type { EvalPrelude, RuntimeSessionContext } from "../../contracts";
import { isEvalTimeoutControlEvent } from "../bridge-timeout";
import type { EvalDisplayOutput, EvalStatusEvent } from "../types";
import { executeInVmContext, hasLiveVmContext, JsRunStoppedError } from "./context-manager";
import { installJsPackages, resolveJsPackageRoot } from "./package-installer";

export interface JsExecutionResult {
	output: string;
	exitCode: number | undefined;
	cancelled: boolean;
	displayOutputs: EvalDisplayOutput[];
}

export interface JsExecuteOptions {
	code: string;
	session: RuntimeSessionContext;
	preludes: ReadonlyMap<string, EvalPrelude>;
	filename?: string;
	packages?: string[];
	reset?: boolean;
	timeoutMs?: number;
	signal?: AbortSignal;
	onStatus?: (event: EvalStatusEvent) => void;
}

function formatTimeoutNotice(timeoutMs: number | undefined): string {
	if (timeoutMs === undefined || !Number.isFinite(timeoutMs) || timeoutMs <= 0) return "timed out";
	const seconds = Math.max(1, Math.round(timeoutMs / 1000));
	return `timed out after ${seconds}s`;
}

function isTimeoutReason(reason: unknown): boolean {
	return (
		(reason instanceof DOMException && reason.name === "TimeoutError") ||
		(reason instanceof Error && reason.name === "TimeoutError")
	);
}

function formatJsStopAnnotation(cancellation: string, error: unknown): string {
	const stopped = error instanceof JsRunStoppedError ? error : undefined;
	const during = stopped?.during ? ` while ${stopped.during} ran` : "";
	return `${cancellation}${during}; ${stopped?.workerKilled === false ? "JS state kept" : "JS worker killed, state gone"}`;
}

export async function executeJs(options: JsExecuteOptions): Promise<JsExecutionResult> {
	const chunks: string[] = [];
	const displayOutputs: EvalDisplayOutput[] = [];
	const packages = options.packages ?? [];
	const filename = options.filename ?? `js-cell-${crypto.randomUUID()}.js`;
	let runtimeEntered = false;
	let packageWorkComplete = packages.length === 0;

	try {
		let packageRoot: string | undefined;
		const defaultPkgRoot = resolveJsPackageRoot(options.session.stateDir);
		if (packages.length > 0) {
			const installed = await installJsPackages({
				session: options.session,
				packages,
				signal: options.signal,
				emitStatus: options.onStatus,
			});
			packageRoot = installed.packageRoot;
			if (installed.summary) chunks.push(`${installed.summary}\n`);
			const restartForInstall = !options.reset && hasLiveVmContext(options.session.sessionId);
			if (restartForInstall) {
				chunks.push("[JS worker restarted for new packages; globals cleared]\n");
			}
			packageWorkComplete = true;
			if (options.code.trim().length === 0) {
				if (restartForInstall) {
					const { resetVmContext } = await import("./context-manager");
					await resetVmContext(options.session.sessionId);
				}
				return {
					output: chunks.join(""),
					exitCode: 0,
					cancelled: false,
					displayOutputs,
				};
			}
			options = { ...options, reset: options.reset || restartForInstall };
		} else if (fs.existsSync(defaultPkgRoot)) {
			packageRoot = defaultPkgRoot;
		}

		options.signal?.throwIfAborted();
		runtimeEntered = true;

		await executeInVmContext({
			session: options.session,
			preludes: options.preludes,
			packageRoot,
			reset: options.reset,
			code: options.code,
			filename,
			timeoutMs: options.timeoutMs,
			runState: {
				signal: options.signal,
				onText: chunk => chunks.push(chunk),
				onDisplay: output => {
					if (output.type === "status") {
						options.onStatus?.(output.event);
						if (isEvalTimeoutControlEvent(output.event)) return;
					}
					displayOutputs.push(output);
				},
			},
		});

		return {
			output: chunks.join(""),
			exitCode: 0,
			cancelled: false,
			displayOutputs,
		};
	} catch (error) {
		if (options.signal?.aborted) {
			const timedOut = isTimeoutReason(options.signal.reason);
			const annotation = runtimeEntered
				? formatJsStopAnnotation(
						timedOut ? formatTimeoutNotice(options.timeoutMs) : "interrupted",
						error,
					)
				: timedOut
					? packageWorkComplete
						? "timed out before JS ran; JS state kept"
						: "package install timed out; JS state kept"
					: "interrupted";
			chunks.push(`[${annotation}]`);
			return {
				output: chunks.join(""),
				exitCode: undefined,
				cancelled: true,
				displayOutputs,
			};
		}

		const message =
			error instanceof Error
				? (error.stack ?? `${error.name}: ${error.message}`)
				: String(error);
		chunks.push(message);
		return {
			output: chunks.join(""),
			exitCode: 1,
			cancelled: false,
			displayOutputs,
		};
	}
}
