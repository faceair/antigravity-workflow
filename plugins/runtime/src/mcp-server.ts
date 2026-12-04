#!/usr/bin/env bun
/**
 * Stdio JSON-RPC 2.0 MCP server for omp-runtime (`eval`, `eval_wait`, `runtime_status`),
 * plus a per-process Unix domain control socket for Antigravity lifecycle hooks.
 */
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import * as readline from "node:readline";
import { isRecord, ToolAbortError, ToolError, type ToolResult } from "./contracts";
import { RuntimeSessionRouter } from "./session-router";

const SERVER_NAME = "runtime_eval";
const SERVER_VERSION = "1.0.0";
const MAX_WAIT_SLICE_SEC = 150;
const DEFAULT_WAIT_SLICE_SEC = 120;

interface EvalJob {
	readonly jobId: string;
	readonly sessionId: string;
	readonly startedAt: number;
	readonly controller: AbortController;
	promise: Promise<ToolResult>;
	settled: boolean;
	result?: ToolResult;
	error?: unknown;
}

const TOOLS = [
	{
		name: "eval",
		description:
			"Execute one stateful Python ('py') or JavaScript/TypeScript ('js') cell in a retained per-conversation runtime with built-in `browser` (Chrome Relay extension) and `computer` (native desktop AX, screenshot, and background/takeover input) globals. Never repeat successful setup; Python is a plain asyncio subprocess (top-level `await`, no `asyncio.run()` or IPython); JS runs in Bun (top-level `await`/`return`). Supports `read`/`write`/`env` and standalone `%load <path>`, `%pip install ...` (py), or `%bun add ...` (js) cells. A compact API guide is attached automatically on first `browser` or `computer` use per session.",
		inputSchema: {
			type: "object",
			properties: {
				language: {
					type: "string",
					enum: ["py", "js"],
					description: "'py' for retained asyncio Python kernel; 'js' for retained Bun VM worker.",
				},
				code: {
					type: "string",
					description: "Inline Python/JS code, or a standalone %load / %pip install / %bun add command.",
				},
				cwd: {
					type: "string",
					description: "Optional working directory override (defaults to active workspace cwd).",
				},
				title: {
					type: "string",
					description: "Optional short label describing this cell.",
				},
				timeout: {
					type: "number",
					description: "Cell runtime timeout in seconds (default 30; 0 disables watchdog; paused during browser/computer host calls).",
				},
				reset: {
					type: "boolean",
					description: "Recreate only this language's retained kernel before running the cell.",
				},
				session_id: {
					type: "string",
					description: "Session ID (automatically bound by PreToolUse hook to Antigravity conversationId).",
				},
			},
			required: ["language", "code"],
			additionalProperties: false,
		},
	},
	{
		name: "eval_wait",
		description:
			"Continue waiting on a long-running `eval` cell that returned status='running' with a job_id.",
		inputSchema: {
			type: "object",
			properties: {
				job_id: {
					type: "string",
					description: "Job ID returned by an in-progress `eval` call.",
				},
				wait_seconds: {
					type: "number",
					description: "Seconds to wait in this slice (1-150, default 120).",
				},
			},
			required: ["job_id"],
			additionalProperties: false,
		},
	},
	{
		name: "runtime_status",
		description:
			"Inspect JS/Python kernel availability, Chrome Relay connection & open tabs, and macOS desktop permissions (Screen Recording / Accessibility), install the Chrome Relay Native Host, or close active sessions.",
		inputSchema: {
			type: "object",
			properties: {
				action: {
					type: "string",
					enum: ["status", "install_browser_relay", "close_session", "close_all"],
					description: "Action to perform (default 'status').",
				},
				session_id: {
					type: "string",
					description: "Optional session ID for 'status' or 'close_session'.",
				},
			},
			additionalProperties: false,
		},
	},
] as const;

export interface OmpMcpServerOptions {
	router?: RuntimeSessionRouter;
	defaultWaitSliceSec?: number;
}

export class OmpMcpServer {
	readonly router: RuntimeSessionRouter;
	readonly #defaultWaitSliceSec: number;
	readonly #jobs = new Map<string, EvalJob>();
	readonly #activeRequests = new Map<string | number, { controller: AbortController; cancelled: boolean }>();
	#controlServer: net.Server | null = null;
	#controlSockPath: string | null = null;

	constructor(options: OmpMcpServerOptions | RuntimeSessionRouter = {}) {
		if (options instanceof RuntimeSessionRouter) {
			this.router = options;
			this.#defaultWaitSliceSec = DEFAULT_WAIT_SLICE_SEC;
		} else {
			this.router = options.router ?? new RuntimeSessionRouter();
			this.#defaultWaitSliceSec = options.defaultWaitSliceSec ?? DEFAULT_WAIT_SLICE_SEC;
		}
	}

