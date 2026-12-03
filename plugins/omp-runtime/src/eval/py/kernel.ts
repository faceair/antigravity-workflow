import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { Subprocess } from "bun";
import { isRecord } from "../../contracts";
import { indexPreludeSnippets, samePreludeSnippet } from "../prelude-sync";
import { type EvalDisplayOutput, type EvalStatusEvent, evalImageMetadata } from "../types";
import { PYTHON_PRELUDE } from "./prelude";
import RUNNER_SCRIPT from "./runner.py" with { type: "text" };
import { enumeratePythonRuntimes, filterEnv, type PythonRuntime } from "./runtime";

export interface PythonPreludeSource {
	name: string;
	exports: string[];
	source: string;
}

export interface KernelExecuteOptions {
	id?: string;
	filename?: string;
	cwd?: string;
	env?: Record<string, string | null>;
	signal?: AbortSignal;
	onChunk?: (text: string) => Promise<void> | void;
	onDisplay?: (output: EvalDisplayOutput) => Promise<void> | void;
	timeoutMs?: number;
}

export interface KernelExecuteResult {
	status: "ok" | "error";
	executionCount?: number;
	error?: { name: string; value: string; traceback: string[] };
	cancelled: boolean;
	timedOut: boolean;
	kernelKilled?: boolean;
}

export interface PythonKernelStartOptions {
	cwd: string;
	stateDir?: string;
	env?: Record<string, string | undefined>;
	signal?: AbortSignal;
	deadlineMs?: number;
}

interface Frame {
	type: "started" | "stdout" | "stderr" | "view" | "image" | "status" | "error" | "done";
	id?: string;
	data?: string;
	text?: string;
	view?: Record<string, unknown>;
	image?: Record<string, unknown>;
	event?: EvalStatusEvent;
	ename?: string;
	evalue?: string;
	traceback?: string[];
	status?: "ok" | "error";
	executionCount?: number;
	cancelled?: boolean;
}

interface PendingExecution {
	resolve: (result: KernelExecuteResult) => void;
	options?: KernelExecuteOptions;
	status: "ok" | "error";
	executionCount?: number;
	error?: { name: string; value: string; traceback: string[] };
	cancelled: boolean;
	timedOut: boolean;
	kernelKilled: boolean;
	settled: boolean;
	escalationTimer?: ReturnType<typeof setTimeout>;
	finalize?: () => void;
}

const SHUTDOWN_GRACE_MS = 1_000;
const STARTUP_TIMEOUT_MS = 10_000;
const INTERRUPT_ESCALATION_MS = 2_000;
const STDERR_TAIL_CHARS = 2_000;
const STOP_DESCRIPTION_WAIT_MS = 200;

const PYTHON_RESERVED_PRELUDE_EXPORTS: Record<string, true> = {
	_omp_prelude: true,
	__omp_prelude__: true,
	__omp_call_tool__: true,
	env: true,
	log: true,
	phase: true,
	read: true,
	write: true,
};

const MIN_PYTHON_MINOR = 9;
const TOO_OLD_EXIT_BASE = 200;
const PYTHON_VERSION_PROBE = `import sys;v=sys.version_info;sys.exit(0 if v>=(3,${MIN_PYTHON_MINOR}) else ${TOO_OLD_EXIT_BASE}+min(v[0],3)*10+min(v[1],9))`;

function isSignalableProcessGroup(pid: number | undefined): pid is number {
	return typeof pid === "number" && Number.isInteger(pid) && pid > 1;
}

function killProcessGroup(pid: number | undefined, signal: NodeJS.Signals): boolean {
	if (process.platform === "win32") return false;
	if (!isSignalableProcessGroup(pid)) return false;
	try {
		process.kill(-pid, signal);
		return true;
	} catch {
		return false;
	}
}

function isTimeoutReason(reason: unknown): boolean {
	if (reason instanceof DOMException) return reason.name === "TimeoutError";
	if (reason instanceof Error) return reason.name === "TimeoutError";
	return false;
}

