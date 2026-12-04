import { MessageChannel, type MessagePort, receiveMessageOnPort } from "node:worker_threads";
import {
	type EvalPrelude,
	type RuntimeSessionContext,
	ToolAbortError,
	ToolError,
	isRecord,
} from "../../contracts";
import { EVAL_TIMEOUT_PAUSE_OP, EVAL_TIMEOUT_RESUME_OP } from "../bridge-timeout";
import { describePreludeCall, invokePreludeBridge } from "../preludes";
import type { EvalDisplayOutput, EvalStatusEvent } from "../types";
import {
	type EvalPreludeSource,
	type RunErrorPayload,
	type SessionSnapshot,
	type WorkerInbound,
	type WorkerOutbound,
	type WorkerOutboxMessage,
	errorFromRunPayload,
	evalErrorPayload,
} from "./worker-protocol";

export interface VmRunState {
	signal?: AbortSignal;
	onText?: (chunk: string) => void;
	onDisplay?: (output: EvalDisplayOutput) => void;
}

export interface JsEvalWorkerHandle {
	send(msg: WorkerInbound): void;
	onMessage(handler: (msg: WorkerOutbound) => void): () => void;
	onError(handler: (error: Error) => void): () => void;
	close(): Promise<boolean>;
	terminate(): Promise<void>;
}

export class JsRunStoppedError extends Error {
	constructor(
		reason: Error,
		readonly workerKilled: boolean,
		readonly during: string | undefined,
	) {
		super(reason.message, { cause: reason });
		this.name = reason.name;
	}
}

interface BridgeCall {
	controller: AbortController;
	name: string;
	args: unknown;
}

interface PendingRun {
	runId: string;
	runState: VmRunState;
	session: RuntimeSessionContext;
	preludes: ReadonlyMap<string, EvalPrelude>;
	cellTimeoutMs?: number;
	resolve(): void;
	reject(error: Error): void;
	toolCalls: Map<string, BridgeCall>;
	deferDepth: number;
	deferDrained?: PromiseWithResolvers<void>;
	aborted: boolean;
	unwound?: PromiseWithResolvers<void>;
	heldResult?: Extract<WorkerOutbound, { type: "result" }>;
	settled: boolean;
}

interface JsSession {
	sessionId: string;
	cwd: string;
	packageRoot?: string;
	worker: JsEvalWorkerHandle;
	state: "alive" | "dead";
	pending: Map<string, PendingRun>;
	cleanupListeners?: () => void;
}

const sessions = new Map<string, JsSession>();
const startingSessions = new Map<string, Promise<JsSession>>();
const resettingSessions = new Map<string, Promise<void>>();
const lostSessions = new Set<string>();

const WORKER_INIT_TIMEOUT_MS = 15_000;
const WORKER_CLOSE_TIMEOUT_MS = 1_000;
const RUN_UNWIND_GRACE_MS = 1_000;
const SOURCE_WORKER_ENTRY = new URL("./worker-entry.ts", import.meta.url);

export function hasLiveVmContext(sessionId: string): boolean {
	return sessions.get(sessionId)?.state === "alive";
}

export async function resetVmContext(sessionId: string): Promise<void> {
	lostSessions.delete(sessionId);
	const session = sessions.get(sessionId) ?? (await startingSessions.get(sessionId)?.catch(() => undefined));
	if (!session) return;
	sessions.delete(sessionId);
	await killSession(session, new ToolError("JS context reset"), { force: false });
}

export async function disposeAllVmContexts(): Promise<void> {
	const pending = [...startingSessions.values()];
	startingSessions.clear();
	const started = await Promise.allSettled(pending);
	const all = Array.from(sessions.values());
	for (const result of started) {
		if (result.status === "fulfilled" && !all.includes(result.value)) {
			all.push(result.value);
		}
	}
	sessions.clear();
	lostSessions.clear();
	await Promise.all(all.map(session => killSession(session, new ToolError("JS context disposed"), { force: false })));
}

