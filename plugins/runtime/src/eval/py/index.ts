import * as path from "node:path";
import type { EvalPrelude, RuntimeSessionContext } from "../../contracts";
import { EVAL_TIMEOUT_PAUSE_OP, EVAL_TIMEOUT_RESUME_OP, isEvalTimeoutControlEvent } from "../bridge-timeout";
import type { EvalDisplayOutput, EvalStatusEvent } from "../types";
import { PythonKernel, type PythonPreludeSource } from "./kernel";
import { disposePyToolBridge, ensurePyToolBridge, registerPyToolBridge } from "./tool-bridge";

export interface PyExecutionResult {
	output: string;
	exitCode: number | undefined;
	cancelled: boolean;
	displayOutputs: EvalDisplayOutput[];
}

export interface PyExecuteOptions {
	code: string;
	session: RuntimeSessionContext;
	preludes: ReadonlyMap<string, EvalPrelude>;
	filename?: string;
	reset?: boolean;
	timeoutMs?: number;
	signal?: AbortSignal;
	onStatus?: (event: EvalStatusEvent) => void;
}

interface PythonSessionRecord {
	key: string;
	sessionId: string;
	cwd: string;
	kernel: PythonKernel;
}

const sessions = new Map<string, PythonSessionRecord>();
const startingSessions = new Map<string, Promise<PythonSessionRecord>>();
const resettingSessions = new Map<string, Promise<void>>();
const lostSessions = new Set<string>();

function sessionKeyFor(sessionId: string, cwd: string): string {
	return `${sessionId}\0${path.resolve(cwd)}`;
}

function formatTimeoutNotice(timeoutMs: number | undefined): string {
	if (timeoutMs === undefined || !Number.isFinite(timeoutMs) || timeoutMs <= 0) return "timed out";
	const seconds = Math.max(1, Math.round(timeoutMs / 1000));
	return `timed out after ${seconds}s`;
}

function isTimeoutReason(reason: unknown): boolean {
	if (reason instanceof DOMException) return reason.name === "TimeoutError";
	if (reason instanceof Error) return reason.name === "TimeoutError";
	return false;
}

function pythonPreludeSources(preludes: ReadonlyMap<string, EvalPrelude>): PythonPreludeSource[] {
	const out: PythonPreludeSource[] = [];
	for (const prelude of preludes.values()) {
		if (prelude.python.trim().length === 0) continue;
		out.push({
			name: prelude.name,
			exports: [...prelude.exports],
			source: prelude.python,
		});
	}
	return out;
}

interface BridgeAbortShield {
	signal: AbortSignal | undefined;
	abortRequested: boolean;
	timedOut: boolean;
	handleStatus(event: EvalStatusEvent): void;
	dispose(): void;
}

function createBridgeAbortShield(source: AbortSignal | undefined): BridgeAbortShield {
	if (!source) {
		return {
			signal: undefined,
			abortRequested: false,
			timedOut: false,
			handleStatus: () => {},
			dispose: () => {},
		};
	}

	const controller = new AbortController();
	let pauseDepth = 0;
	let abortReason: unknown;
	let removed = false;

	const shield: BridgeAbortShield = {
		signal: controller.signal,
		abortRequested: false,
		timedOut: false,
		handleStatus: (event: EvalStatusEvent) => {
			if (event.deferExternalAbort !== true) return;
			if (event.op === EVAL_TIMEOUT_PAUSE_OP) {
				pauseDepth++;
				return;
			}
			if (event.op !== EVAL_TIMEOUT_RESUME_OP || pauseDepth === 0) return;
			pauseDepth--;
			if (shield.abortRequested && !controller.signal.aborted) {
				controller.abort(abortReason);
			}
		},
		dispose: () => {
			if (removed) return;
			removed = true;
			source.removeEventListener("abort", onAbort);
		},
	};

	const requestAbort = (reason: unknown) => {
		shield.abortRequested = true;
		shield.timedOut = shield.timedOut || isTimeoutReason(reason);
		abortReason = reason;
		if (pauseDepth > 0 || controller.signal.aborted) return;
		controller.abort(reason);
	};
	const onAbort = () => requestAbort(source.reason);

	if (source.aborted) {
		requestAbort(source.reason);
	} else {
		source.addEventListener("abort", onAbort, { once: true });
		if (source.aborted) {
			source.removeEventListener("abort", onAbort);
			requestAbort(source.reason);
		}
	}

	return shield;
}

