/**
 * Session router managing per-conversation eval kernels, browser relay tabs,
 * and computer desktop controllers without shared cross-session mutable files.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createBrowserPrelude, type BrowserPreludeController } from "./browser";
import { createComputerPrelude, type ComputerPreludeController } from "./computer";
import { isRecord, type RuntimeSessionContext, type ToolResult } from "./contracts";
import { EvalService, type EvalExecuteParams } from "./eval";
import { detectUsedPreludes, formatPreludeGuides, type PreludeGuideName } from "./prelude-guides";

export interface SessionSnapshot {
	sessionId: string;
	cwd: string;
	modelName: string;
	updatedAt: number;
}

export interface RouterOptions {
	stateDir?: string;
	pluginRoot?: string;
}

function sanitizeSessionFileKey(sessionId: string): string {
	return sessionId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120) || "default";
}

function readJsonFile(filePath: string): Record<string, unknown> | undefined {
	try {
		const raw = fs.readFileSync(filePath, "utf8");
		const parsed: unknown = JSON.parse(raw);
		return isRecord(parsed) ? parsed : undefined;
	} catch {
		return undefined;
	}
}

const APPLESCRIPT_CONFIRM_DIALOG = [
	"on run argv",
	"\tset reasonText to item 1 of argv",
	"\tset giveUpSec to (item 2 of argv) as integer",
	'\tset promptText to "Allow Antigravity omp-runtime desktop control?" & return & return & "Reason: " & reasonText',
	'\tdisplay dialog promptText with title "OMP Runtime Desktop Control" buttons {"Deny", "Allow"} default button "Allow" cancel button "Deny" giving up after giveUpSec',
	"end run",
].join("\n");

export async function promptMacOsControlDialog(
	reason: string,
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<"granted" | "denied" | "no-ui" | "unanswered"> {
	if (process.env.OMP_COMPUTER_CONTROL_ALLOW === "1" || process.env.OMP_COMPUTER_CONTROL_ALLOW === "true") {
		return "granted";
	}
	if (process.env.OMP_COMPUTER_CONTROL_ALLOW === "0" || process.env.OMP_COMPUTER_CONTROL_ALLOW === "false") {
		return "denied";
	}
	if (process.env.OMP_RUNTIME_NO_DIALOG === "1" || process.platform !== "darwin") {
		return "no-ui";
	}
	if (signal?.aborted) return "denied";
	const giveUpSeconds = Math.min(60, Math.floor(timeoutMs / 1000));
	if (giveUpSeconds < 1) return "unanswered";

	const clippedReason = Array.from(reason).slice(0, 300).join("");
	const proc = Bun.spawn(["osascript", "-e", APPLESCRIPT_CONFIRM_DIALOG, "--", clippedReason, String(giveUpSeconds)], {
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});

	let cancelled = false;
	const onAbort = () => {
		cancelled = true;
		try {
			proc.kill();
		} catch {}
	};
	signal?.addEventListener("abort", onAbort, { once: true });
	try {
		const [exitCode, stdout] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
		if (cancelled) return "denied";
		if (exitCode !== 0) return "denied";
		if (stdout.includes("gave up:true")) return "unanswered";
		if (stdout.includes("button returned:Allow")) return "granted";
		return "denied";
	} finally {
		signal?.removeEventListener("abort", onAbort);
	}
}

export class RuntimeSessionRouter {
	readonly stateDir: string;
	readonly pluginRoot: string;
	readonly evalService: EvalService;
	readonly computerPrelude: ComputerPreludeController;
	readonly browserPrelude: BrowserPreludeController;
	readonly #sessions = new Map<string, SessionSnapshot>();
	readonly #activeSessionIds = new Set<string>();
	readonly #turnInFlight = new Map<string, boolean>();
	readonly #sentGuides = new Map<string, Set<PreludeGuideName>>();

	constructor(options: RouterOptions = {}) {
		this.stateDir =
			options.stateDir ??
			(process.env.OMP_RUNTIME_STATE_DIR?.trim()
				? path.resolve(process.env.OMP_RUNTIME_STATE_DIR.trim())
				: path.join(os.homedir(), ".gemini", "omp-runtime"));
		this.pluginRoot = options.pluginRoot ?? path.resolve(import.meta.dir, "..");
		fs.mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });

		this.computerPrelude = createComputerPrelude();
		this.browserPrelude = createBrowserPrelude({ stateDir: this.stateDir });
		this.evalService = new EvalService({
			preludes: [this.browserPrelude, this.computerPrelude],
		});
	}

	/**
	 * Resolve context strictly for the specified `sessionId` (defaulting to `"default"`
	 * only when un-scoped). Never reads another session's snapshot.
	 */
	resolveSessionContext(overrides?: {
		sessionId?: string;
		cwd?: string;
		modelName?: string;
	}): RuntimeSessionContext {
		const explicitId = overrides?.sessionId?.trim();
		const sessionId = explicitId || "default";

		const memSnap = this.#sessions.get(sessionId);
		const diskSnap = explicitId
			? readJsonFile(path.join(this.stateDir, "sessions", `${sanitizeSessionFileKey(sessionId)}.json`))
			: undefined;

		const pickSessionField = (field: "cwd" | "modelName"): string | undefined => {
			const memTime = memSnap?.updatedAt ?? 0;
			const diskTime = typeof diskSnap?.updatedAt === "number" ? diskSnap.updatedAt * 1000 : 0;
			const diskVal =
				typeof diskSnap?.[field] === "string" && diskSnap[field].trim() ? diskSnap[field].trim() : undefined;
			const memVal = memSnap?.[field]?.trim() ? memSnap[field].trim() : undefined;
			if (diskTime >= memTime && diskVal) return diskVal;
			return memVal ?? diskVal;
		};

		const rawCwd = overrides?.cwd?.trim() || pickSessionField("cwd") || process.cwd();
		const resolvedCwd = path.resolve(rawCwd);
		const safeCwd = fs.existsSync(resolvedCwd) ? resolvedCwd : process.cwd();

		const modelName = overrides?.modelName?.trim() || pickSessionField("modelName") || "auto";

		const firstActivation = !this.#activeSessionIds.has(sessionId);
		this.#sessions.set(sessionId, {
			sessionId,
			cwd: safeCwd,
			modelName,
			updatedAt: Date.now(),
		});
		this.#activeSessionIds.add(sessionId);

		if (firstActivation) {
			const inFlight = this.#turnInFlight.get(sessionId) ?? (diskSnap?.turnInFlight === true);
			if (inFlight) {
				this.#turnInFlight.set(sessionId, true);
				// Hydrate display-awake tracking only; never clear an active physical Esc stop on first activation.
				this.computerPrelude.onTurnStart?.(sessionId, { acknowledgeEscape: false, beginTurn: true });
			}
		}

		return {
			sessionId,
			cwd: safeCwd,
			modelName,
			stateDir: this.stateDir,
			confirmControl: promptMacOsControlDialog,
		};
	}

	async executeEval(
		params: EvalExecuteParams & { sessionId?: string; cwd?: string; modelName?: string },
		signal?: AbortSignal,
	): Promise<ToolResult> {
		const ctx = this.resolveSessionContext({
			sessionId: params.sessionId,
			cwd: params.cwd,
			modelName: params.modelName,
		});
		const result = await this.evalService.execute(
			{
				language: params.language,
				code: params.code,
				title: params.title,
				timeout: params.timeout,
				reset: params.reset,
			},
			ctx,
			signal,
		);
		const used = detectUsedPreludes(params.code);
		if (used.length > 0) {
			let seen = this.#sentGuides.get(ctx.sessionId);
			if (!seen) {
				seen = new Set<PreludeGuideName>();
				this.#sentGuides.set(ctx.sessionId, seen);
			}
			const unseen = used.filter(name => !seen.has(name));
			if (unseen.length > 0) {
				for (const name of unseen) seen.add(name);
				result.content.push({ type: "text", text: `\n${formatPreludeGuides(unseen)}` });
			}
		}
		return result;
	}

	handleTurnStart(payload: {
		sessionId: string;
		cwd?: string;
		modelName?: string;
		acknowledgeEscape?: boolean;
		beginTurn?: boolean;
	}): void {
		const sessionId = payload.sessionId.trim() || "default";
		const prev = this.#sessions.get(sessionId);
		this.#sessions.set(sessionId, {
			sessionId,
			cwd: payload.cwd?.trim() || prev?.cwd || process.cwd(),
			modelName: payload.modelName?.trim() || prev?.modelName || "auto",
			updatedAt: Date.now(),
		});
		const wasInFlight = this.#turnInFlight.get(sessionId) === true;
		const beginTurn = payload.beginTurn ?? !wasInFlight;
		const acknowledgeEscape = payload.acknowledgeEscape === true;
		this.#turnInFlight.set(sessionId, true);
		if (this.#activeSessionIds.has(sessionId) && (acknowledgeEscape || beginTurn)) {
			this.computerPrelude.onTurnStart?.(sessionId, {
				acknowledgeEscape,
				beginTurn,
			});
		}
	}

	async handleTurnEnd(sessionId: string): Promise<void> {
		const id = sessionId.trim() || "default";
		this.#turnInFlight.set(id, false);
		if (!this.#activeSessionIds.has(id)) return;
		await Promise.allSettled([
			this.computerPrelude.onTurnEnd?.(id),
			this.browserPrelude.onTurnEnd?.(id),
		]);
	}

	async closeSession(sessionId?: string): Promise<string> {
		const id = sessionId?.trim() || "default";
		this.#sessions.delete(id);
		this.#activeSessionIds.delete(id);
		this.#turnInFlight.delete(id);
		this.#sentGuides.delete(id);
		// EvalService owns registered prelude disposal (`disposeSession`), avoiding double-dispose races.
		await this.evalService.disposeSession(id);
		return id;
	}

	async getStatus(sessionId?: string): Promise<Record<string, unknown>> {
		const ctx = this.resolveSessionContext({ sessionId });
		const [browser, computer] = await Promise.all([
			this.browserPrelude.getBrowserStatus(ctx.sessionId),
			this.computerPrelude.getComputerStatus(ctx.sessionId),
		]);
		const pythonBin = Bun.which("python3") ?? Bun.which("python") ?? null;
		return {
			sessionId: ctx.sessionId,
			cwd: ctx.cwd,
			modelName: ctx.modelName,
			stateDir: this.stateDir,
			runtimes: {
				js: { available: true, bunVersion: Bun.version },
				py: { available: pythonBin !== null, interpreter: pythonBin },
			},
			browser,
			computer,
		};
	}

	async installBrowserRelay(): Promise<unknown> {
		return await this.browserPrelude.installBrowserRelay({
			stateDir: this.stateDir,
			pluginRoot: this.pluginRoot,
		});
	}

	async disposeAll(): Promise<void> {
		this.#sessions.clear();
		this.#activeSessionIds.clear();
		this.#turnInFlight.clear();
		this.#sentGuides.clear();
		// EvalService disposes all kernels and registered preludes once.
		await this.evalService.disposeAll();
	}
}