export async function executeInVmContext(options: {
	session: RuntimeSessionContext;
	preludes: ReadonlyMap<string, EvalPrelude>;
	localRoots?: Record<string, string>;
	packageRoot?: string;
	reset?: boolean;
	code: string;
	filename: string;
	timeoutMs?: number;
	runState: VmRunState;
}): Promise<void> {
	const sessionId = options.session.sessionId;
	if (options.reset) {
		const inFlight = resettingSessions.get(sessionId);
		if (inFlight) {
			await inFlight.catch(() => undefined);
		} else {
			const resetPromise = resetVmContext(sessionId).finally(() => {
				if (resettingSessions.get(sessionId) === resetPromise) resettingSessions.delete(sessionId);
			});
			resettingSessions.set(sessionId, resetPromise);
			await resetPromise;
		}
	} else {
		const inFlight = resettingSessions.get(sessionId);
		if (inFlight) await inFlight.catch(() => undefined);
	}

	const session = await acquireSession(
		sessionId,
		{
			cwd: options.session.cwd,
			sessionId,
			localRoots: options.localRoots,
			packageRoot: options.packageRoot,
		},
		options.timeoutMs,
	);
	if (!options.reset && lostSessions.delete(sessionId)) {
		options.runState.onText?.("[JS worker restarted; earlier state gone]\n");
	}
	await runOnce(session, options);
}

function javascriptPreludeSources(preludes: ReadonlyMap<string, EvalPrelude>): EvalPreludeSource[] {
	const out: EvalPreludeSource[] = [];
	for (const prelude of preludes.values()) {
		if (prelude.javascript.trim().length === 0) continue;
		out.push({
			name: prelude.name,
			exports: [...prelude.exports],
			source: prelude.javascript,
		});
	}
	return out;
}

async function runOnce(
	session: JsSession,
	options: {
		session: RuntimeSessionContext;
		preludes: ReadonlyMap<string, EvalPrelude>;
		localRoots?: Record<string, string>;
		packageRoot?: string;
		code: string;
		filename: string;
		timeoutMs?: number;
		runState: VmRunState;
	},
): Promise<void> {
	const runId = `r-${crypto.randomUUID()}`;
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	const pending: PendingRun = {
		runId,
		runState: options.runState,
		session: options.session,
		preludes: options.preludes,
		cellTimeoutMs: options.timeoutMs ?? 0,
		resolve,
		reject,
		toolCalls: new Map(),
		deferDepth: 0,
		aborted: false,
		settled: false,
	};
	session.pending.set(runId, pending);

	const onAbort = (): void => {
		const reason = options.runState.signal?.reason;
		const abortError = abortReasonError(reason, "Execution aborted");
		const during = describeRunningCalls(pending);
		const awaitingHost = pending.toolCalls.size > 0 || pending.heldResult !== undefined;
		pending.aborted = true;
		pending.unwound = Promise.withResolvers<void>();
		if (pending.heldResult) pending.unwound.resolve();
		for (const call of pending.toolCalls.values()) call.controller.abort(abortError);

		const drained = pending.deferDepth > 0 ? pending.deferDrained?.promise : undefined;
		const stop = { error: abortError, during, awaitingHost };
		if (drained) {
			void drained.then(() => stopAbortedRun(session, pending, stop));
			return;
		}
		void stopAbortedRun(session, pending, stop);
	};

	if (options.runState.signal?.aborted) {
		queueMicrotask(onAbort);
	} else {
		options.runState.signal?.addEventListener("abort", onAbort, { once: true });
	}

	try {
		if (options.packageRoot !== undefined) session.packageRoot = options.packageRoot;
		const snapshot: SessionSnapshot = {
			cwd: options.session.cwd,
			sessionId: options.session.sessionId,
			localRoots: options.localRoots,
			preludes: javascriptPreludeSources(options.preludes),
			packageRoot: session.packageRoot,
		};
		session.worker.send({
			type: "run",
			runId,
			code: options.code,
			filename: options.filename,
			snapshot,
		});
		await promise;
	} finally {
		options.runState.signal?.removeEventListener("abort", onAbort);
		session.pending.delete(runId);
	}
}

