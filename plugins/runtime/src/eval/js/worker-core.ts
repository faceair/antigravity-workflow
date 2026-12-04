import { isRecord, ToolError } from "../../contracts";
import { JsRuntime, type RuntimeHooks } from "./shared/runtime";
import {
	errorFromRunPayload,
	evalErrorPayload,
	type SessionSnapshot,
	type ToolReply,
	type Transport,
	type WorkerInbound,
	type WorkerOutbound,
} from "./worker-protocol";

interface PendingTool {
	resolve(value: unknown): void;
	reject(error: Error): void;
}

interface ActiveRun {
	runId: string;
	filename: string;
	floatingRejections: unknown[];
}

type RunResult = Extract<WorkerOutbound, { type: "result" }>;

const RECENT_CELL_FILES_MAX = 256;
const LATE_REJECTION_NOTICES_MAX = 10;

function foldFloatingRejections(active: ActiveRun, result: RunResult, hooks: RuntimeHooks): RunResult {
	const rejections = active.floatingRejections;
	if (rejections.length === 0) return result;
	let folded = result;
	let reported = rejections;
	if (result.ok) {
		const error = evalErrorPayload(rejections[0]);
		const message = `Unhandled rejection (missing await?): ${error.message}`;
		if (error.stack) {
			const name = error.name ?? "Error";
			const header = error.message ? `${name}: ${error.message}` : name;
			const annotatedHeader = `${name}: ${message}`;
			error.stack =
				error.stack === header || error.stack.startsWith(`${header}\n`)
					? annotatedHeader + error.stack.slice(header.length)
					: `${error.stack}\n${annotatedHeader}`;
		}
		error.message = message;
		folded = { type: "result", runId: active.runId, ok: false, error };
		reported = rejections.slice(1);
	}
	for (const reason of reported) {
		const payload = evalErrorPayload(reason);
		hooks.onText(`[unhandled rejection] ${payload.name ?? "Error"}: ${payload.message}\n`);
	}
	return folded;
}

export class WorkerCore {
	#transport: Transport;
	#runtime: JsRuntime | null = null;
	#runs = new Map<string, ActiveRun>();
	#pendingTools = new Map<string, PendingTool>();
	#recentCellFiles = new Set<string>();
	#lateRejections: string[] = [];
	#omittedLateRejections = 0;
	#unsubscribe: () => void;
	#uninstallRejectionGuard: () => void;

	constructor(transport: Transport) {
		this.#transport = transport;
		this.#unsubscribe = transport.onMessage(msg => this.#handle(msg));
		this.#uninstallRejectionGuard = this.#installRejectionGuard();
	}

	#installRejectionGuard(): () => void {
		const onRejection = (reason: unknown): void => {
			if (this.#consumeRejection(reason)) return;
			setTimeout(() => {
				throw reason;
			}, 0);
		};
		process.on("unhandledRejection", onRejection);
		return () => {
			process.off("unhandledRejection", onRejection);
		};
	}