	get controlSocketPath(): string | null {
		return this.#controlSockPath;
	}

	/**
	 * Bind a unique per-process control socket under `<stateDir>/sockets/mcp-<pid>-<id>.sock`
	 * so multiple concurrent MCP server processes never unlink or hijack each other's socket.
	 */
	startControlSocket(sockPath?: string): string {
		const targetPath =
			sockPath ??
			path.join(
				this.router.stateDir,
				"sockets",
				`mcp-${process.pid}-${crypto.randomUUID().replace(/-/g, "").slice(0, 8)}.sock`,
			);
		const dir = path.dirname(targetPath);
		fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
		try {
			fs.chmodSync(dir, 0o700);
		} catch {}

		const server = net.createServer(conn => {
			let buf = "";
			conn.setEncoding("utf8");
			conn.on("data", chunk => {
				buf += chunk;
				let idx: number;
				while ((idx = buf.indexOf("\n")) >= 0) {
					const line = buf.slice(0, idx).trim();
					buf = buf.slice(idx + 1);
					if (!line) continue;
					try {
						const msg: unknown = JSON.parse(line);
						if (isRecord(msg)) void this.#handleControlMessage(msg);
					} catch {
						// Ignore malformed control frames.
					}
				}
			});
			conn.on("error", () => {});
		});
		server.on("error", () => {});
		server.listen(targetPath, () => {
			try {
				fs.chmodSync(targetPath, 0o600);
			} catch {}
		});
		server.unref();
		this.#controlServer = server;
		this.#controlSockPath = targetPath;
		return targetPath;
	}

	abortJobsForSession(sessionId: string, reason = "Session turn cancelled"): void {
		const id = sessionId.trim() || "default";
		for (const [jobId, job] of this.#jobs.entries()) {
			if (job.sessionId === id && !job.settled) {
				job.controller.abort(new ToolAbortError(reason));
				this.#jobs.delete(jobId);
			}
		}
	}