function safeCwd(cwd: string): string {
	try {
		if (fs.statSync(cwd).isDirectory()) return cwd;
	} catch {
		// Fall through
	}
	return os.tmpdir();
}

async function resolveRunnerScriptPath(): Promise<string> {
	const direct = fileURLToPath(new URL("./runner.py", import.meta.url));
	if (fs.existsSync(direct)) return direct;
	const dir = path.join(os.tmpdir(), "omp-runtime-runners");
	await fs.promises.mkdir(dir, { recursive: true });
	const hash = Bun.hash(RUNNER_SCRIPT).toString(16);
	const staged = path.join(dir, `omp-python-runner-${hash}.py`);
	if (!fs.existsSync(staged)) {
		await Bun.write(staged, RUNNER_SCRIPT);
	}
	return staged;
}

async function findWorkingPythonRuntime(
	cwd: string,
	stateDir?: string,
	signal?: AbortSignal,
): Promise<PythonRuntime> {
	const baseEnv = filterEnv(process.env as Record<string, string | undefined>);
	const runtimes = enumeratePythonRuntimes(cwd, baseEnv, stateDir);
	if (runtimes.length === 0) {
		throw new Error("Python executable not found on PATH");
	}
	const failures: string[] = [];
	const spawnCwd = safeCwd(cwd);
	for (const runtime of runtimes) {
		signal?.throwIfAborted();
		const env: Record<string, string> = {};
		for (const [k, v] of Object.entries(runtime.env)) {
			if (typeof v === "string") env[k] = v;
		}
		try {
			const proc = Bun.spawn([runtime.pythonPath, "-c", PYTHON_VERSION_PROBE], {
				cwd: spawnCwd,
				env,
				stdin: "ignore",
				stdout: "ignore",
				stderr: "pipe",
			});
			const exitCode = await proc.exited;
			if (exitCode === 0) return runtime;
			const encoded = exitCode - TOO_OLD_EXIT_BASE;
			if (encoded >= 20 && encoded <= 39) {
				failures.push(`${runtime.pythonPath}: Python ${Math.floor(encoded / 10)}.${encoded % 10} is too old; 3.${MIN_PYTHON_MINOR}+ required`);
			} else {
				const stderr = (await new Response(proc.stderr).text()).trim();
				failures.push(`${runtime.pythonPath}: exited ${exitCode}${stderr ? ` (${stderr})` : ""}`);
			}
		} catch (err) {
			failures.push(`${runtime.pythonPath}: ${err instanceof Error ? err.message : String(err)}`);
		}
	}
	throw new Error(`No working Python interpreter found. Tried: ${failures.join("; ")}`);
}

async function* readLines(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			buffer += decoder.decode(value, { stream: true });
			let idx = buffer.indexOf("\n");
			while (idx !== -1) {
				yield buffer.slice(0, idx);
				buffer = buffer.slice(idx + 1);
				idx = buffer.indexOf("\n");
			}
		}
		buffer += decoder.decode();
		if (buffer.length > 0) yield buffer;
	} finally {
		try {
			reader.releaseLock();
		} catch {
			// Ignore
		}
	}
}

export class PythonKernel {
	readonly id: string;
	readonly pythonPath: string;
	#proc: Subprocess<"pipe", "pipe", "pipe"> | null = null;
	#stdin: Bun.FileSink | null = null;
	#alive = true;
	#disposed = false;
	#shutdownConfirmed = false;
	#shutdownInFlight: Promise<{ confirmed: boolean }> | null = null;
	#exitedPromise: Promise<number> | null = null;
	#exitReason: string | undefined;
	#stderrTail = "";
	#stderrDrained: Promise<void> = Promise.resolve();
	#exitObserved: Promise<void> = Promise.resolve();
	#pending = new Map<string, PendingExecution>();
	#installedPreludes = new Map<string, PythonPreludeSource>();

	private constructor(id: string, pythonPath: string) {
		this.id = id;
		this.pythonPath = pythonPath;
	}

	isAlive(): boolean {
		return this.#alive && !this.#disposed;
	}

