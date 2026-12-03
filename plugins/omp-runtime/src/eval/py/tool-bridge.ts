import type { EvalPrelude, RuntimeSessionContext } from "../../contracts";
import { invokePreludeBridge } from "../preludes";
import type { EvalStatusEvent } from "../types";

export interface PyToolBridgeEntry {
	session: RuntimeSessionContext;
	preludes: ReadonlyMap<string, EvalPrelude>;
	signal?: AbortSignal;
	cellTimeoutMs?: number;
	shieldedSignal?: AbortSignal;
	emitStatus?: (event: EvalStatusEvent) => void;
	onText?: (chunk: string) => void;
	abortRequested?: () => boolean;
}

export interface PyToolBridgeInfo {
	url: string;
	token: string;
}

interface BridgeServer {
	info: PyToolBridgeInfo;
	stop: () => Promise<void>;
}

const registrations = new Map<string, PyToolBridgeEntry>();
let serverPromise: Promise<BridgeServer> | null = null;

async function callPreludePromptOnAbort(name: string, args: unknown, entry: PyToolBridgeEntry): Promise<unknown> {
	if (entry.abortRequested?.()) {
		throw new Error(`bridge call ${JSON.stringify(name)} aborted: eval cell was interrupted`);
	}
	if (name !== "__prelude__") {
		throw new Error(`Unsupported Python bridge call: ${name}`);
	}

	const call = invokePreludeBridge(args, {
		preludes: entry.preludes,
		session: entry.session,
		signal: entry.signal,
		cellTimeoutMs: entry.cellTimeoutMs,
		emitStatus: entry.emitStatus,
		onText: entry.onText,
	});

	const signal = entry.shieldedSignal ?? entry.signal;
	if (!signal) return await call;
	if (signal.aborted) {
		void call.catch(() => {});
		throw new Error(`bridge call ${JSON.stringify(name)} aborted: eval cell was interrupted`);
	}
	const { promise: aborted, reject } = Promise.withResolvers<never>();
	const onAbort = () => reject(new Error(`bridge call ${JSON.stringify(name)} aborted: eval cell was interrupted`));
	signal.addEventListener("abort", onAbort, { once: true });
	try {
		return await Promise.race([call, aborted]);
	} finally {
		signal.removeEventListener("abort", onAbort);
		void call.catch(() => {});
	}
}

async function startServer(): Promise<BridgeServer> {
	const token = crypto.randomUUID();
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		idleTimeout: 0,
		async fetch(req, server) {
			const url = new URL(req.url);
			if (req.method !== "POST" || url.pathname !== "/v1/tool") {
				return new Response("Not Found", { status: 404 });
			}
			if (req.headers.get("authorization") !== `Bearer ${token}`) {
				return new Response("Forbidden", { status: 403 });
			}
			server.timeout(req, 0);

			let body: { session?: unknown; run?: unknown; name?: unknown; args?: unknown };
			try {
				body = (await req.json()) as {
					session?: unknown;
					run?: unknown;
					name?: unknown;
					args?: unknown;
				};
			} catch {
				return Response.json({ ok: false, error: "Invalid JSON body" }, { status: 400 });
			}

			const sessionId = typeof body.session === "string" ? body.session : "";
			const runId = typeof body.run === "string" ? body.run : "";
			const name = typeof body.name === "string" ? body.name : "";
			if (!sessionId || !runId || !name) {
				return Response.json({ ok: false, error: "Missing session/run/name" }, { status: 400 });
			}
			const registrationKey = bridgeRegistrationKey(sessionId, runId);
			const entry = registrations.get(registrationKey) ?? registrations.get(sessionId);
			if (!entry) {
				return Response.json(
					{ ok: false, error: `No active Python tool bridge session: ${registrationKey}` },
					{ status: 200 },
				);
			}

			try {
				const value = await callPreludePromptOnAbort(name, body.args, entry);
				return Response.json({ ok: true, value });
			} catch (err) {
				return Response.json({
					ok: false,
					error: err instanceof Error ? err.message : String(err),
				});
			}
		},
		error() {
			return new Response(null, { status: 500 });
		},
	});

	const info: PyToolBridgeInfo = {
		url: `http://${server.hostname}:${server.port}`,
		token,
	};
	let stopPromise: Promise<void> | null = null;
	return {
		info,
		stop: () => {
			stopPromise ??= Promise.try(() => server.stop(true)).catch(() => undefined);
			return stopPromise;
		},
	};
}

export async function ensurePyToolBridge(): Promise<PyToolBridgeInfo> {
	if (!serverPromise) {
		serverPromise = startServer();
	}
	try {
		const server = await serverPromise;
		return server.info;
	} catch (err) {
		serverPromise = null;
		throw err;
	}
}

function bridgeRegistrationKey(sessionId: string, runId: string): string {
	return `${sessionId}:${runId}`;
}

export function registerPyToolBridge(sessionId: string, runId: string, entry: PyToolBridgeEntry): () => void {
	const key = bridgeRegistrationKey(sessionId, runId);
	registrations.set(key, entry);
	return () => {
		if (registrations.get(key) === entry) {
			registrations.delete(key);
		}
	};
}

export async function disposePyToolBridge(): Promise<void> {
	registrations.clear();
	const pending = serverPromise;
	serverPromise = null;
	if (!pending) return;
	try {
		const server = await pending;
		await server.stop();
	} catch {
		// Ignore
	}
}