	async #handleControlMessage(msg: Record<string, unknown>): Promise<void> {
		const op = msg.op;
		const sessionId = typeof msg.sessionId === "string" ? msg.sessionId : "default";
		if (op === "turn_start") {
			this.router.handleTurnStart({
				sessionId,
				cwd: typeof msg.cwd === "string" ? msg.cwd : undefined,
				modelName: typeof msg.modelName === "string" ? msg.modelName : undefined,
				acknowledgeEscape: msg.acknowledgeEscape === true,
				beginTurn: typeof msg.beginTurn === "boolean" ? msg.beginTurn : undefined,
			});
		} else if (op === "turn_end") {
			if (msg.reason === "USER_CANCELED") {
				this.abortJobsForSession(sessionId, "User canceled turn");
			}
			await this.router.handleTurnEnd(sessionId);
		} else if (op === "close_session") {
			this.abortJobsForSession(sessionId, "Session closed");
			await this.router.closeSession(sessionId);
		}
	}

	async handleCallTool(
		name: string,
		args: Record<string, unknown>,
		requestSignal?: AbortSignal,
	): Promise<ToolResult> {
		switch (name) {
			case "eval": {
				const language = args.language;
				if (language !== "py" && language !== "js") {
					throw new ToolError("eval requires language to be 'py' or 'js'");
				}
				if (typeof args.code !== "string") {
					throw new ToolError("eval requires a string 'code' parameter");
				}
				const sessionId = typeof args.session_id === "string" ? args.session_id.trim() : "";
				if (!sessionId) {
					throw new ToolError(
						"eval requires a bound session_id (injected automatically by the omp-runtime PreToolUse hook).",
					);
				}
				const jobId = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
				const controller = new AbortController();
				const job: EvalJob = {
					jobId,
					sessionId,
					startedAt: Date.now(),
					controller,
					settled: false,
					promise: Promise.resolve({ content: [] }),
				};
				job.promise = this.router
					.executeEval(
						{
							language,
							code: args.code,
							cwd: typeof args.cwd === "string" ? args.cwd : undefined,
							title: typeof args.title === "string" ? args.title : undefined,
							timeout: typeof args.timeout === "number" ? args.timeout : undefined,
							reset: typeof args.reset === "boolean" ? args.reset : undefined,
							sessionId,
						},
						controller.signal,
					)
					.then(
						res => {
							job.settled = true;
							job.result = res;
							return res;
						},
						err => {
							job.settled = true;
							job.error = err;
							throw err;
						},
					);
				// Prevent unhandled rejection when a sliced/cancelled job rejects before/without eval_wait.
				void job.promise.catch(() => {});
				this.#jobs.set(jobId, job);
				return await this.#waitJobSlice(job, this.#defaultWaitSliceSec, requestSignal);
			}

			case "eval_wait": {
				const jobId = typeof args.job_id === "string" ? args.job_id.trim() : "";
				if (!jobId) throw new ToolError("eval_wait requires a non-empty 'job_id'");
				const job = this.#jobs.get(jobId);
				if (!job) {
					throw new ToolError(`Unknown or already completed job_id: ${jobId}`);
				}
				const waitSec =
					typeof args.wait_seconds === "number" && Number.isFinite(args.wait_seconds)
						? Math.max(0.05, Math.min(MAX_WAIT_SLICE_SEC, args.wait_seconds))
						: this.#defaultWaitSliceSec;
				return await this.#waitJobSlice(job, waitSec, requestSignal);
			}

			case "runtime_status": {
				const action = typeof args.action === "string" ? args.action : "status";
				const sessionId = typeof args.session_id === "string" ? args.session_id : undefined;
				if (action === "status") {
					const report = await this.router.getStatus(sessionId);
					return {
						content: [{ type: "text", text: JSON.stringify(report, null, 2) }],
					};
				}
				if (action === "install_browser_relay") {
					const result = await this.router.installBrowserRelay();
					return {
						content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
					};
				}
				if (action === "close_session") {
					if (sessionId) this.abortJobsForSession(sessionId, "Session closed");
					const closedId = await this.router.closeSession(sessionId);
					return {
						content: [{ type: "text", text: JSON.stringify({ closed: closedId }, null, 2) }],
					};
				}
				if (action === "close_all") {
					for (const job of this.#jobs.values()) {
						job.controller.abort(new ToolAbortError("Runtime closed all sessions"));
					}
					this.#jobs.clear();
					await this.router.disposeAll();
					return {
						content: [{ type: "text", text: JSON.stringify({ closedAll: true }, null, 2) }],
					};
				}
				throw new ToolError(`Unknown runtime_status action: ${action}`);
			}

			default:
				throw new ToolError(`Unknown tool: ${name}`);
		}
	}

	async #waitJobSlice(
		job: EvalJob,
		sliceSeconds: number,
		requestSignal: AbortSignal | undefined,
	): Promise<ToolResult> {
		if (requestSignal?.aborted) {
			this.#jobs.delete(job.jobId);
			job.controller.abort(new ToolAbortError("MCP request cancelled"));
			throw new ToolAbortError("MCP request cancelled");
		}

		let timer: ReturnType<typeof setTimeout> | undefined;
		let removeAbortListener: (() => void) | undefined;

		try {
			const timeoutOutcome = new Promise<"running">(resolve => {
				timer = setTimeout(() => resolve("running"), sliceSeconds * 1000);
				timer.unref?.();
			});

			const cancelOutcome = new Promise<"cancelled">(resolve => {
				if (!requestSignal) return;
				const onAbort = () => {
					job.controller.abort(new ToolAbortError("MCP request cancelled"));
					resolve("cancelled");
				};
				requestSignal.addEventListener("abort", onAbort, { once: true });
				removeAbortListener = () => requestSignal.removeEventListener("abort", onAbort);
			});

			const outcome = await Promise.race([
				job.promise.then(() => "done" as const, () => "done" as const),
				timeoutOutcome,
				cancelOutcome,
			]);

			if (outcome === "cancelled") {
				this.#jobs.delete(job.jobId);
				throw new ToolAbortError("MCP request cancelled");
			}

			if (outcome === "running" && !job.settled) {
				const elapsedSeconds = Math.round((Date.now() - job.startedAt) / 1000);
				return {
					content: [
						{
							type: "text",
							text: JSON.stringify(
								{
									status: "running",
									job_id: job.jobId,
									elapsed_seconds: elapsedSeconds,
									message: `Eval cell is still running (${elapsedSeconds}s elapsed). Call eval_wait(job_id="${job.jobId}") to continue waiting.`,
								},
								null,
								2,
							),
						},
					],
				};
			}

			this.#jobs.delete(job.jobId);
			if (job.error !== undefined) {
				throw job.error;
			}
			return job.result ?? { content: [{ type: "text", text: "(no output)" }] };
		} finally {
			if (timer) clearTimeout(timer);
			removeAbortListener?.();
		}
	}

	cancelRequest(id: string | number): void {
		const entry = this.#activeRequests.get(id);
		if (entry) {
			entry.cancelled = true;
			entry.controller.abort(new ToolAbortError("Cancelled by client"));
			this.#activeRequests.delete(id);
		}
	}

	async handleRpcMessage(msg: Record<string, unknown>, send: (payload: Record<string, unknown>) => void): Promise<void> {
		const method = msg.method;
		const hasId = "id" in msg && (typeof msg.id === "string" || typeof msg.id === "number" || msg.id === null);
		const reqId = hasId ? (msg.id as string | number | null) : undefined;
		const params = isRecord(msg.params) ? msg.params : {};

		if (method === "notifications/initialized") {
			return;
		}
		if (method === "notifications/cancelled") {
			const requestId = params.requestId;
			if (typeof requestId === "string" || typeof requestId === "number") {
				this.cancelRequest(requestId);
			}
			return;
		}
		if (!hasId || typeof method !== "string") {
			return;
		}

		if (method === "initialize") {
			const clientVersion =
				typeof params.protocolVersion === "string" && params.protocolVersion.trim()
					? params.protocolVersion
					: "2024-11-05";
			send({
				jsonrpc: "2.0",
				id: reqId,
				result: {
					protocolVersion: clientVersion,
					capabilities: { tools: {} },
					serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
				},
			});
			return;
		}

		if (method === "ping") {
			send({ jsonrpc: "2.0", id: reqId, result: {} });
			return;
		}

		if (method === "tools/list") {
			send({
				jsonrpc: "2.0",
				id: reqId,
				result: { tools: TOOLS },
			});
			return;
		}

		if (method === "tools/call") {
			const toolName = typeof params.name === "string" ? params.name : "";
			const rawArgs = isRecord(params.arguments) ? params.arguments : {};
			const entry = { controller: new AbortController(), cancelled: false };
			if (reqId !== null && reqId !== undefined) {
				this.#activeRequests.set(reqId, entry);
			}
			try {
				const result = await this.handleCallTool(toolName, rawArgs, entry.controller.signal);
				if (entry.cancelled) return;
				const wireContent = result.content.map(block =>
					block.type === "image"
						? { type: "image", data: block.data, mimeType: block.mimeType }
						: { type: "text", text: block.text },
				);
				send({
					jsonrpc: "2.0",
					id: reqId,
					result: {
						content: wireContent,
						...(result.isError ? { isError: true } : {}),
					},
				});
			} catch (err) {
				if (entry.cancelled) return;
				const message = err instanceof Error ? err.message : String(err);
				send({
					jsonrpc: "2.0",
					id: reqId,
					result: {
						content: [{ type: "text", text: `Error: ${message}` }],
						isError: true,
					},
				});
			} finally {
				if (reqId !== null && reqId !== undefined) {
					this.#activeRequests.delete(reqId);
				}
			}
			return;
		}

		send({
			jsonrpc: "2.0",
			id: reqId,
			error: { code: -32601, message: `Method not found: ${method}` },
		});
	}

	async close(): Promise<void> {
		for (const entry of this.#activeRequests.values()) {
			entry.cancelled = true;
			entry.controller.abort(new ToolAbortError("Server shutting down"));
		}
		this.#activeRequests.clear();
		for (const job of this.#jobs.values()) {
			job.controller.abort(new ToolAbortError("Server shutting down"));
		}
		this.#jobs.clear();

		const sockToClose = this.#controlSockPath;
		this.#controlSockPath = null;
		if (this.#controlServer) {
			this.#controlServer.close();
			this.#controlServer = null;
		}
		if (sockToClose) {
			try {
				if (fs.existsSync(sockToClose)) fs.unlinkSync(sockToClose);
			} catch {}
		}
		await this.router.disposeAll();
	}
}