export async function resetPySession(sessionId: string): Promise<void> {
	const toShutdown: PythonSessionRecord[] = [];
	for (const [key, record] of Array.from(sessions.entries())) {
		if (record.sessionId !== sessionId) continue;
		sessions.delete(key);
		lostSessions.delete(key);
		toShutdown.push(record);
	}
	for (const [key, promise] of Array.from(startingSessions.entries())) {
		if (!key.startsWith(`${sessionId}\0`)) continue;
		startingSessions.delete(key);
		const started = await promise.catch(() => undefined);
		if (started) toShutdown.push(started);
	}
	await Promise.all(toShutdown.map(record => record.kernel.shutdown().catch(() => undefined)));
}

export async function disposeAllPySessions(): Promise<void> {
	const pending = [...startingSessions.values()];
	startingSessions.clear();
	const all = Array.from(sessions.values());
	sessions.clear();
	lostSessions.clear();
	const started = await Promise.allSettled(pending);
	for (const res of started) {
		if (res.status === "fulfilled" && !all.includes(res.value)) {
			all.push(res.value);
		}
	}
	await Promise.all(all.map(record => record.kernel.shutdown().catch(() => undefined)));
	await disposePyToolBridge();
}

async function acquireKernel(
	session: RuntimeSessionContext,
	bridge: { url: string; token: string },
	reset: boolean | undefined,
	signal: AbortSignal | undefined,
): Promise<{ kernel: PythonKernel; restarted: boolean }> {
	const normalizedCwd = path.resolve(session.cwd);
	const key = sessionKeyFor(session.sessionId, normalizedCwd);

	if (reset) {
		const inFlight = resettingSessions.get(key);
		if (inFlight) {
			await inFlight.catch(() => undefined);
		} else {
			const resetPromise = (async () => {
				lostSessions.delete(key);
				const existing = sessions.get(key) ?? (await startingSessions.get(key)?.catch(() => undefined));
				if (existing) {
					sessions.delete(key);
					await existing.kernel.shutdown().catch(() => undefined);
				}
			})().finally(() => {
				if (resettingSessions.get(key) === resetPromise) resettingSessions.delete(key);
			});
			resettingSessions.set(key, resetPromise);
			await resetPromise;
		}
	} else {
		const inFlight = resettingSessions.get(key);
		if (inFlight) await inFlight.catch(() => undefined);
	}

	const existing = sessions.get(key);
	if (existing) {
		if (existing.kernel.isAlive()) {
			return { kernel: existing.kernel, restarted: !reset && lostSessions.delete(key) };
		}
		sessions.delete(key);
		await existing.kernel.shutdown().catch(() => undefined);
		lostSessions.add(key);
	}

	const starting = startingSessions.get(key);
	if (starting) {
		const rec = await starting;
		return { kernel: rec.kernel, restarted: !reset && lostSessions.delete(key) };
	}

	const env: Record<string, string> = {
		PI_TOOL_BRIDGE_URL: bridge.url,
		PI_TOOL_BRIDGE_TOKEN: bridge.token,
		PI_TOOL_BRIDGE_SESSION: session.sessionId,
	};

	let startup!: Promise<PythonSessionRecord>;
	startup = (async (): Promise<PythonSessionRecord> => {
		const kernel = await PythonKernel.start({
			cwd: normalizedCwd,
			stateDir: session.stateDir,
			env,
			signal,
		});
		const record: PythonSessionRecord = {
			key,
			sessionId: session.sessionId,
			cwd: normalizedCwd,
			kernel,
		};
		if (startingSessions.get(key) === startup) {
			sessions.set(key, record);
		} else {
			await kernel.shutdown().catch(() => undefined);
			throw new Error("Python session disposed during startup");
		}
		return record;
	})();

	startingSessions.set(key, startup);
	try {
		const rec = await startup;
		const restarted = !reset && lostSessions.delete(key);
		return { kernel: rec.kernel, restarted };
	} finally {
		if (startingSessions.get(key) === startup) startingSessions.delete(key);
	}
}

