/**
 * Standalone computer Eval prelude controller and host integration.
 * Derived from oh-my-pi (MIT License).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { DesktopCapabilities } from "../../native/index.js";
import { closeDesktopEventTaps, createDesktopSession } from "../../native/desktop.js";
import {
	type ContentBlock,
	type EvalPrelude,
	type PreludeCallInfo,
	type PreludeInvokeContext,
	type RuntimeSessionContext,
	type ToolResult,
	ToolError,
	isRecord,
	throwIfAborted,
	usesCoordinateSafeImageSizing,
} from "../contracts";
import { renderFunctionRun, renderStatusCallChain } from "../utils/run-code";
import { type ComputerCallStep, isReadOnlyComputerCall, renderComputerCall } from "./call";
import {
	activeComputerOwnerCount,
	beginComputerTurnForOwner,
	computerTurnInFlight,
	endComputerTurnForOwner,
	registerComputerController,
	releaseAllComputerSessions,
	releaseComputerSessionsForOwner,
	resumeComputerTurnForOwner,
	resumeComputerUseForOwner,
	revokeComputerControlForOwner,
} from "./owner-state";
import { computerPreludeAssets } from "./prelude-definition";
import {
	type ComputerScreenshot,
	type ComputerSessionSnapshot,
	type ComputerTakeoverMode,
	type RunErrorPayload,
	screenStateNotice,
	secureInputNotice,
} from "./protocol";
import { type ComputerController, ComputerSupervisor } from "./supervisor";

const COORDINATE_SAFE_MAX_CAPTURE_WIDTH = 1280;
const COORDINATE_SAFE_MAX_CAPTURE_HEIGHT = 896;
const DEFAULT_MAX_CAPTURE_WIDTH = 3840;
const DEFAULT_MAX_CAPTURE_HEIGHT = 2400;
const DEFAULT_COMPUTER_TIMEOUT_SECONDS = 120;
const MIN_COMPUTER_TIMEOUT_SECONDS = 1;
const MAX_COMPUTER_TIMEOUT_SECONDS = 300;
const INLINE_OUTPUT_MAX_BYTES = 64 * 1024;
const COMPUTER_RUN_SCOPE: readonly string[] = ["desktop", "wait", "assert"];

interface ComputerRunParams {
	action: "run";
	code?: string;
	fn?: string;
	args?: unknown[];
	read_only?: boolean;
	timeout?: number;
}

interface ComputerCallParams {
	action: "call";
	chain: ComputerCallStep[];
	timeout?: number;
}

type ComputerParams =
	| ComputerRunParams
	| ComputerCallParams
	| { action: "capabilities" }
	| { action: "close" };

export interface ComputerPreludeDetails
	extends Partial<Pick<DesktopCapabilities, "backend" | "capturePermission" | "inputPermission" | "axPermission">> {
	code?: string;
	readOnly?: boolean;
	screenshots: ComputerScreenshot[];
	error?: RunErrorPayload;
	value?: unknown;
}

export interface ComputerStatusReport {
	activeSessionCount: number;
	sessionId?: string;
	capabilities?: DesktopCapabilities;
	error?: string;
}

export interface ComputerPreludeController extends EvalPrelude {
	getComputerStatus(sessionId?: string): Promise<ComputerStatusReport>;
}

export type ComputerControllerFactory = (session: RuntimeSessionContext) => ComputerController;

function assertAllowedKeys(obj: Record<string, unknown>, allowed: readonly string[], label: string): void {
	for (const key of Object.keys(obj)) {
		if (!allowed.includes(key)) {
			throw new ToolError(`computer received invalid arguments: ${label} has unknown property "${key}"`);
		}
	}
}

function parseComputerParams(parameters: unknown): ComputerParams {
	if (!isRecord(parameters)) {
		throw new ToolError("computer received invalid arguments: expected an object");
	}
	const action = parameters.action;
	switch (action) {
		case "run": {
			assertAllowedKeys(parameters, ["action", "code", "fn", "args", "read_only", "timeout"], "action 'run'");
			const { code, fn, args, read_only, timeout } = parameters;
			if (code !== undefined && typeof code !== "string") {
				throw new ToolError("computer received invalid arguments: 'code' must be a string");
			}
			if (fn !== undefined && typeof fn !== "string") {
				throw new ToolError("computer received invalid arguments: 'fn' must be a string");
			}
			if (args !== undefined && !Array.isArray(args)) {
				throw new ToolError("computer received invalid arguments: 'args' must be an array");
			}
			if (read_only !== undefined && typeof read_only !== "boolean") {
				throw new ToolError("computer received invalid arguments: 'read_only' must be a boolean");
			}
			if (timeout !== undefined && (typeof timeout !== "number" || !Number.isFinite(timeout))) {
				throw new ToolError("computer received invalid arguments: 'timeout' must be a finite number");
			}
			return { action: "run", code, fn, args, read_only, timeout };
		}
		case "call": {
			assertAllowedKeys(parameters, ["action", "chain", "timeout"], "action 'call'");
			const { chain, timeout } = parameters;
			if (!Array.isArray(chain)) {
				throw new ToolError("computer received invalid arguments: 'chain' must be an array");
			}
			const parsedChain: ComputerCallStep[] = chain.map((step, index) => {
				if (!isRecord(step)) {
					throw new ToolError(`computer received invalid arguments: chain[${index}] must be an object`);
				}
				assertAllowedKeys(step, ["method", "args"], `chain[${index}]`);
				if (typeof step.method !== "string") {
					throw new ToolError(`computer received invalid arguments: chain[${index}].method must be a string`);
				}
				if (!Array.isArray(step.args)) {
					throw new ToolError(`computer received invalid arguments: chain[${index}].args must be an array`);
				}
				return { method: step.method, args: step.args };
			});
			if (timeout !== undefined && (typeof timeout !== "number" || !Number.isFinite(timeout))) {
				throw new ToolError("computer received invalid arguments: 'timeout' must be a finite number");
			}
			return { action: "call", chain: parsedChain, timeout };
		}
		case "capabilities":
			assertAllowedKeys(parameters, ["action"], "action 'capabilities'");
			return { action: "capabilities" };
		case "close":
			assertAllowedKeys(parameters, ["action"], "action 'close'");
			return { action: "close" };
		default:
			throw new ToolError(
				`computer received invalid arguments: action must be 'run', 'call', 'capabilities', or 'close'`,
			);
	}
}

function positiveIntEnv(name: string, fallback: number): number {
	const raw = process.env[name];
	if (!raw) return fallback;
	const parsed = Number(raw);
	return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

function takeoverEnv(): ComputerTakeoverMode {
	const raw = process.env.OMP_COMPUTER_TAKEOVER?.trim().toLowerCase();
	if (raw === "fallback" || raw === "foreground" || raw === "always" || raw === "refuse") {
		return raw;
	}
	return "fallback";
}

function clampComputerTimeoutSeconds(requested: number | undefined): number {
	const maxConfigured = positiveIntEnv("OMP_COMPUTER_MAX_TIMEOUT", MAX_COMPUTER_TIMEOUT_SECONDS);
	const ceiling = Math.max(MIN_COMPUTER_TIMEOUT_SECONDS, Math.min(MAX_COMPUTER_TIMEOUT_SECONDS, maxConfigured));
	const base = requested !== undefined && Number.isFinite(requested) ? requested : DEFAULT_COMPUTER_TIMEOUT_SECONDS;
	return Math.max(MIN_COMPUTER_TIMEOUT_SECONDS, Math.min(ceiling, Math.round(base)));
}

function buildComputerSnapshot(session: RuntimeSessionContext, readOnly: boolean): ComputerSessionSnapshot {
	const maxWidth = positiveIntEnv("OMP_COMPUTER_MAX_WIDTH", DEFAULT_MAX_CAPTURE_WIDTH);
	const maxHeight = positiveIntEnv("OMP_COMPUTER_MAX_HEIGHT", DEFAULT_MAX_CAPTURE_HEIGHT);
	const coordinateSafe = usesCoordinateSafeImageSizing(session.modelName);
	const cap = (configured: number, safe: number) => (coordinateSafe ? Math.min(configured, safe) : configured);
	return {
		cwd: session.cwd,
		sessionId: session.sessionId,
		captureMaxWidth: cap(maxWidth, COORDINATE_SAFE_MAX_CAPTURE_WIDTH),
		captureMaxHeight: cap(maxHeight, COORDINATE_SAFE_MAX_CAPTURE_HEIGHT),
		display: process.env.OMP_COMPUTER_DISPLAY?.trim() || "active",
		readOnly,
		takeover: takeoverEnv(),
		displayTurn: computerTurnInFlight(session.sessionId),
	};
}

function resolveComputerRunCode(params: ComputerRunParams | ComputerCallParams): string {
	if (params.action === "call") return renderComputerCall(params.chain);
	const code = params.code?.trim();
	const fn = params.fn?.trim();
	if (!code === !fn) throw new ToolError("Action 'run' requires exactly one of 'code' or 'fn'.");
	return fn ? renderFunctionRun(fn, COMPUTER_RUN_SCOPE, params.args ?? []) : code!;
}

function describeComputerCall(parameters: unknown): string | undefined {
	try {
		const parsed = parseComputerParams(parameters);
		switch (parsed.action) {
			case "call":
				return `desktop.${renderStatusCallChain(parsed.chain, step =>
					step.method === "type" || step.method === "setValue" || step.method === "clipboard.write"
						? 0
						: undefined,
				)}`;
			case "run":
				return `run(${parsed.fn !== undefined ? "fn" : (parsed.code?.trim().split("\n", 1)[0] ?? "")})`;
			case "capabilities":
			case "close":
				return parsed.action;
		}
	} catch {
		return undefined;
	}
}

function stringifyReturnValue(value: unknown): string {
	if (typeof value === "string") return value;
	try {
		return JSON.stringify(value, null, 2) ?? String(value);
	} catch {
		return String(value);
	}
}

function truncateUtf8Bytes(text: string, maxBytes: number): string {
	const buf = Buffer.from(text, "utf8");
	if (buf.byteLength <= maxBytes) return text;
	let end = maxBytes;
	while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
	return buf.subarray(0, end).toString("utf8");
}

async function capInlineComputerText(session: RuntimeSessionContext, text: string): Promise<string> {
	const totalBytes = Buffer.byteLength(text, "utf8");
	if (totalBytes <= INLINE_OUTPUT_MAX_BYTES) return text;
	try {
		const artifactsDir = path.join(session.stateDir, "artifacts");
		await fs.promises.mkdir(artifactsDir, { recursive: true });
		const artifactPath = path.join(artifactsDir, `computer-${crypto.randomUUID()}.log`);
		await Bun.write(artifactPath, text);
		const notice = `\n\n[output truncated at 64 KiB (${totalBytes} bytes total); full output saved to ${artifactPath}]`;
		const budget = Math.max(0, INLINE_OUTPUT_MAX_BYTES - Buffer.byteLength(notice, "utf8"));
		return `${truncateUtf8Bytes(text, budget)}${notice}`;
	} catch {
		return truncateUtf8Bytes(text, INLINE_OUTPUT_MAX_BYTES);
	}
}

const activeControllers = new Map<string, ComputerController>();

/** Probes native desktop capabilities directly when no worker session exists, or from an active controller. */
export async function getComputerStatus(sessionId?: string): Promise<ComputerStatusReport> {
	const activeSessionCount = Math.max(activeControllers.size, activeComputerOwnerCount());
	const controller = sessionId
		? activeControllers.get(sessionId)
		: activeControllers.values().next().value;
	if (controller) {
		try {
			const capabilities = await controller.capabilities({
				cwd: process.cwd(),
				sessionId: sessionId ?? "status",
				captureMaxWidth: COORDINATE_SAFE_MAX_CAPTURE_WIDTH,
				captureMaxHeight: COORDINATE_SAFE_MAX_CAPTURE_HEIGHT,
				display: process.env.OMP_COMPUTER_DISPLAY?.trim() || "active",
				readOnly: true,
				takeover: takeoverEnv(),
			});
			return { activeSessionCount, ...(sessionId ? { sessionId } : {}), capabilities };
		} catch (error) {
			return {
				activeSessionCount,
				...(sessionId ? { sessionId } : {}),
				error: error instanceof Error ? error.message : String(error),
			};
		}
	}
	try {
		const session = createDesktopSession({ display: process.env.OMP_COMPUTER_DISPLAY?.trim() || "active" });
		try {
			const capabilities = session.capabilities;
			return { activeSessionCount, ...(sessionId ? { sessionId } : {}), capabilities };
		} finally {
			session.retire();
			await session.close();
		}
	} catch (error) {
		return {
			activeSessionCount,
			...(sessionId ? { sessionId } : {}),
			error: error instanceof Error ? error.message : String(error),
		};
	}
}

