import { AsyncLocalStorage } from "node:async_hooks";
import { Console } from "node:console";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { Writable } from "node:stream";
import * as util from "node:util";
import * as vm from "node:vm";

import { isRecord } from "../../../contracts";
import { indexPreludeSnippets, samePreludeSnippet } from "../../prelude-sync";
import { type EvalDisplayOutput, type EvalTableColumn, evalImageMetadata } from "../../types";
import type { EvalPreludeSource } from "../worker-protocol";
import { createHelpers, type HelperBundle } from "./helpers";
import { awaitMaybePromise, indirectEval } from "./indirect-eval";
import { LocalModuleLoader } from "./local-module-loader";
import { JAVASCRIPT_PRELUDE_SOURCE } from "./prelude";
import { diagnoseCellSyntaxError, wrapCode } from "./rewrite-imports";
import type { JsStatusEvent } from "./types";

/**
 * Per-run callbacks. Runtime globals resolve these from AsyncLocalStorage so
 * overlapping async cells can route output/prelude calls back to their own run.
 */
export interface RuntimeHooks {
	onText(chunk: string): void;
	onDisplay(output: EvalDisplayOutput): void;
	callTool(name: string, args: unknown): Promise<unknown>;
	onEvaluate?(): void;
}

function surfaceBridgedToolImages(value: unknown, hooks: RuntimeHooks): unknown {
	if (!isRecord(value)) return value;
	const { images, ...rest } = value;
	if (!Array.isArray(images) || images.length === 0) return value;
	let displayed = 0;
	for (const image of images) {
		if (!isRecord(image)) continue;
		const { data, mimeType } = image;
		if (typeof data !== "string" || typeof mimeType !== "string") continue;
		hooks.onDisplay({ type: "image", data, mimeType, ...evalImageMetadata(image) });
		displayed++;
	}
	if (displayed === 0) return value;
	return { ...rest, images: `(${displayed} image${displayed === 1 ? "" : "s"} displayed)` };
}

export interface RunContext {
	runId: string;
	hooks: RuntimeHooks;
	cwd: string;
	localRoots: Record<string, string>;
	filename?: string;
	finalExpressionSet: boolean;
	finalExpressionValue: unknown;
}

export interface RuntimeOptions {
	initialCwd: string;
	sessionId: string;
	extraGlobals?: Record<string, unknown>;
	localRoots?: Record<string, string>;
	packageRoot?: string;
}

const BASE64_STRICT_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const DECIMAL_CSV_RE = /^\d{1,3}(?:,\d{1,3})*$/;

const PRELUDE_GLOBAL_KEYS = [
	"__omp_js_prelude_loaded__",
	"console",
	"print",
	"sleep",
	"wait",
	"log",
	"phase",
	"cwd",
	"read",
	"write",
	"env",
];

function isStrictBase64(s: string): boolean {
	if (s.length === 0 || s.length % 4 !== 0) return false;
	return BASE64_STRICT_RE.test(s);
}

function coerceImageBase64(data: unknown): string | null {
	if (typeof data === "string") {
		if (isStrictBase64(data)) return data;
		if (DECIMAL_CSV_RE.test(data)) {
			const parts = data.split(",");
			const bytes = new Uint8Array(parts.length);
			for (let i = 0; i < parts.length; i++) {
				const n = Number(parts[i]);
				if (!Number.isInteger(n) || n < 0 || n > 255) return null;
				bytes[i] = n;
			}
			return Buffer.from(bytes).toString("base64");
		}
		return null;
	}
	if (data instanceof Uint8Array) return Buffer.from(data).toString("base64");
	if (data instanceof ArrayBuffer) return Buffer.from(data).toString("base64");
	if (ArrayBuffer.isView(data)) {
		const view = data as ArrayBufferView;
		return Buffer.from(view.buffer, view.byteOffset, view.byteLength).toString("base64");
	}
	if (data && typeof data === "object") {
		const obj = data as { type?: unknown; data?: unknown };
		if (obj.type === "Buffer" && Array.isArray(obj.data)) {
			const arr = obj.data as unknown[];
			const bytes = new Uint8Array(arr.length);
			for (let i = 0; i < arr.length; i++) {
				const n = arr[i];
				if (typeof n !== "number" || !Number.isInteger(n) || n < 0 || n > 255) return null;
				bytes[i] = n;
			}
			return Buffer.from(bytes).toString("base64");
		}
	}
	return null;
}