export async function executePy(options: PyExecuteOptions): Promise<PyExecutionResult> {
	const chunks: string[] = [];
	const displayOutputs: EvalDisplayOutput[] = [];
	const abortShield = createBridgeAbortShield(options.signal);
	const runId = `py-${crypto.randomUUID()}`;

	const collectDisplay = (output: EvalDisplayOutput): void => {
		if (output.type === "status") {
			abortShield.handleStatus(output.event);
			options.onStatus?.(output.event);
			if (isEvalTimeoutControlEvent(output.event)) return;
		}
		displayOutputs.push(output);
	};

	let unregisterBridge: (() => void) | undefined;

	try {
		options.signal?.throwIfAborted();
		const bridge = await ensurePyToolBridge();
		const { kernel, restarted } = await acquireKernel(
			options.session,
			bridge,
			options.reset,
			options.signal,
		);
		if (restarted) {
			chunks.push("[Python kernel restarted; earlier state gone]\n");
		}

		await kernel.syncPreludes(pythonPreludeSources(options.preludes), options.signal, 10_000);

		unregisterBridge = registerPyToolBridge(options.session.sessionId, runId, {
			session: options.session,
			preludes: options.preludes,
			signal: options.signal,
			cellTimeoutMs: options.timeoutMs ?? 0,
			shieldedSignal: abortShield.signal,
			emitStatus: event => collectDisplay({ type: "status", event }),
			onText: chunk => chunks.push(chunk),
			abortRequested: () => abortShield.abortRequested,
		});

		const result = await kernel.execute(options.code, {
			cwd: path.resolve(options.session.cwd),
			filename: options.filename,
			env: {
				PI_TOOL_BRIDGE_URL: bridge.url,
				PI_TOOL_BRIDGE_TOKEN: bridge.token,
				PI_TOOL_BRIDGE_SESSION: options.session.sessionId,
			},
			id: runId,
			signal: abortShield.signal,
			onChunk: chunk => {
				chunks.push(chunk);
			},
			onDisplay: output => collectDisplay(output),
		});

		if (result.kernelKilled) {
			lostSessions.add(sessionKeyFor(options.session.sessionId, options.session.cwd));
		}

		if (result.cancelled || abortShield.abortRequested) {
			const timedOut = result.timedOut || abortShield.timedOut;
			const annotation = timedOut
				? `${formatTimeoutNotice(options.timeoutMs)}; ${result.kernelKilled ? "kernel killed, state gone" : "kernel interrupted, state kept"}`
				: result.kernelKilled
					? abortShield.abortRequested
						? "interrupted; kernel killed, state gone"
						: "kernel died mid-cell; state gone"
					: "interrupted; kernel interrupted, state kept";
			chunks.push(`[${annotation}]`);
			return {
				output: chunks.join(""),
				exitCode: undefined,
				cancelled: true,
				displayOutputs,
			};
		}

		return {
			output: chunks.join(""),
			exitCode: result.status === "ok" ? 0 : 1,
			cancelled: false,
			displayOutputs,
		};
	} catch (err) {
		if (options.signal?.aborted || abortShield.abortRequested) {
			const timedOut = abortShield.timedOut || isTimeoutReason(options.signal?.reason);
			chunks.push(`[${timedOut ? formatTimeoutNotice(options.timeoutMs) : "interrupted"}]`);
			return {
				output: chunks.join(""),
				exitCode: undefined,
				cancelled: true,
				displayOutputs,
			};
		}
		const message = err instanceof Error ? (err.stack ?? `${err.name}: ${err.message}`) : String(err);
		chunks.push(message);
		return {
			output: chunks.join(""),
			exitCode: 1,
			cancelled: false,
			displayOutputs,
		};
	} finally {
		unregisterBridge?.();
		abortShield.dispose();
	}
}