/** Creates the standalone `computer` EvalPrelude controller. */
export function createComputerPrelude(
	createController: ComputerControllerFactory = () => new ComputerSupervisor(),
): ComputerPreludeController {
	const controllers = new Map<string, { controller: ComputerController; unregister: () => void }>();

	function getOrCreateController(session: RuntimeSessionContext): ComputerController {
		const existing = controllers.get(session.sessionId);
		if (existing) return existing.controller;
		const controller = createController(session);
		const unregister = registerComputerController(session.sessionId, controller);
		controllers.set(session.sessionId, { controller, unregister });
		activeControllers.set(session.sessionId, controller);
		return controller;
	}

	async function dropController(sessionId: string): Promise<void> {
		const entry = controllers.get(sessionId);
		if (!entry) return;
		controllers.delete(sessionId);
		activeControllers.delete(sessionId);
		entry.unregister();
		await releaseComputerSessionsForOwner(sessionId);
		await entry.controller.close();
	}

	async function invokeComputer(
		session: RuntimeSessionContext,
		controller: ComputerController,
		params: ComputerParams,
		context: PreludeInvokeContext,
	): Promise<ToolResult> {
		throwIfAborted(context.signal);

		switch (params.action) {
			case "capabilities": {
				const capabilities = await controller.capabilities(buildComputerSnapshot(session, true), context.signal);
				throwIfAborted(context.signal);
				return {
					content: [
						{
							type: "text",
							text: capabilities ? stringifyReturnValue(capabilities) : "Computer capabilities unavailable",
						},
					],
					details: capabilities,
				};
			}
			case "close": {
				await controller.reset();
				throwIfAborted(context.signal);
				return { content: [{ type: "text", text: "Closed computer session" }] };
			}
			case "run":
			case "call": {
				const code = resolveComputerRunCode(params);
				const readOnly =
					params.action === "call" ? isReadOnlyComputerCall(params.chain) : (params.read_only ?? false);
				const timeoutSeconds = clampComputerTimeoutSeconds(params.timeout);
				const snapshot = buildComputerSnapshot(session, readOnly);
				const run = await controller.run(
					code,
					timeoutSeconds * 1000,
					snapshot,
					context.signal,
					session.confirmControl,
				);
				throwIfAborted(context.signal);

				const details: ComputerPreludeDetails = {
					code,
					readOnly: snapshot.readOnly,
					screenshots: run.screenshots,
					error: run.error,
				};
				if (run.returnValue !== undefined) details.value = run.returnValue;
				const capabilities = run.capabilities;
				if (capabilities) {
					details.backend = capabilities.backend;
					details.capturePermission = capabilities.capturePermission;
					details.inputPermission = capabilities.inputPermission;
					details.axPermission = capabilities.axPermission;
				}

				const text = run.displays
					.filter((content): content is { type: "text"; text: string } => content.type === "text")
					.map(content => content.text)
					.join("\n");
				const cappedText = await capInlineComputerText(session, text);
				const content: ContentBlock[] = [];
				for (const notice of [screenStateNotice(capabilities), secureInputNotice(capabilities), cappedText]) {
					if (notice) content.push({ type: "text", text: notice });
				}
				for (const image of run.displays) {
					if (image.type === "image") content.push({ ...image, detail: "original" });
				}
				if (run.error) content.push({ type: "text", text: `${run.error.name}: ${run.error.message}` });
				return { content, details, ...(run.error ? { isError: true } : {}) };
			}
		}
	}

	return {
		name: "computer",
		exports: ["computer"],
		javascript: computerPreludeAssets.javascript,
		python: computerPreludeAssets.python,
		describeCall(parameters: unknown): PreludeCallInfo {
			const call = describeComputerCall(parameters) ?? "computer()";
			if (isRecord(parameters) && (parameters.action === "run" || parameters.action === "call")) {
				const timeoutSeconds = clampComputerTimeoutSeconds(
					typeof parameters.timeout === "number" ? parameters.timeout : undefined,
				);
				return { call, budgetMs: timeoutSeconds * 1000, cleanupMs: 1_500 };
			}
			return { call, budgetMs: 15_000, cleanupMs: 1_000 };
		},
		status(parameters: unknown): string | undefined {
			return describeComputerCall(parameters);
		},
		async invoke(parameters: unknown, context: PreludeInvokeContext): Promise<ToolResult> {
			const parsed = parseComputerParams(parameters);
			const controller = getOrCreateController(context.session);
			return await invokeComputer(context.session, controller, parsed, context);
		},
		onTurnStart(sessionId: string, options?: { acknowledgeEscape?: boolean; beginTurn?: boolean }): void {
			if (options?.acknowledgeEscape !== false) {
				resumeComputerUseForOwner(sessionId);
			}
			if (options?.beginTurn !== false) {
				beginComputerTurnForOwner(sessionId);
			}
		},
		async onTurnEnd(sessionId: string): Promise<void> {
			await revokeComputerControlForOwner(sessionId);
			endComputerTurnForOwner(sessionId);
		},
		async disposeSession(sessionId: string): Promise<void> {
			await dropController(sessionId);
		},
		async disposeAll(): Promise<void> {
			const entries = Array.from(controllers.entries());
			controllers.clear();
			for (const [sessionId, entry] of entries) {
				activeControllers.delete(sessionId);
				entry.unregister();
			}
			await releaseAllComputerSessions();
			await Promise.allSettled(entries.map(([, entry]) => entry.controller.close()));
			try {
				closeDesktopEventTaps();
			} catch {
				// Best-effort tap cleanup.
			}
		},
		getComputerStatus,
	};
}

export { isReadOnlyComputerCall, renderComputerCall, type ComputerCallStep } from "./call";
export {
	activeComputerOwnerCount,
	beginComputerTurnForOwner,
	computerTurnInFlight,
	endComputerTurnForOwner,
	registerComputerController,
	releaseAllComputerSessions,
	releaseComputerSessionsForOwner,
	resumeComputerTurnForOwner,
	resumeComputerUseForOwner,
	revokeComputerControlForOwner,
} from "./owner-state";
export { ComputerSupervisor, smokeTestComputerWorker, spawnComputerWorker, type ComputerController } from "./supervisor";
export { ComputerWorkerCore, type NativeDesktopSession, type NativeDesktopSessionFactory } from "./worker";
export type {
	ComputerRunOk,
	ComputerRunResult,
	ComputerScreenshot,
	ComputerSessionSnapshot,
	ComputerTakeoverMode,
	ControlVerdict,
} from "./protocol";