	#setProcess(proc: Subprocess<"pipe", "pipe", "pipe">): void {
		this.#proc = proc;
		this.#stdin = proc.stdin;
		this.#exitedPromise = proc.exited;
		this.#exitObserved = this.#exitedPromise
			.then(code => {
				this.#markDead();
				this.#exitReason = `Python kernel exited with code ${code}`;
				this.#abortPendingExecutions(this.#exitReason, { kernelKilled: true });
			})
			.catch(() => {});
		this.#startReader(proc.stdout as ReadableStream<Uint8Array>);
		this.#startStderrDrain(proc.stderr as ReadableStream<Uint8Array>);
	}

	#markDead(): void {
		this.#alive = false;
	}

	async execute(code: string, options?: KernelExecuteOptions): Promise<KernelExecuteResult> {
		if (!this.isAlive()) {
			throw new Error("Python kernel is not running");
		}
		const msgId = options?.id ?? crypto.randomUUID();
		const payload = JSON.stringify({
			id: msgId,
			code,
			cwd: options?.cwd,
			filename: options?.filename,
			env: options?.env,
		});

		const { promise, resolve } = Promise.withResolvers<KernelExecuteResult>();
		const pending: PendingExecution = {
			resolve,
			options,
			status: "ok",
			cancelled: false,
			timedOut: false,
			kernelKilled: false,
			settled: false,
		};
		this.#pending.set(msgId, pending);

		let requestWritten = false;
		const cleanup = () => {
			clearTimeout(timeoutId);
			clearTimeout(pending.escalationTimer);
			pending.escalationTimer = undefined;
			options?.signal?.removeEventListener("abort", onAbort);
		};

		const finalize = () => {
			if (pending.settled) return;
			pending.settled = true;
			this.#pending.delete(msgId);
			cleanup();
			resolve({
				status: pending.status,
				executionCount: pending.executionCount,
				error: pending.error,
				cancelled: pending.cancelled,
				timedOut: pending.timedOut,
				kernelKilled: pending.kernelKilled,
			});
		};
		pending.finalize = finalize;

		const requestCancel = () => {
			if (pending.settled || pending.escalationTimer) return;
			if (!requestWritten) {
				finalize();
				return;
			}
			void this.#writeLine(JSON.stringify({ type: "interrupt", id: msgId })).catch(() => {});
			void this.interrupt();
			const escalation = setTimeout(() => {
				if (pending.settled) return;
				pending.kernelKilled = true;
				void this.shutdown();
			}, INTERRUPT_ESCALATION_MS);
			escalation.unref?.();
			pending.escalationTimer = escalation;
		};

		const onAbort = () => {
			pending.cancelled = true;
			pending.timedOut = pending.timedOut || isTimeoutReason(options?.signal?.reason);
			requestCancel();
		};

		const timeoutId =
			typeof options?.timeoutMs === "number" && options.timeoutMs > 0
				? setTimeout(() => {
						pending.timedOut = true;
						pending.cancelled = true;
						requestCancel();
					}, options.timeoutMs)
				: undefined;

		if (options?.signal) {
			if (options.signal.aborted) {
				onAbort();
			} else {
				options.signal.addEventListener("abort", onAbort, { once: true });
				if (options.signal.aborted) {
					options.signal.removeEventListener("abort", onAbort);
					onAbort();
				}
			}
		}

		if (pending.settled) return promise;

		requestWritten = true;
		const transportFailed = (err: unknown) => {
			if (!pending.settled) {
				pending.status = "error";
				pending.cancelled = true;
				pending.kernelKilled = true;
				pending.error = {
					name: "TransportError",
					value: err instanceof Error ? err.message : String(err),
					traceback: [],
				};
				finalize();
			}
			void this.shutdown();
		};

		try {
			await this.#writeLine(payload, transportFailed);
		} catch (err) {
			transportFailed(err);
		}

		return promise;
	}

	async interrupt(): Promise<void> {
		if (!this.#proc || this.#disposed) return;
		try {
			this.#proc.kill("SIGINT");
		} catch {
			// Ignore
		}
	}

	shutdown(options?: { timeoutMs?: number }): Promise<{ confirmed: boolean }> {
		if (this.#shutdownConfirmed) return Promise.resolve({ confirmed: true });
		this.#shutdownInFlight ??= this.#shutdown(options).finally(() => {
			this.#shutdownInFlight = null;
		});
		return this.#shutdownInFlight;
	}

	async #shutdown(options?: { timeoutMs?: number }): Promise<{ confirmed: boolean }> {
		this.#markDead();
		this.#abortPendingExecutions("Python kernel shutdown", { kernelKilled: true });
		const timeoutMs = options?.timeoutMs ?? SHUTDOWN_GRACE_MS;
		const proc = this.#proc;
		if (!proc) {
			this.#shutdownConfirmed = true;
			this.#disposed = true;
			return { confirmed: true };
		}
		try {
			await this.#writeLine(JSON.stringify({ type: "exit" })).catch(() => {});
		} catch {
			// Ignore
		}
		try {
			this.#stdin?.end();
		} catch {
			// Ignore
		}
		let result = await this.#waitForExitWithTimeout(timeoutMs);
		if (result === null) {
			try {
				proc.kill("SIGTERM");
			} catch {
				// Ignore
			}
			killProcessGroup(proc.pid, "SIGTERM");
			result = await this.#waitForExitWithTimeout(timeoutMs);
			if (result === null) {
				try {
					proc.kill("SIGKILL");
				} catch {
					// Ignore
				}
			}
		}
		killProcessGroup(proc.pid, "SIGKILL");
		if (result === null) result = await this.#waitForExitWithTimeout(timeoutMs);
		const confirmed = result !== null;
		this.#shutdownConfirmed = confirmed;
		this.#disposed = true;
		return { confirmed };
	}

	async syncPreludes(
		preludes: readonly PythonPreludeSource[],
		signal: AbortSignal | undefined,
		timeoutMs: number,
	): Promise<void> {
		const desired = indexPreludeSnippets(preludes, name => Object.hasOwn(PYTHON_RESERVED_PRELUDE_EXPORTS, name));

		const removedExports: string[] = [];
		const changed: PythonPreludeSource[] = [];
		for (const [name, installed] of this.#installedPreludes) {
			const next = desired.get(name);
			if (next && samePreludeSnippet(next, installed)) continue;
			removedExports.push(...installed.exports);
		}
		for (const [name, prelude] of desired) {
			const installed = this.#installedPreludes.get(name);
			if (installed && samePreludeSnippet(prelude, installed)) continue;
			changed.push(prelude);
		}
		if (removedExports.length === 0 && changed.length === 0) return;

		const source: string[] = [];
		if (removedExports.length > 0) {
			source.push(
				`for __omp_export in ${JSON.stringify(removedExports)}:\n    globals().pop(__omp_export, None)`,
				'globals().pop("__omp_export", None)',
			);
		}
		for (const prelude of changed) source.push(prelude.source);
		await this.#executeWithBudget(source.join("\n"), signal, timeoutMs, "Python eval prelude sync");

		this.#installedPreludes.clear();
		for (const [name, prelude] of desired) {
			this.#installedPreludes.set(name, {
				name,
				exports: [...prelude.exports],
				source: prelude.source,
			});
		}
	}

	async #executeWithBudget(
		code: string,
		signal: AbortSignal | undefined,
		timeoutMs: number,
		label: string,
	): Promise<void> {
		const controller = new AbortController();
		const cleanups: Array<() => void> = [];
		if (signal) {
			if (signal.aborted) controller.abort(signal.reason);
			else {
				const onAbort = () => controller.abort(signal.reason);
				signal.addEventListener("abort", onAbort, { once: true });
				cleanups.push(() => signal.removeEventListener("abort", onAbort));
			}
		}
		const timer =
			timeoutMs > 0
				? setTimeout(() => controller.abort(new DOMException(`${label} timed out`, "TimeoutError")), timeoutMs)
				: undefined;
		if (timer) cleanups.push(() => clearTimeout(timer));
		try {
			controller.signal.throwIfAborted();
			const result = await this.execute(code, { signal: controller.signal });
			if (result.cancelled) {
				controller.signal.throwIfAborted();
				throw new Error(`${label} failed: ${await this.#describeStop()}`);
			}
			if (result.status === "error") {
				const reason = result.error?.value ?? "Python kernel init failed";
				throw new Error(`${label} failed: ${reason}`);
			}
		} finally {
			for (const cleanup of cleanups) cleanup();
		}
	}

	async #describeStop(): Promise<string> {
		await Promise.race([Promise.all([this.#stderrDrained, this.#exitObserved]), Bun.sleep(STOP_DESCRIPTION_WAIT_MS)]);
		const reason = this.#exitReason ?? "Python kernel stopped responding";
		const tail = this.#stderrTail.trim();
		return tail ? `${reason}; stderr: ${tail}` : reason;
	}

	#abortPendingExecutions(reason: string, options?: { kernelKilled?: boolean }): void {
		if (this.#pending.size === 0) return;
		const pending = Array.from(this.#pending.values());
		this.#pending.clear();
		const kernelKilledDefault = options?.kernelKilled ?? false;
		for (const entry of pending) {
			if (entry.settled) continue;
			entry.settled = true;
			void entry.options?.onChunk?.(`[kernel] ${reason}\n`);
			entry.resolve({
				status: "error",
				cancelled: true,
				timedOut: entry.timedOut,
				executionCount: entry.executionCount,
				error: entry.error,
				kernelKilled: entry.kernelKilled || kernelKilledDefault,
			});
		}
	}

	async #writeLine(line: string, onWriteFailed?: (err: unknown) => void): Promise<void> {
		if (!this.#stdin) throw new Error("Python kernel stdin is not open");
		const stdin = this.#stdin;
		const write = Promise.try(() => stdin.write(`${line}\n`));
		void write.catch(() => {});
		void Promise.all([write, Promise.try(() => stdin.flush())]).catch(err => {
			onWriteFailed?.(err);
		});
	}

	#startReader(stream: ReadableStream<Uint8Array>): void {
		const loop = async () => {
			try {
				for await (const line of readLines(stream)) {
					if (!line.trim()) continue;
					let frame: Frame;
					try {
						frame = JSON.parse(line) as Frame;
					} catch {
						continue;
					}
					await this.#handleFrame(frame);
				}
			} catch {
				// Ignore
			}
		};
		void loop();
	}

	#startStderrDrain(stream: ReadableStream<Uint8Array>): void {
		const reader = stream.getReader();
		const decoder = new TextDecoder();
		const loop = async () => {
			try {
				while (true) {
					const { done, value } = await reader.read();
					if (done) break;
					const text = decoder.decode(value, { stream: true });
					if (text.trim()) {
						this.#stderrTail = (this.#stderrTail + text).slice(-STDERR_TAIL_CHARS);
					}
				}
			} catch {
				// Ignore
			} finally {
				try {
					reader.releaseLock();
				} catch {
					// Ignore
				}
			}
		};
		this.#stderrDrained = loop();
	}

	async #handleFrame(frame: Frame): Promise<void> {
		const rid = frame.id;
		if (!rid) return;
		const pending = this.#pending.get(rid);
		if (!pending) return;

		switch (frame.type) {
			case "started":
				return;
			case "stdout":
			case "stderr": {
				const text = frame.data ?? "";
				if (text && pending.options?.onChunk) {
					await pending.options.onChunk(text);
				}
				return;
			}
			case "view": {
				if (typeof frame.text === "string" && isRecord(frame.view) && pending.options?.onDisplay) {
					await pending.options.onDisplay({ type: "view", text: frame.text, view: frame.view });
				}
				return;
			}
			case "image": {
				const image = frame.image;
				if (
					isRecord(image) &&
					typeof image.data === "string" &&
					typeof image.mimeType === "string" &&
					pending.options?.onDisplay
				) {
					await pending.options.onDisplay({
						type: "image",
						data: image.data,
						mimeType: image.mimeType,
						...evalImageMetadata(image),
					});
				}
				return;
			}
			case "status": {
				if (isRecord(frame.event) && typeof frame.event.op === "string" && pending.options?.onDisplay) {
					await pending.options.onDisplay({ type: "status", event: frame.event });
				}
				return;
			}
			case "error": {
				const traceback = Array.isArray(frame.traceback) ? frame.traceback.map(String) : [];
				pending.status = "error";
				pending.error = {
					name: String(frame.ename ?? "Error"),
					value: String(frame.evalue ?? ""),
					traceback,
				};
				const message =
					traceback.length > 0 ? `${traceback.join("\n")}\n` : `${pending.error.name}: ${pending.error.value}\n`;
				if (pending.options?.onChunk) {
					await pending.options.onChunk(message);
				}
				return;
			}
			case "done": {
				if (typeof frame.executionCount === "number") {
					pending.executionCount = frame.executionCount;
				}
				if (frame.status === "error" && pending.status === "ok") {
					pending.status = "error";
				}
				if (frame.cancelled) {
					pending.cancelled = true;
				}
				pending.finalize?.();
				return;
			}
		}
	}

	#waitForExitWithTimeout(timeoutMs: number): Promise<number | null> {
		if (!this.#exitedPromise) return Promise.resolve(0);
		const timeout = new Promise<null>(resolve => {
			const timer = setTimeout(() => resolve(null), Math.max(0, timeoutMs));
			timer.unref?.();
		});
		return Promise.race([this.#exitedPromise.then(code => code as number | null), timeout]);
	}

	static async start(options: PythonKernelStartOptions): Promise<PythonKernel> {
		const runtime = await findWorkingPythonRuntime(options.cwd, options.stateDir, options.signal);
		const spawnEnv: Record<string, string> = {};
		for (const [key, value] of Object.entries(runtime.env)) {
			if (typeof value === "string") spawnEnv[key] = value;
		}
		for (const [key, value] of Object.entries(options.env ?? {})) {
			if (typeof value === "string") spawnEnv[key] = value;
		}
		spawnEnv.PYTHONUNBUFFERED = "1";
		spawnEnv.PYTHONIOENCODING = "utf-8";
		spawnEnv.PYTHONUTF8 = "1";
		if (process.platform === "darwin") spawnEnv.MallocLargeCache ??= "0";

		const scriptPath = await resolveRunnerScriptPath();
		const kernel = new PythonKernel(crypto.randomUUID(), runtime.pythonPath);
		const proc = Bun.spawn([runtime.pythonPath, "-u", scriptPath], {
			cwd: safeCwd(options.cwd),
			detached: process.platform !== "win32",
			env: spawnEnv,
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
			windowsHide: true,
		});
		kernel.#setProcess(proc);

		const remaining = options.deadlineMs !== undefined ? Math.max(1, options.deadlineMs - Date.now()) : STARTUP_TIMEOUT_MS;
		const startupBudget = Math.min(remaining, STARTUP_TIMEOUT_MS);

		try {
			const initScript = buildInitScript(options.cwd, options.env);
			await kernel.#executeWithBudget(initScript, options.signal, startupBudget, "Python kernel init");
			await kernel.#executeWithBudget(PYTHON_PRELUDE, options.signal, startupBudget, "Python kernel prelude");
			return kernel;
		} catch (err) {
			await kernel.shutdown({ timeoutMs: SHUTDOWN_GRACE_MS }).catch(() => {});
			throw err;
		}
	}
}

function buildInitScript(cwd: string, env?: Record<string, string | undefined>): string {
	const envEntries = Object.entries(env ?? {}).filter(([, value]) => value !== undefined);
	const envPayload = Object.fromEntries(envEntries);
	return [
		"import os, sys",
		`__omp_cwd = ${JSON.stringify(cwd)}`,
		`__omp_env = ${JSON.stringify(envPayload)}`,
		"for __omp_key, __omp_val in __omp_env.items():\n    os.environ[__omp_key] = __omp_val",
		"if __omp_cwd not in sys.path:\n    sys.path.insert(0, __omp_cwd)",
	].join("\n");
}