async function acquireSession(
	sessionId: string,
	snapshot: SessionSnapshot,
	timeoutMs?: number,
): Promise<JsSession> {
	const existing = sessions.get(sessionId);
	if (existing && existing.state === "alive") {
		existing.cwd = snapshot.cwd;
		existing.packageRoot = snapshot.packageRoot;
		return existing;
	}
	const starting = startingSessions.get(sessionId);
	if (starting) {
		return await starting;
	}

	let startup!: Promise<JsSession>;
	startup = (async (): Promise<JsSession> => {
		const worker = spawnBunWorker();
		const session: JsSession = {
			sessionId,
			cwd: snapshot.cwd,
			packageRoot: snapshot.packageRoot,
			worker,
			state: "alive",
			pending: new Map(),
		};
		const readyTimeoutMs = Math.max(WORKER_INIT_TIMEOUT_MS, timeoutMs ?? 0);
		try {
			await initWorker(session, snapshot, readyTimeoutMs);
		} catch (error) {
			await worker.terminate().catch(() => undefined);
			throw new Error(
				`Failed to initialize isolated JS eval worker: ${error instanceof Error ? error.message : String(error)}`,
				{ cause: error },
			);
		}
		if (startingSessions.get(sessionId) === startup) {
			sessions.set(sessionId, session);
		} else {
			session.cleanupListeners?.();
			await worker.terminate().catch(() => undefined);
			throw new Error("JS session disposed during startup");
		}
		return session;
	})();
	startingSessions.set(sessionId, startup);
	try {
		return await startup;
	} finally {
		if (startingSessions.get(sessionId) === startup) startingSessions.delete(sessionId);
	}
}

async function initWorker(session: JsSession, snapshot: SessionSnapshot, timeoutMs: number): Promise<void> {
	const worker = session.worker;
	const { promise: readyPromise, resolve: resolveReady, reject: rejectReady } = Promise.withResolvers<void>();
	let resolved = false;
	const unsubscribeMessage = worker.onMessage(msg => {
		if (!resolved && msg.type === "ready") {
			resolved = true;
			resolveReady();
			return;
		}
		if (!resolved && msg.type === "init-failed") {
			resolved = true;
			rejectReady(errorFromPayload(msg.error));
			return;
		}
		handleSessionMessage(session, msg);
	});
	const unsubscribeError = worker.onError(error => {
		if (!resolved) {
			resolved = true;
			rejectReady(error);
			return;
		}
		const during = [...session.pending.values()].map(describeRunningCalls).find(calls => calls !== undefined);
		const crashed = new ToolError(
			`JS worker crashed${during ? ` while ${during} ran` : ""}: ${error.message}; earlier state gone`,
			{ cause: error },
		);
		void killSessionFor(session, crashed, { force: true });
	});
	session.cleanupListeners = () => {
		unsubscribeMessage();
		unsubscribeError();
	};
	try {
		worker.send({ type: "init", snapshot });
		await raceWithTimeout(readyPromise, timeoutMs, "Timed out initializing JS eval worker");
	} catch (error) {
		session.cleanupListeners();
		session.cleanupListeners = undefined;
		throw error;
	}
}

function handleSessionMessage(session: JsSession, msg: WorkerOutbound): void {
	switch (msg.type) {
		case "text": {
			const pending = session.pending.get(msg.runId);
			pending?.runState.onText?.(msg.chunk);
			return;
		}
		case "display": {
			const pending = session.pending.get(msg.runId);
			pending?.runState.onDisplay?.(msg.output);
			return;
		}
		case "tool-call":
			void handleToolCall(session, msg);
			return;
		case "result":
			settlePending(session, msg);
			return;
		case "log":
		case "ready":
		case "init-failed":
		case "closed":
			return;
	}
}

function trackDeferPhase(pending: PendingRun, event: EvalStatusEvent): void {
	if (event.deferExternalAbort !== true) return;
	if (event.op === EVAL_TIMEOUT_PAUSE_OP) {
		pending.deferDepth++;
		pending.deferDrained ??= Promise.withResolvers<void>();
		return;
	}
	if (event.op !== EVAL_TIMEOUT_RESUME_OP || pending.deferDepth === 0) return;
	pending.deferDepth--;
	if (pending.deferDepth > 0) return;
	pending.deferDrained?.resolve();
	pending.deferDrained = undefined;
}