	#consumeRejection(reason: unknown): boolean {
		const stack = reason instanceof Error && typeof reason.stack === "string" ? reason.stack : undefined;
		if (stack) {
			let owner: ActiveRun | undefined;
			let ownerIndex = -1;
			for (const run of this.#runs.values()) {
				const index = stack.lastIndexOf(run.filename);
				if (index > ownerIndex) {
					ownerIndex = index;
					owner = run;
				}
			}
			if (owner) {
				owner.floatingRejections.push(reason);
				return true;
			}
			let recent: string | undefined;
			let recentIndex = -1;
			for (const filename of this.#recentCellFiles) {
				const index = stack.lastIndexOf(filename);
				if (index > recentIndex) {
					recentIndex = index;
					recent = filename;
				}
			}
			if (recent) {
				const payload = evalErrorPayload(reason);
				if (this.#lateRejections.length < LATE_REJECTION_NOTICES_MAX) {
					this.#lateRejections.push(
						`[unhandled rejection from finished cell ${recent}; missing await?] ${payload.stack ?? `${payload.name ?? "Error"}: ${payload.message}`}\n`,
					);
				} else {
					this.#omittedLateRejections++;
				}
				return true;
			}
		}
		if (this.#runs.size === 1) {
			const only = this.#runs.values().next().value;
			only?.floatingRejections.push(reason);
			return true;
		}
		return false;
	}

	#handle(msg: WorkerInbound): void {
		switch (msg.type) {
			case "init":
				try {
					this.#ensureRuntime(msg.snapshot);
					this.#transport.send({ type: "ready" });
				} catch (error) {
					this.#transport.send({ type: "init-failed", error: evalErrorPayload(error) });
				}
				return;
			case "run":
				void this.#runOne(msg.runId, msg.code, msg.filename, msg.snapshot);
				return;
			case "tool-reply":
				this.#deliverToolReply(msg.id, msg.reply);
				return;
			case "close":
				this.#close();
				return;
		}
	}

	#ensureRuntime(snapshot: SessionSnapshot): JsRuntime {
		if (this.#runtime) {
			this.#runtime.setCwd(snapshot.cwd);
			this.#runtime.setPackageRoot(snapshot.packageRoot);
			this.#runtime.setLocalRoots(snapshot.localRoots);
			return this.#runtime;
		}
		this.#runtime = new JsRuntime({
			initialCwd: snapshot.cwd,
			sessionId: snapshot.sessionId,
			localRoots: snapshot.localRoots,
			packageRoot: snapshot.packageRoot,
		});
		return this.#runtime;
	}

	async #runOne(runId: string, code: string, filename: string, snapshot: SessionSnapshot): Promise<void> {
		const active: ActiveRun = { runId, filename, floatingRejections: [] };
		this.#runs.set(runId, active);
		const hooks: RuntimeHooks = {
			onText: chunk => this.#transport.send({ type: "text", runId, chunk }),
			onDisplay: output => this.#transport.send({ type: "display", runId, output }),
			callTool: (name, args) => this.#callTool(active, name, args),
		};
		for (const notice of this.#lateRejections.splice(0)) hooks.onText(notice);
		if (this.#omittedLateRejections > 0) {
			hooks.onText(`[+${this.#omittedLateRejections} more late rejections]\n`);
			this.#omittedLateRejections = 0;
		}
		let result: RunResult;
		try {
			const runtime = this.#ensureRuntime(snapshot);
			runtime.setCwd(snapshot.cwd);
			runtime.syncPreludes(snapshot.preludes ?? []);
			const value = await runtime.run(code, filename, hooks, {
				runId,
				cwd: snapshot.cwd,
				localRoots: snapshot.localRoots ?? {},
			});
			runtime.echo(value, hooks);
			result = { type: "result", runId, ok: true };
		} catch (error) {
			result = { type: "result", runId, ok: false, error: evalErrorPayload(error) };
		}
		try {
			await Bun.sleep(0);
			result = foldFloatingRejections(active, result, hooks);
		} finally {
			this.#runs.delete(runId);
			this.#rememberCellFile(filename);
			this.#transport.send(result);
		}
	}

	#rememberCellFile(filename: string): void {
		this.#recentCellFiles.delete(filename);
		this.#recentCellFiles.add(filename);
		if (this.#recentCellFiles.size > RECENT_CELL_FILES_MAX) {
			const oldest = this.#recentCellFiles.values().next().value;
			if (oldest !== undefined) this.#recentCellFiles.delete(oldest);
		}
	}

	async #callTool(active: ActiveRun, name: string, args: unknown): Promise<unknown> {
		const id = `tc-${active.runId}-${crypto.randomUUID()}`;
		const { promise, resolve, reject } = Promise.withResolvers<unknown>();
		this.#pendingTools.set(id, { resolve, reject });
		try {
			this.#transport.send({ type: "tool-call", id, runId: active.runId, name, args });
		} catch (error) {
			this.#pendingTools.delete(id);
			reject(error);
		}
		try {
			return await promise;
		} catch (error) {
			this.#rememberCellFile(active.filename);
			if (error instanceof Error) {
				let call = name;
				if (name === "__prelude__" && isRecord(args) && typeof args.name === "string") {
					call = args.name;
					if (isRecord(args.parameters) && typeof args.parameters.action === "string") {
						call += `.${args.parameters.action}`;
					}
				}
				error.stack = `${error.stack ?? error.message}\n    at ${call} (${active.filename})`;
			}
			throw error;
		}
	}

	#deliverToolReply(id: string, reply: ToolReply): void {
		const pending = this.#pendingTools.get(id);
		if (!pending) return;
		this.#pendingTools.delete(id);
		if (reply.ok) pending.resolve(reply.value);
		else pending.reject(errorFromRunPayload(reply.error));
	}

	#releaseRuntime(): void {
		for (const pending of this.#pendingTools.values()) {
			pending.reject(new ToolError("JS worker closed"));
		}
		this.#pendingTools.clear();
		this.#runs.clear();
		this.#runtime?.dispose();
		this.#runtime = null;
	}

	#close(): void {
		this.#releaseRuntime();
		this.#transport.send({ type: "closed" });
		this.#uninstallRejectionGuard();
		this.#unsubscribe();
		this.#transport.close();
	}

	dispose(): void {
		this.#releaseRuntime();
		this.#uninstallRejectionGuard();
		this.#unsubscribe();
		try {
			this.#transport.close();
		} catch {
			// Ignore
		}
	}
}
