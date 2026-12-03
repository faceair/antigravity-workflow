import type { MessagePort } from "node:worker_threads";
import { ToolAbortError, ToolError } from "../../contracts";
import type { EvalDisplayOutput } from "../types";

export interface EvalPreludeSource {
	name: string;
	exports: string[];
	source: string;
}

export interface SessionSnapshot {
	cwd: string;
	sessionId: string;
	localRoots?: Record<string, string>;
	preludes?: EvalPreludeSource[];
	packageRoot?: string;
}

export interface RunErrorPayload {
	name?: string;
	message: string;
	stack?: string;
	isAbort?: boolean;
	isToolError?: boolean;
}

export function evalErrorPayload(error: unknown): RunErrorPayload {
	if (!(error instanceof Error)) {
		return { message: String(error) };
	}
	return {
		name: error.name,
		message: error.message,
		stack: error.stack,
		isAbort: error instanceof ToolAbortError || error.name === "AbortError",
		isToolError: error instanceof ToolError,
	};
}

export type ToolReply = { ok: true; value: unknown } | { ok: false; error: RunErrorPayload };

export function errorFromRunPayload(payload: RunErrorPayload): Error {
	if (payload.isAbort) {
		const err = new ToolAbortError(payload.message || "Operation aborted");
		if (payload.stack) err.stack = payload.stack;
		return err;
	}
	const ctor = payload.isToolError ? ToolError : Error;
	const error = new ctor(payload.message);
	if (payload.name) error.name = payload.name;
	if (payload.stack) error.stack = payload.stack;
	return error;
}

export type WorkerInbound =
	| { type: "init"; snapshot: SessionSnapshot }
	| {
			type: "run";
			runId: string;
			code: string;
			filename: string;
			snapshot: SessionSnapshot;
	  }
	| { type: "tool-reply"; id: string; reply: ToolReply }
	| { type: "close" };

export type WorkerOutbound =
	| { type: "ready" }
	| { type: "init-failed"; error: RunErrorPayload }
	| { type: "text"; runId: string; chunk: string }
	| { type: "display"; runId: string; output: EvalDisplayOutput }
	| { type: "tool-call"; id: string; runId: string; name: string; args: unknown }
	| { type: "result"; runId: string; ok: true; value?: unknown }
	| { type: "result"; runId: string; ok: false; error: RunErrorPayload }
	| { type: "log"; level: "debug" | "warn" | "error"; msg: string; meta?: Record<string, unknown> }
	| { type: "closed" };

export interface WorkerOutboxMessage {
	type: "outbox";
	port: MessagePort;
}

export interface Transport {
	send(msg: WorkerOutbound): void;
	onMessage(handler: (msg: WorkerInbound) => void): () => void;
	close(): void;
}