async function handleToolCall(session: JsSession, msg: Extract<WorkerOutbound, { type: "tool-call" }>): Promise<void> {
	const pending = session.pending.get(msg.runId);
	if (!pending || session.state === "dead") {
		safeSend(session, {
			type: "tool-reply",
			id: msg.id,
			reply: { ok: false, error: { message: "Run no longer active" } },
		});
		return;
	}
	if (pending.aborted) {
		safeSend(session, {
			type: "tool-reply",
			id: msg.id,
			reply: { ok: false, error: { message: "Run was interrupted" } },
		});
		return;
	}
	if (msg.name !== "__prelude__") {
		safeSend(session, {
			type: "tool-reply",
			id: msg.id,
			reply: { ok: false, error: { message: `Unsupported bridge call: ${msg.name}` } },
		});
		return;
	}

	const ctrl = new AbortController();
	pending.toolCalls.set(msg.id, { controller: ctrl, name: msg.name, args: msg.args });
	try {
		const value = await invokePreludeBridge(msg.args, {
			preludes: pending.preludes,
			session: pending.session,
			signal: ctrl.signal,
			cellTimeoutMs: pending.cellTimeoutMs,
			onText: pending.runState.onText,
			emitStatus: event => {
				trackDeferPhase(pending, event);
				pending.runState.onDisplay?.({ type: "status", event });
			},
		});
		safeSend(session, { type: "tool-reply", id: msg.id, reply: { ok: true, value } });
	} catch (error) {
		safeSend(session, { type: "tool-reply", id: msg.id, reply: { ok: false, error: evalErrorPayload(error) } });
	} finally {
		pending.toolCalls.delete(msg.id);
		const held = pending.heldResult;
		if (held && !pending.settled && !pending.aborted && pending.toolCalls.size === 0) {
			finishPending(pending, held);
		}
	}
}

function finishPending(pending: PendingRun, msg: Extract<WorkerOutbound, { type: "result" }>): void {
	pending.settled = true;
	pending.heldResult = undefined;
	if (msg.ok) {
		pending.resolve();
		return;
	}
	pending.reject(errorFromPayload(msg.error));
}

function settlePending(session: JsSession, msg: Extract<WorkerOutbound, { type: "result" }>): void {
	const pending = session.pending.get(msg.runId);
	if (!pending || pending.settled) return;
	if (pending.aborted) {
		pending.unwound?.resolve();
		return;
	}
	if (pending.toolCalls.size > 0) {
		pending.heldResult = msg;
		return;
	}
	finishPending(pending, msg);
}

function describeRunningCalls(pending: PendingRun): string | undefined {
	const calls = [...pending.toolCalls.values()];
	const first = calls[0];
	if (!first) return undefined;
	let call = first.name;
	if (first.name === "__prelude__" && isRecord(first.args) && typeof first.args.name === "string") {
		call = describePreludeCall(pending.preludes, first.args.name, first.args.parameters, pending.cellTimeoutMs).call;
	}
	return calls.length > 1 ? `${call} and ${calls.length - 1} other call${calls.length > 2 ? "s" : ""}` : call;
}

async function stopAbortedRun(
	session: JsSession,
	pending: PendingRun,
	stop: { error: Error; during: string | undefined; awaitingHost: boolean },
): Promise<void> {
	if (pending.settled || session.state === "dead") return;
	const { error, during } = stop;
	const unwound = pending.unwound?.promise;
	for (const id of pending.toolCalls.keys()) {
		safeSend(session, { type: "tool-reply", id, reply: { ok: false, error: evalErrorPayload(error) } });
	}
	if (stop.awaitingHost && unwound) {
		const grace = Promise.withResolvers<boolean>();
		const timer = setTimeout(() => grace.resolve(false), RUN_UNWIND_GRACE_MS);
		const settled = await Promise.race([unwound.then(() => true), grace.promise]);
		clearTimeout(timer);
		if (pending.settled) return;
		if (settled) {
			pending.settled = true;
			pending.reject(new JsRunStoppedError(error, false, during));
			return;
		}
	}
	await killSessionFor(session, new JsRunStoppedError(error, true, during), { force: true });
}

async function killSessionFor(session: JsSession, error: Error, options: { force: boolean }): Promise<void> {
	if (sessions.get(session.sessionId) === session) {
		sessions.delete(session.sessionId);
		lostSessions.add(session.sessionId);
	}
	await killSession(session, error, options);
}

async function killSession(session: JsSession, error: Error, options: { force: boolean }): Promise<void> {
	if (session.state === "dead") return;
	session.state = "dead";
	for (const pending of session.pending.values()) pending.aborted = true;
	for (const pending of session.pending.values()) {
		for (const call of pending.toolCalls.values()) call.controller.abort(error);
	}
	if (options.force || !(await session.worker.close().catch(() => false))) {
		await session.worker.terminate().catch(() => undefined);
	}
	session.cleanupListeners?.();
	session.cleanupListeners = undefined;
	for (const pending of session.pending.values()) {
		if (pending.settled) continue;
		pending.settled = true;
		pending.reject(error);
	}
	session.pending.clear();
}