function compiles(source: string): boolean {
	try {
		new vm.Script(source);
		return true;
	} catch {
		return false;
	}
}

/**
 * Shared JS runtime for the eval worker and browser/computer tab workers.
 * Owns the prelude, helper bag, console bridge, and indirect-eval execution.
 */
export class JsRuntime {
	#globalOwner = Symbol("JsRuntime globals");
	#ownedGlobalKeys = new Set<string>();
	#reservedGlobalKeys = new Set<string>();
	#installedPreludes = new Map<string, EvalPreludeSource>();
	#disposed = false;
	#runHookResolver = () => this.#als.getStore()?.hooks;

	#ownGlobal(key: string): void {
		if (this.#ownedGlobalKeys.has(key)) return;
		claimGlobalKey(key, this.#globalOwner);
		this.#ownedGlobalKeys.add(key);
	}

	#releaseGlobal(key: string): void {
		if (!this.#ownedGlobalKeys.delete(key)) return;
		releaseGlobalKey(key, this.#globalOwner);
	}

	#activateGlobals(action: string): void {
		if (this.#disposed) throw new Error(`Cannot ${action} on a disposed JS runtime`);
		activateGlobalOwner(this.#globalOwner, this.#ownedGlobalKeys, action);
	}

	#recordGlobals(): void {
		for (const key of this.#ownedGlobalKeys) recordGlobalValue(key, this.#globalOwner);
	}

	readonly helpers: HelperBundle;
	#cwd: string;
	#session: { cwd: string; sessionId: string };
	readonly sessionId: string;
	#env: Map<string, string>;
	#als = new AsyncLocalStorage<RunContext>();
	#moduleLoader: LocalModuleLoader;
	#localRoots: Record<string, string>;

	constructor(opts: RuntimeOptions) {
		this.#cwd = opts.initialCwd;
		this.#session = { cwd: opts.initialCwd, sessionId: opts.sessionId };
		this.sessionId = opts.sessionId;
		this.#env = new Map();
		this.#moduleLoader = new LocalModuleLoader(this.sessionId);
		this.#moduleLoader.setPackageRoot(opts.packageRoot);
		this.#localRoots = opts.localRoots ?? {};
		this.helpers = createHelpers({
			cwd: () => this.#activeCwd(),
			env: this.#env,
			localRoots: () => this.#als.getStore()?.localRoots ?? this.#localRoots,
			writeText: async (filePath, text) => {
				await Bun.write(filePath, text);
			},
			emitStatus: event => this.#activeHooks("emitStatus")?.onDisplay({ type: "status", event }),
		});
		this.#install(opts.extraGlobals);
	}

	get cwd(): string {
		return this.#cwd;
	}

	setCwd(cwd: string): void {
		if (this.#disposed) throw new Error("Cannot set cwd on a disposed JS runtime");
		this.#cwd = cwd;
		this.#session.cwd = cwd;
		if (activeGlobalRunOwner === null || activeGlobalRunOwner === this.#globalOwner) {
			this.#activateGlobals("set cwd");
		}
	}

	setPackageRoot(packageRoot: string | undefined): void {
		if (this.#disposed) throw new Error("Cannot set package root on a disposed JS runtime");
		this.#moduleLoader.setPackageRoot(packageRoot);
	}

	setLocalRoots(localRoots: Record<string, string> | undefined): void {
		this.#localRoots = localRoots ?? {};
	}

	setRunScope(scope: Record<string, unknown>): void {
		this.#activateGlobals("set run scope");
		for (const key in scope) {
			this.#ownGlobal(key);
			(globalThis as Record<string, unknown>)[key] = scope[key];
			recordGlobalValue(key, this.#globalOwner);
		}
	}

	syncPreludes(preludes: readonly EvalPreludeSource[]): void {
		if (preludes.length === 0 && this.#installedPreludes.size === 0) return;
		this.#activateGlobals("sync eval preludes");
		const desired = indexPreludeSnippets(preludes, name => this.#reservedGlobalKeys.has(name));

		for (const [name, installed] of this.#installedPreludes) {
			const next = desired.get(name);
			if (next && samePreludeSnippet(next, installed)) continue;
			for (const exported of installed.exports) this.#releaseGlobal(exported);
			this.#installedPreludes.delete(name);
		}

		for (const [name, prelude] of desired) {
			if (this.#installedPreludes.has(name)) continue;
			for (const exported of prelude.exports) this.#ownGlobal(exported);
			try {
				indirectEval(prelude.source, `[eval-prelude:${name}]`);
				for (const exported of prelude.exports) recordGlobalValue(exported, this.#globalOwner);
				this.#installedPreludes.set(name, {
					name,
					exports: [...prelude.exports],
					source: prelude.source,
				});
			} catch (error) {
				for (const exported of prelude.exports) this.#releaseGlobal(exported);
				throw error;
			}
		}
	}

	getGlobal(name: string): unknown {
		this.#activateGlobals("read runtime global");
		return Reflect.get(globalThis, name);
	}

	async runCallback<T>(runId: string, hooks: RuntimeHooks, callback: () => T | Promise<T>): Promise<T> {
		this.#activateGlobals("run callback");
		const leaveRun = enterGlobalRun(this.#globalOwner, "run callback");
		const context: RunContext = {
			runId,
			hooks,
			cwd: this.#cwd,
			localRoots: this.#localRoots,
			finalExpressionSet: false,
			finalExpressionValue: undefined,
		};
		try {
			return await this.#als.run(context, callback);
		} finally {
			this.#recordGlobals();
			leaveRun();
		}
	}

	async run(
		code: string,
		filename: string | undefined,
		hooks: RuntimeHooks,
		options: { runId?: string; cwd?: string; localRoots?: Record<string, string> } = {},
	): Promise<unknown> {
		this.#activateGlobals("run code");
		const leaveRun = enterGlobalRun(this.#globalOwner, "run code");
		const context: RunContext = {
			runId: options.runId ?? crypto.randomUUID(),
			hooks,
			cwd: options.cwd ?? this.#cwd,
			localRoots: options.localRoots ?? this.#localRoots,
			filename,
			finalExpressionSet: false,
			finalExpressionValue: undefined,
		};
		try {
			return await this.#als.run(context, async () => {
				const wrapped = await wrapCode(code);
				let value: unknown;
				hooks.onEvaluate?.();
				try {
					value = indirectEval(wrapped.source, filename);
				} catch (error) {
					if (error instanceof SyntaxError && !compiles(wrapped.source)) {
						throw (await diagnoseCellSyntaxError(code)) ?? error;
					}
					throw error;
				}
				if (wrapped.finalExpressionReturned) {
					const awaited = await awaitMaybePromise(value);
					if (context.finalExpressionSet) {
						const finalValue = context.finalExpressionValue;
						context.finalExpressionSet = false;
						context.finalExpressionValue = undefined;
						const settled = await awaitMaybePromise(finalValue);
						return wrapped.finalExpressionSuppressed ? undefined : settled;
					}
					return awaited;
				}
				if (wrapped.finalExpressionReturned === null) return await awaitMaybePromise(value);
				if (wrapped.asyncWrapped) return await awaitMaybePromise(value);
				await awaitMaybePromise(value);
				return undefined;
			});
		} finally {
			this.#recordGlobals();
			leaveRun();
		}
	}

	echo(value: unknown, hooks: RuntimeHooks): void {
		if (value === undefined) return;
		logConsoleArgs("log", [value], hooks);
	}

	#activeCwd(): string {
		return this.#als.getStore()?.cwd ?? this.#cwd;
	}

	#activeFilename(): string | undefined {
		const filename = this.#als.getStore()?.filename;
		return filename && path.isAbsolute(filename) ? filename : undefined;
	}

	#activeHooks(_action: string): RuntimeHooks | undefined {
		return this.#als.getStore()?.hooks;
	}

	#activeRequire(moduleUrlOrPath?: string): NodeJS.Require {
		return this.#moduleLoader.requireForFile(moduleUrlOrPath ?? this.#activeFilename(), this.#activeCwd());
	}

	#moduleFilename(moduleUrlOrPath?: string): string {
		return (
			this.#moduleLoader.filenameForUrl(moduleUrlOrPath ?? this.#activeFilename()) ??
			path.join(this.#activeCwd(), "[eval]")
		);
	}

	#moduleDirname(moduleUrlOrPath?: string): string {
		return this.#moduleLoader.dirnameForUrl(moduleUrlOrPath ?? this.#activeFilename(), this.#activeCwd());
	}

	#buildDynamicRequire(): NodeJS.Require {
		const dynamicRequire = ((id: string) => this.#activeRequire()(id)) as NodeJS.Require;
		const resolve = ((id: string, options?: { paths?: string[] }) =>
			this.#activeRequire().resolve(id, options)) as NodeJS.Require["resolve"] & {
			paths(request: string): string[] | null;
		};
		resolve.paths = request => this.#activeRequire().resolve.paths(request);
		Object.defineProperties(dynamicRequire, {
			resolve: { value: resolve, configurable: true },
			cache: { get: () => this.#activeRequire().cache, configurable: true },
			extensions: { get: () => this.#activeRequire().extensions, configurable: true },
			main: { get: () => this.#activeRequire().main, configurable: true },
		});
		return dynamicRequire;
	}

	#install(extraGlobals: Record<string, unknown> | undefined): void {
		assertCanUseGlobalOwner(this.#globalOwner, "initialize a JS runtime");
		const injected: Record<string, unknown> = {
			__omp_session__: this.#session,
			__omp_helpers__: this.helpers,
			__omp_prelude__: async (name: string, parameters: unknown) => {
				const hooks = this.#activeHooks("prelude");
				if (!hooks) return undefined;
				const payload = { name, parameters };
				return surfaceBridgedToolImages(await hooks.callTool("__prelude__", payload), hooks);
			},
			__omp_import__: async (source: string, options?: ImportCallOptions) => {
				const filename = this.#activeFilename();
				const baseDir = filename ? path.dirname(filename) : this.#activeCwd();
				const resolved = await this.#moduleLoader.resolveForRun(baseDir, source);
				if (resolved.mode === "local") return resolved.value;
				const target = resolved.target;
				return options !== undefined ? await import(target, options) : await import(target);
			},
			__omp_import_from__: async (moduleUrl: string, source: string, options?: ImportCallOptions) => {
				const resolved = await this.#moduleLoader.resolveForModule(moduleUrl, source, this.#activeCwd());
				if (resolved.mode === "local") return resolved.value;
				const target = resolved.target;
				return options !== undefined ? await import(target, options) : await import(target);
			},
			__omp_get_require__: (moduleUrl?: string) => this.#activeRequire(moduleUrl),
			__omp_get_filename__: (moduleUrl?: string) => this.#moduleFilename(moduleUrl),
			__omp_get_dirname__: (moduleUrl?: string) => this.#moduleDirname(moduleUrl),
			__omp_emit_status__: (op: string, data: Record<string, unknown> = {}) => {
				const event: JsStatusEvent = { op, ...data };
				this.#activeHooks("emitStatus")?.onDisplay({ type: "status", event });
			},
			__omp_log__: (level: string, ...args: unknown[]) => {
				const hooks = this.#activeHooks("log");
				if (hooks) logConsoleArgs(level, args, hooks);
			},
			__omp_table__: (...args: unknown[]) => {
				const hooks = this.#activeHooks("table");
				if (!hooks) return;
				let buffer = "";
				const stream = new Writable({
					write(chunk, _enc, cb) {
						buffer += typeof chunk === "string" ? chunk : (chunk as Buffer).toString("utf8");
						cb();
					},
				});
				const tableConsole = new Console({ stdout: stream, colorMode: false });
				const tableCapable = tableConsole as unknown as { table: (...args: unknown[]) => void };
				tableCapable.table(...args);
				hooks.onText(buffer.endsWith("\n") ? buffer : `${buffer}\n`);
				const table = parseConsoleTable(buffer);
				if (table) hooks.onDisplay({ type: "view", text: buffer, view: table });
			},
			__omp_set_final_expr__: (value: unknown) => {
				const context = this.#als.getStore();
				if (!context) return;
				context.finalExpressionSet = true;
				context.finalExpressionValue = value;
			},
			webcrypto: crypto,
			require: this.#buildDynamicRequire(),
			createRequire,
			fs,
		};

		const allGlobalKeys = new Set<string>([
			...Object.keys(injected),
			...Object.keys(extraGlobals ?? {}),
			...PRELUDE_GLOBAL_KEYS,
		]);

		this.#reservedGlobalKeys = allGlobalKeys;
		for (const key of allGlobalKeys) {
			this.#ownGlobal(key);
		}

		Object.assign(globalThis, injected, extraGlobals ?? {});
		indirectEval(JAVASCRIPT_PRELUDE_SOURCE);
		for (const key of allGlobalKeys) recordGlobalValue(key, this.#globalOwner);
		RUN_HOOK_RESOLVERS.add(this.#runHookResolver);
		patchStdioOnce();
	}

	dispose(): void {
		if (this.#disposed) return;
		this.#disposed = true;
		if (activeGlobalRunOwner === this.#globalOwner) {
			activeGlobalRunOwner = null;
			activeGlobalRunDepth = 0;
		}
		RUN_HOOK_RESOLVERS.delete(this.#runHookResolver);
		for (const key of this.#ownedGlobalKeys) releaseGlobalKey(key, this.#globalOwner);
		this.#ownedGlobalKeys.clear();
		this.#reservedGlobalKeys.clear();
		this.#installedPreludes.clear();
	}
}

interface GlobalSnapshot {
	exists: boolean;
	value: unknown;
}

interface GlobalOwnerEntry {
	owner: symbol;
	value: unknown;
}

interface GlobalStack {
	base: GlobalSnapshot;
	entries: GlobalOwnerEntry[];
}

const GLOBAL_STACKS = new Map<string, GlobalStack>();

function snapshotGlobal(key: string): GlobalSnapshot {
	return {
		exists: key in globalThis,
		value: (globalThis as Record<string, unknown>)[key],
	};
}

function restoreGlobal(key: string, state: GlobalSnapshot): void {
	if (state.exists) {
		(globalThis as Record<string, unknown>)[key] = state.value;
	} else {
		delete (globalThis as Record<string, unknown>)[key];
	}
}

function claimGlobalKey(key: string, owner: symbol): void {
	let stack = GLOBAL_STACKS.get(key);
	if (!stack) {
		stack = { base: snapshotGlobal(key), entries: [] };
		GLOBAL_STACKS.set(key, stack);
	}
	stack.entries.push({ owner, value: (globalThis as Record<string, unknown>)[key] });
}

function recordGlobalValue(key: string, owner: symbol): void {
	const stack = GLOBAL_STACKS.get(key);
	const entry = stack?.entries.findLast(item => item.owner === owner);
	if (entry) entry.value = (globalThis as Record<string, unknown>)[key];
}

function releaseGlobalKey(key: string, owner: symbol): void {
	const stack = GLOBAL_STACKS.get(key);
	if (!stack) return;
	const index = stack.entries.findIndex(entry => entry.owner === owner);
	if (index === -1) return;
	const wasTop = index === stack.entries.length - 1;
	stack.entries.splice(index, 1);
	if (!wasTop) return;
	const next = stack.entries.at(-1);
	if (next) {
		(globalThis as Record<string, unknown>)[key] = next.value;
		return;
	}
	restoreGlobal(key, stack.base);
	GLOBAL_STACKS.delete(key);
}

let activeGlobalRunOwner: symbol | null = null;
let activeGlobalRunDepth = 0;

function assertCanUseGlobalOwner(owner: symbol, action: string): void {
	if (activeGlobalRunOwner === null || activeGlobalRunOwner === owner) return;
	throw new Error(`Cannot ${action} while another same-realm JS runtime is running`);
}

function activateGlobalOwner(owner: symbol, keys: Iterable<string>, action: string): void {
	assertCanUseGlobalOwner(owner, action);
	for (const key of keys) {
		const stack = GLOBAL_STACKS.get(key);
		const index = stack?.entries.findIndex(entry => entry.owner === owner) ?? -1;
		if (!stack || index === -1) throw new Error(`Cannot ${action} on a disposed JS runtime`);
		const entry = stack.entries[index];
		stack.entries.splice(index, 1);
		stack.entries.push(entry);
		(globalThis as Record<string, unknown>)[key] = entry.value;
	}
}

function enterGlobalRun(owner: symbol, action: string): () => void {
	assertCanUseGlobalOwner(owner, action);
	activeGlobalRunOwner = owner;
	activeGlobalRunDepth++;
	let left = false;
	return () => {
		if (left) return;
		left = true;
		if (activeGlobalRunOwner !== owner) return;
		activeGlobalRunDepth--;
		if (activeGlobalRunDepth === 0) activeGlobalRunOwner = null;
	};
}

const RUN_HOOK_RESOLVERS = new Set<() => RuntimeHooks | undefined>();
const PATCHED_STDIO_STREAMS = new WeakSet<NodeJS.WriteStream>();

function activeRunHooks(): RuntimeHooks | undefined {
	for (const resolve of RUN_HOOK_RESOLVERS) {
		const hooks = resolve();
		if (hooks) return hooks;
	}
	return undefined;
}

function patchStdioOnce(): void {
	const streams: NodeJS.WriteStream[] = [process.stdout, process.stderr];
	for (const stream of streams) {
		if (!stream || PATCHED_STDIO_STREAMS.has(stream)) continue;
		PATCHED_STDIO_STREAMS.add(stream);
		const original = stream.write.bind(stream) as (...args: unknown[]) => boolean;
		const routed = (chunk: unknown, encoding?: unknown, callback?: unknown): boolean => {
			const hooks = activeRunHooks();
			if (!hooks) return original(chunk, encoding, callback);
			const cb = typeof encoding === "function" ? encoding : callback;
			const enc = typeof encoding === "string" ? (encoding as BufferEncoding) : undefined;
			hooks.onText(chunkToString(chunk, enc));
			if (typeof cb === "function") (cb as (error?: Error | null) => void)();
			return true;
		};
		stream.write = routed as unknown as typeof stream.write;
	}
}

function chunkToString(chunk: unknown, encoding?: BufferEncoding): string {
	if (typeof chunk === "string") return chunk;
	if (chunk instanceof Uint8Array) return Buffer.from(chunk).toString(encoding ?? "utf8");
	return String(chunk);
}

const JSON_VIEW_MIN_CHARS = 80;
const JSON_TEXT_VIEW_MAX_CHARS = 32 * 1024;
const JSON_TEXT_START = /^\s*[[{]/;

interface ConsolePiece {
	text: string;
	output?: EvalDisplayOutput;
}

function isPlainStructure(value: object): boolean {
	if (Array.isArray(value)) return true;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

function toJsonValue(value: unknown): unknown {
	try {
		const json = JSON.stringify(value, (_key, item) => (typeof item === "bigint" ? item.toString() : item));
		return json === undefined ? undefined : JSON.parse(json);
	} catch {
		return undefined;
	}
}

function jsonTextView(text: string): EvalDisplayOutput | undefined {
	if (text.length <= JSON_VIEW_MIN_CHARS && !text.includes("\n")) return undefined;
	if (text.length > JSON_TEXT_VIEW_MAX_CHARS || !JSON_TEXT_START.test(text)) return undefined;
	try {
		return { type: "view", text, view: { kind: "json", value: JSON.parse(text) } };
	} catch {
		return undefined;
	}
}

function formatConsoleArg(arg: unknown): ConsolePiece {
	if (typeof arg === "string") {
		const output = jsonTextView(arg);
		return output ? { text: arg, output } : { text: arg };
	}
	if (isRecord(arg) && arg.type === "image" && typeof arg.mimeType === "string") {
		const data = coerceImageBase64(arg.data);
		if (data !== null) {
			return {
				text: `<image ${arg.mimeType}>`,
				output: { type: "image", data, mimeType: arg.mimeType, ...evalImageMetadata(arg) },
			};
		}
	}
	const text = util.inspect(arg, { depth: 6, colors: false, breakLength: 120 });
	if (
		arg !== null &&
		typeof arg === "object" &&
		isPlainStructure(arg) &&
		(text.length > JSON_VIEW_MIN_CHARS || text.includes("\n"))
	) {
		const value = toJsonValue(arg);
		if (value !== undefined) return { text, output: { type: "view", text, view: { kind: "json", value } } };
	}
	return { text };
}

function logConsoleArgs(level: string, args: unknown[], hooks: RuntimeHooks): void {
	const pieces = args.map(formatConsoleArg);
	const prefix = level === "error" ? "[error] " : level === "warn" ? "[warn] " : "";
	const text = `${prefix}${pieces.map(piece => piece.text).join(" ")}`;
	hooks.onText(text.endsWith("\n") ? text : `${text}\n`);
	for (const piece of pieces) {
		if (piece.output) hooks.onDisplay(piece.output);
	}
}

const NUMERIC_CELL_RE = /^[-+]?(?:(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?|\d+n|Infinity)$|^NaN$/;

function tableRowCells(line: string): string[] | null {
	if (line.length < 2 || !line.startsWith("│") || !line.endsWith("│")) return null;
	return line
		.slice(1, -1)
		.split(" │ ")
		.map(cell => cell.trim());
}

function parseConsoleTable(rendered: string): { kind: "table"; columns: EvalTableColumn[]; rows: string[][] } | null {
	const lines = rendered.trimEnd().split("\n");
	if (lines.length < 4 || !lines[0].startsWith("┌") || !lines[2].startsWith("├") || !lines.at(-1)?.startsWith("└")) {
		return null;
	}
	const heads = tableRowCells(lines[1]);
	if (!heads) return null;
	const rows: string[][] = [];
	for (const line of lines.slice(3, -1)) {
		const cells = tableRowCells(line);
		if (!cells || cells.length !== heads.length) return null;
		rows.push(cells);
	}
	if (rows.length === 0) return null;
	const columns = heads.map((head, index): EvalTableColumn => {
		const column: EvalTableColumn = { head: head === "(index)" || head === "(iteration index)" ? "" : head };
		let sawValue = false;
		let numeric = true;
		for (const row of rows) {
			const cell = row[index];
			if (cell === "") continue;
			sawValue = true;
			if (!NUMERIC_CELL_RE.test(cell)) {
				numeric = false;
				break;
			}
		}
		if (sawValue && numeric) column.numeric = true;
		return column;
	});
	return { kind: "table", columns, rows: rows.map(row => row.map(unquoteCell)) };
}

function unquoteCell(cell: string): string {
	const quote = cell[0];
	if (cell.length < 2 || (quote !== "'" && quote !== '"' && quote !== "`") || cell.at(-1) !== quote) return cell;
	return cell.slice(1, -1).replaceAll(`\\${quote}`, quote);
}