async function runStdioServer(): Promise<void> {
	const server = new OmpMcpServer();
	server.startControlSocket();

	const send = (payload: Record<string, unknown>) => {
		process.stdout.write(`${JSON.stringify(payload)}\n`);
	};

	const pending = new Set<Promise<void>>();
	let shutdownPromise: Promise<void> | null = null;
	const shutdown = (): Promise<void> => {
		if (!shutdownPromise) {
			shutdownPromise = (async () => {
				await server.close();
				await Promise.allSettled(pending);
				process.exit(0);
			})();
		}
		return shutdownPromise;
	};

	process.once("SIGINT", () => void shutdown());
	process.once("SIGTERM", () => void shutdown());
	process.stdin.once("end", () => void shutdown());

	const rl = readline.createInterface({
		input: process.stdin,
		crlfDelay: Infinity,
	});

	for await (const rawLine of rl) {
		if (shutdownPromise) break;
		const line = rawLine.trim();
		if (!line) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch (err) {
			send({
				jsonrpc: "2.0",
				id: null,
				error: { code: -32700, message: `Parse error: ${err instanceof Error ? err.message : String(err)}` },
			});
			continue;
		}
		if (!isRecord(parsed)) continue;
		const task = server.handleRpcMessage(parsed, send).finally(() => pending.delete(task));
		pending.add(task);
	}

	await shutdown();
}

if (import.meta.main) {
	void runStdioServer();
}