function safeSend(session: JsSession, msg: WorkerInbound): void {
	if (session.state !== "alive") return;
	try {
		session.worker.send(msg);
	} catch {
		// Ignore
	}
}

function errorFromPayload(payload: RunErrorPayload): Error {
	if (payload.isAbort) {
		const err = new ToolAbortError(payload.message || "Execution aborted");
		if (payload.stack) err.stack = payload.stack;
		return err;
	}
	return errorFromRunPayload(payload);
}

function abortReasonError(reason: unknown, fallback: string): Error {
	if (reason instanceof Error) return reason;
	if (typeof reason === "string" && reason.length > 0) return new ToolAbortError(reason);
	return new ToolAbortError(fallback);
}

async function raceWithTimeout<T>(promise: Promise<T>, timeoutMs: number, reason: string): Promise<T> {
	const timeoutSignal = AbortSignal.timeout(timeoutMs);
	const { promise: timeoutPromise, reject } = Promise.withResolvers<never>();
	const onAbort = (): void => reject(new ToolError(reason));
	timeoutSignal.addEventListener("abort", onAbort, { once: true });
	try {
		return await Promise.race([promise, timeoutPromise]);
	} finally {
		timeoutSignal.removeEventListener("abort", onAbort);
	}
}

function spawnBunWorker(): JsEvalWorkerHandle {
	const worker = new Worker(SOURCE_WORKER_ENTRY.href, { type: "module" });
	const channel = new MessageChannel();
	const outbox: WorkerOutboxMessage = { type: "outbox", port: channel.port2 };
	worker.postMessage(outbox, [channel.port2]);
	return wrapBunWorker(worker, channel.port1);
}

function wrapBunWorker(worker: Worker, outbox: MessagePort): JsEvalWorkerHandle {
	const handlers = new Set<(msg: WorkerOutbound) => void>();
	const deliver = (data: unknown): void => {
		for (const handler of handlers) handler(data as WorkerOutbound);
	};
	outbox.on("message", deliver);
	outbox.unref();
	let outboxOpen = true;
	return {
		send(msg) {
			worker.postMessage(msg);
		},
		onMessage(handler) {
			handlers.add(handler);
			return () => handlers.delete(handler);
		},
		onError(handler) {
			const onError = (event: ErrorEvent) => {
				handler(errorFromWorkerEvent(event));
			};
			const onMessageError = (event: MessageEvent) => {
				handler(new ToolError(`JS eval worker message error: ${String(event.data)}`));
			};
			const onClose = () => {
				handler(new Error("JS eval worker exited"));
			};
			worker.addEventListener("error", onError);
			worker.addEventListener("messageerror", onMessageError);
			worker.addEventListener("close", onClose);
			return () => {
				worker.removeEventListener("error", onError);
				worker.removeEventListener("messageerror", onMessageError);
				worker.removeEventListener("close", onClose);
			};
		},
		async close() {
			const { promise: closed, resolve } = Promise.withResolvers<boolean>();
			let settled = false;
			let sawClosedAck = false;
			let sawWorkerExit = false;
			let unsubscribe = (): void => {};
			const finish = (value: boolean): void => {
				if (settled) return;
				settled = true;
				clearTimeout(timeout);
				unsubscribe();
				worker.removeEventListener("close", onClose);
				resolve(value);
			};
			const finishIfClosed = (): void => {
				if (sawClosedAck && sawWorkerExit) finish(true);
			};
			const onClose = (): void => {
				sawWorkerExit = true;
				finishIfClosed();
			};
			unsubscribe = this.onMessage(msg => {
				if (msg.type !== "closed") return;
				sawClosedAck = true;
				finishIfClosed();
			});
			worker.addEventListener("close", onClose);
			const timeout = setTimeout(() => finish(false), WORKER_CLOSE_TIMEOUT_MS);
			timeout.unref?.();
			worker.postMessage({ type: "close" } satisfies WorkerInbound);
			return await closed;
		},
		async terminate() {
			worker.terminate();
			if (!outboxOpen) return;
			outboxOpen = false;
			for (let received = receiveMessageOnPort(outbox); received; received = receiveMessageOnPort(outbox)) {
				deliver(received.message);
			}
			outbox.close();
		},
	};
}

function errorFromWorkerEvent(event: ErrorEvent): Error {
	if (event.error instanceof Error) return event.error;
	if (event.message) return new Error(event.message);
	return new Error("Unknown JS eval worker error");
}
