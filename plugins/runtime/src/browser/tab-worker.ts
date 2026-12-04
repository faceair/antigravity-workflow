/**
 * Puppeteer Page-backed TabApi, BrowserElement, FrameApi, and JsRuntime `tab.run` executor.
 * Derived from oh-my-pi (MIT License).
 */
import * as fsPromises from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type {
	CDPSession,
	ConsoleMessage,
	CookieParam,
	Dialog,
	ElementHandle,
	Frame,
	HTTPRequest,
	HTTPResponse,
	KeyInput,
	Page,
	Viewport,
} from "puppeteer-core";
import { type ContentBlock, ToolAbortError, ToolError, isRecord, throwIfAborted } from "../contracts";
import { JsRuntime, type RuntimeHooks } from "../eval/js/shared/runtime";
import { RunOutput, cloneSafe, describeThrown } from "../utils/run-output";
import { compileRunFunction } from "../utils/run-code";
import { formatA11ySummary, runA11yAudit, type BrowserA11yOptions } from "./a11y/audit";
import {
	type AriaSnapshotOptions,
	assertSupportedSelector,
	captureAriaSnapshot,
	parseAriaRefSelector,
	resolveAriaRefHandle,
} from "./aria/aria-snapshot";
import { type BrowserInstance, getKnownDevices } from "./launch";
import { detectNativeOverlaysOverBrowser, formatNativeOverlayNotice, snapshotWindowRosterIds } from "./native-windows";
import { resolveInitScriptSources, applyInsecure } from "./open-options";
import { ZERO_MATCH_FAIL_FAST_MS, ZERO_MATCH_POLL_MS, resolveWaitTimeout } from "./op-timeouts";
import { type PointerPoint, PointerSpace } from "./pointer-space";
import { type ReadableExtractOptions, type ReadableFormat, extractReadableFromHtml } from "./readable";
import {
	bindRunFacade,
	resolvePredicateTimeout,
	type WaitPredicateOptions,
	waitForRun,
	withBrowserPromiseCombinatorTracking,
} from "./run-scope";
import {
	type DiffScreenshotOptions,
	type PdfOptions,
	type ScreenshotHistory,
	type ScreenshotOptions,
	captureScreenshotBuffer,
	emitScreenshot,
	emitScreenshotDiff,
	formatScreenshotLegend,
	installScreenshotAnnotations,
	pngPixelChangeRatio,
	screenshotArea,
	screenshotScope,
	screenshotThreshold,
	validateScreenshotOptions,
} from "./screenshot";
import { type SelectOptionInput, type SelectResult, normalizeSelectOptions } from "./select-options";
import { ariaSnapshotBaselineKey, type AriaSnapshotBaseline, diffAriaSnapshot } from "./snapshot-plus";
import { type PendingElement, optionalSelectorArgs, pendingElement, pressArgs, scrollArgs, scrollDeltas } from "./tab-arguments";
import { type ParsedTabCall, materializeTabCallArgs, parseTabCall, type TabCallStep } from "./tab-call";
import type { Observation, ObservationEntry, ScreenshotResult, SessionSnapshot } from "./tab-protocol";
import { Snowflake, isExpectedCleanupError, redactUrlForLog, resolveToCwd, untilAborted } from "./utils";
import { parseEmulationViewport } from "./viewport";

export interface TabOpenOptions {
	url?: string;
	viewport?: Viewport | null;
	waitUntil?: "load" | "domcontentloaded" | "networkidle0" | "networkidle2";
	dialogs?: "accept" | "dismiss";
	allowedDomains?: string[];
	initScripts?: string[];
	downloads?: string;
	userAgent?: string;
	insecure?: boolean;
	timeoutMs?: number;
	persist?: boolean;
}

export interface TabRunContext {
	session: SessionSnapshot;
	output: RunOutput;
	screenshots: ScreenshotResult[];
	signal: AbortSignal;
	timeoutMs: number;
	deadline: number;
}

export interface TabRunOutcome {
	displays: ContentBlock[];
	returnValue: unknown;
	screenshots: ScreenshotResult[];
	error?: { name: string; message: string; stack?: string; isToolError: boolean; isAbort: boolean };
}

export interface ConsoleEntry {
	seq: number;
	level: string;
	text: string;
	url?: string;
	line?: number;
	timestamp: number;
}

export interface ErrorEntry {
	seq: number;
	message: string;
	stack?: string;
	url?: string;
	timestamp: number;
}

export interface RequestEntry {
	id: string;
	seq: number;
	url: string;
	method: string;
	resourceType: string;
	status?: number;
	statusText?: string;
	ok?: boolean;
	headers: Record<string, string>;
	responseHeaders?: Record<string, string>;
	postData?: string;
	failure?: string;
	startedAt: number;
	finishedAt?: number;
	responseBody?: string;
}

export interface DownloadEntry {
	guid: string;
	url: string;
	suggestedFilename: string;
	state: "inProgress" | "completed" | "canceled";
	receivedBytes: number;
	totalBytes: number;
	filePath?: string;
}

interface RouteEntry {
	id: string;
	pattern: string | RegExp;
	handler: unknown;
}

const MAX_LOG_ENTRIES = 1_000;
const MAX_REQUEST_ENTRIES = 500;

let inProcessRunQueue: Promise<void> = Promise.resolve();

function normalizeSelector(selector: string): string {
	for (const prefix of ["p-aria/", "p-text/", "p-xpath/", "p-pierce/"]) {
		if (selector.startsWith(prefix)) return selector.slice(2);
	}
	return selector;
}

function matchPattern(pattern: string | RegExp, value: string): boolean {
	if (pattern instanceof RegExp) {
		pattern.lastIndex = 0;
		return pattern.test(value);
	}
	if (pattern.includes("*")) {
		const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
		return new RegExp(`^${escaped}$`).test(value);
	}
	return value.includes(pattern);
}

function isHostAllowed(urlStr: string, allowedDomains: readonly string[]): boolean {
	let parsed: URL;
	try {
		parsed = new URL(urlStr);
	} catch {
		return false;
	}
	if (parsed.protocol === "about:" || parsed.protocol === "data:" || parsed.protocol === "blob:") {
		return true;
	}
	const host = parsed.hostname.toLowerCase();
	return allowedDomains.some(entry => {
		const domain = entry.trim().toLowerCase().replace(/^\*\./, "");
		return host === domain || host.endsWith(`.${domain}`);
	});
}

function splitKeyChord(chord: string): { modifiers: KeyInput[]; key: KeyInput } {
	const parts = chord.split("+").map(p => p.trim()).filter(Boolean);
	if (parts.length <= 1) {
		return { modifiers: [], key: (parts[0] ?? chord) as KeyInput };
	}
	const alias = (token: string): KeyInput => {
		const lower = token.toLowerCase();
		if (lower === "ctrl" || lower === "control") return "Control";
		if (lower === "cmd" || lower === "command" || lower === "meta") return "Meta";
		if (lower === "alt" || lower === "option") return "Alt";
		if (lower === "shift") return "Shift";
		if (lower === "esc") return "Escape";
		if (lower === "return") return "Enter";
		if (lower === "space") return "Space";
		return token as KeyInput;
	};
	const key = alias(parts[parts.length - 1]!);
	const modifiers = parts.slice(0, -1).map(alias);
	return { modifiers, key };
}

export interface BrowserElement {
	click(opts?: { button?: "left" | "right" | "middle"; clickCount?: number; delay?: number }): Promise<void>;
	dblclick(opts?: { button?: "left" | "right" | "middle"; delay?: number }): Promise<void>;
	check(): Promise<void>;
	uncheck(): Promise<void>;
	highlight(): Promise<void>;
	type(text: string, opts?: { delay?: number }): Promise<void>;
	fill(value: string): Promise<void>;
	press(key: string, opts?: { delay?: number }): Promise<void>;
	hover(): Promise<void>;
	focus(): Promise<void>;
	select(...values: SelectOptionInput[]): Promise<SelectResult>;
	uploadFile(...files: string[]): Promise<void>;
	scrollIntoView(): Promise<void>;
	boundingBox(): Promise<{ x: number; y: number; width: number; height: number } | null>;
	isVisible(): Promise<boolean>;
	isHidden(): Promise<boolean>;
	text(): Promise<string>;
	html(): Promise<string>;
	value(): Promise<string>;
	attr(name: string): Promise<string | null>;
	styles(props?: string[]): Promise<Record<string, string>>;
	isEnabled(): Promise<boolean>;
	isChecked(): Promise<boolean>;
	evaluate<T = unknown>(fn: string | ((el: Element, ...args: unknown[]) => T), ...args: unknown[]): Promise<T>;
}

export interface FrameApi {
	click(selector: string, opts?: Record<string, unknown>): Promise<void>;
	fill(selector: string, value: string): Promise<void>;
	type(selector: string, text: string, opts?: { delay?: number }): Promise<void>;
	press(keyOrSelector: string, keyOrOpts?: string | Record<string, unknown>, opts?: Record<string, unknown>): Promise<void>;
	text(selector?: string): Promise<string>;
	html(selector?: string): Promise<string>;
	value(selector: string): Promise<string>;
	attr(selector: string, name: string): Promise<string | null>;
	count(selector: string): Promise<number>;
	isVisible(selector: string): Promise<boolean>;
	ariaSnapshot(selector?: string | AriaSnapshotOptions, opts?: AriaSnapshotOptions): Promise<string>;
	evaluate<T = unknown>(fn: string | ((...args: unknown[]) => T), ...args: unknown[]): Promise<T>;
	waitFor(selector: string, opts?: { visible?: boolean; hidden?: boolean; timeout?: number }): Promise<boolean>;
	waitForSelector(selector: string, opts?: { visible?: boolean; hidden?: boolean; timeout?: number }): Promise<boolean>;
	screenshot(opts?: ScreenshotOptions): Promise<Record<string, unknown>>;
}

export class TabWorker {
	readonly name: string;
	readonly instance: BrowserInstance;
	readonly page: Page;
	readonly ownsPage: boolean;
	readonly persist: boolean;
	readonly stateDir: string;
	readonly initialCwd: string;

	#cdpSession: CDPSession | undefined;
	#insecureSession: CDPSession | undefined;
	#pointer = new PointerSpace();
	#screenshotHistory = new Map<string, ScreenshotHistory>();
	#ariaBaselines = new Map<string, AriaSnapshotBaseline>();
	#closed = false;
	#jsRuntime: JsRuntime | undefined;
	#runContext: TabRunContext | undefined;

	#consoleEntries: ConsoleEntry[] = [];
	#consoleSeq = 0;
	#consoleDropped = 0;
	#errorEntries: ErrorEntry[] = [];
	#errorSeq = 0;
	#errorDropped = 0;

	#requestEntries: RequestEntry[] = [];
	#requestByObject = new WeakMap<HTTPRequest, RequestEntry>();
	#requestSeq = 0;

	#routes = new Map<string, RouteEntry>();
	#routeCounter = 0;
	#allowedDomains: string[] | undefined;
	#interceptionEnabled = false;

	#initScripts = new Map<string, { id: string; source: string; identifier: string }>();
	#initScriptCounter = 0;

	#dialogsMode: "accept" | "dismiss" | undefined;
	#pendingDialog: Dialog | undefined;
	#dialogHistory: Array<{ type: string; message: string; defaultValue: string; handled: boolean; timestamp: number }> = [];

	#downloads = new Map<string, DownloadEntry>();
	#downloadWaiters: Array<{ resolve: (entry: DownloadEntry) => void; reject: (err: Error) => void }> = [];
	#downloadsPath: string;
	#tracingActive = false;
	#profilingActive = false;
	#recordingActive = false;
	#lastUserActionNotice: string | undefined;

	#onConsole?: (msg: ConsoleMessage) => void;
	#onPageError?: (err: unknown) => void;
	#onRequest?: (req: HTTPRequest) => void;
	#onResponse?: (res: HTTPResponse) => void;
	#onRequestFailed?: (req: HTTPRequest) => void;
	#onDialog?: (dialog: Dialog) => void;
	#onFrameNavigated?: (frame: Frame) => void;
	#onClose?: () => void;

	private constructor(
		name: string,
		instance: BrowserInstance,
		page: Page,
		opts: {
			ownsPage: boolean;
			persist: boolean;
			stateDir: string;
			cwd: string;
			dialogs?: "accept" | "dismiss";
			allowedDomains?: string[];
			downloadsPath?: string;
		},
	) {
		this.name = name;
		this.instance = instance;
		this.page = page;
		this.ownsPage = opts.ownsPage;
		this.persist = opts.persist;
		this.stateDir = opts.stateDir;
		this.initialCwd = opts.cwd;
		this.#dialogsMode = opts.dialogs;
		this.#allowedDomains = opts.allowedDomains ? [...opts.allowedDomains] : undefined;
		this.#downloadsPath = opts.downloadsPath ?? path.join(opts.stateDir, "downloads", name);
	}

	static async create(
		name: string,
		instance: BrowserInstance,
		page: Page,
		opts: {
			ownsPage: boolean;
			persist: boolean;
			stateDir: string;
			cwd: string;
			openOptions: TabOpenOptions;
			signal?: AbortSignal;
		},
	): Promise<TabWorker> {
		const worker = new TabWorker(name, instance, page, {
			ownsPage: opts.ownsPage,
			persist: opts.persist,
			stateDir: opts.stateDir,
			cwd: opts.cwd,
			dialogs: opts.openOptions.dialogs,
			allowedDomains: opts.openOptions.allowedDomains,
			downloadsPath: opts.openOptions.downloads
				? resolveToCwd(opts.openOptions.downloads, opts.cwd)
				: undefined,
		});
		try {
			await worker.#initialize(opts.openOptions, opts.signal);
			return worker;
		} catch (error) {
			await worker.close(!opts.ownsPage).catch(() => undefined);
			throw error;
		}
	}

	async #initialize(openOptions: TabOpenOptions, signal?: AbortSignal): Promise<void> {
		this.#attachPageListeners();

		if (openOptions.viewport !== undefined && openOptions.viewport !== null) {
			await this.page.setViewport(openOptions.viewport);
		}

		if (openOptions.userAgent) {
			await this.page.setUserAgent(openOptions.userAgent);
		}
		if (openOptions.insecure) {
			this.#insecureSession = await applyInsecure(this.page).catch(() => undefined);
		}

		const initScripts = await resolveInitScriptSources(openOptions.initScripts, this.initialCwd);
		for (const source of initScripts) {
			await this.#addInitScriptInternal(source);
		}

		if (this.#allowedDomains?.length) {
			await this.#syncRequestInterception();
		}

		await this.#setupDownloads();

		if (openOptions.url) {
			await this.#gotoInternal(
				openOptions.url,
				{
					waitUntil: openOptions.waitUntil,
					timeout: openOptions.timeoutMs,
				},
				signal,
			);
		}
	}

	async #getCdpSession(): Promise<CDPSession | undefined> {
		if (this.#cdpSession) return this.#cdpSession;
		try {
			this.#cdpSession = await this.page.createCDPSession();
			return this.#cdpSession;
		} catch {
			return undefined;
		}
	}

	async #setupDownloads(): Promise<void> {
		try {
			await fsPromises.mkdir(this.#downloadsPath, { recursive: true });
			const client = await this.#getCdpSession();
			if (!client) return;
			await client
				.send("Browser.setDownloadBehavior", {
					behavior: "allowAndName",
					downloadPath: this.#downloadsPath,
					eventsEnabled: true,
				})
				.catch(() =>
					client.send("Page.setDownloadBehavior", {
						behavior: "allow",
						downloadPath: this.#downloadsPath,
					}),
				);
			client.on("Browser.downloadWillBegin", (event: { guid: string; url: string; suggestedFilename: string }) => {
				this.#downloads.set(event.guid, {
					guid: event.guid,
					url: event.url,
					suggestedFilename: event.suggestedFilename,
					state: "inProgress",
					receivedBytes: 0,
					totalBytes: 0,
				});
			});
			client.on(
				"Browser.downloadProgress",
				(event: { guid: string; state: "inProgress" | "completed" | "canceled"; receivedBytes: number; totalBytes: number; filePath?: string }) => {
					const entry = this.#downloads.get(event.guid);
					if (!entry) return;
					entry.state = event.state;
					entry.receivedBytes = event.receivedBytes;
					entry.totalBytes = event.totalBytes;
					if (event.filePath) entry.filePath = event.filePath;
					else if (event.state === "completed") {
						const candidate = path.join(this.#downloadsPath, entry.guid);
						entry.filePath = candidate;
					}
					if (event.state === "completed" || event.state === "canceled") {
						const waiters = this.#downloadWaiters.splice(0);
						for (const waiter of waiters) {
							if (event.state === "completed") waiter.resolve({ ...entry });
							else waiter.reject(new ToolError(`Download canceled: ${entry.suggestedFilename}`));
						}
					}
				},
			);
		} catch {
			// Download events unsupported on some attached targets; ignore gracefully.
		}
	}

	#attachPageListeners(): void {
		this.#onConsole = (msg: ConsoleMessage) => {
			const loc = msg.location();
			const entry: ConsoleEntry = {
				seq: ++this.#consoleSeq,
				level: msg.type(),
				text: msg.text(),
				url: loc?.url,
				line: loc?.lineNumber,
				timestamp: Date.now(),
			};
			this.#consoleEntries.push(entry);
			if (this.#consoleEntries.length > MAX_LOG_ENTRIES) {
				this.#consoleEntries.shift();
				this.#consoleDropped++;
			}
			if (msg.type() === "error") {
				this.#pushError(msg.text(), undefined, loc?.url);
			}
		};

		this.#onPageError = (err: unknown) => {
			const error = err instanceof Error ? err : new Error(String(err));
			this.#pushError(error.message, error.stack, this.page.url());
		};

		this.#onRequest = (req: HTTPRequest) => {
			const entry: RequestEntry = {
				id: `req-${++this.#requestSeq}`,
				seq: this.#requestSeq,
				url: req.url(),
				method: req.method(),
				resourceType: req.resourceType(),
				headers: req.headers(),
				postData: req.postData(),
				startedAt: Date.now(),
			};
			this.#requestByObject.set(req, entry);
			this.#requestEntries.push(entry);
			if (this.#requestEntries.length > MAX_REQUEST_ENTRIES) {
				this.#requestEntries.shift();
			}

			if (this.#interceptionEnabled) {
				void this.#handleInterceptedRequest(req).catch(() => undefined);
			}
		};

		this.#onResponse = (res: HTTPResponse) => {
			const entry = this.#requestByObject.get(res.request());
			if (!entry) return;
			entry.status = res.status();
			entry.statusText = res.statusText();
			entry.ok = res.ok();
			entry.responseHeaders = res.headers();
			entry.finishedAt = Date.now();
		};

		this.#onRequestFailed = (req: HTTPRequest) => {
			const entry = this.#requestByObject.get(req);
			if (entry) {
				entry.failure = req.failure()?.errorText ?? "failed";
				entry.finishedAt = Date.now();
			}
		};

		this.#onDialog = (dialog: Dialog) => {
			const record = {
				type: dialog.type(),
				message: dialog.message(),
				defaultValue: dialog.defaultValue(),
				handled: false,
				timestamp: Date.now(),
			};
			this.#dialogHistory.push(record);
			if (this.#dialogsMode === "accept") {
				record.handled = true;
				void dialog.accept().catch(() => undefined);
			} else if (this.#dialogsMode === "dismiss") {
				record.handled = true;
				void dialog.dismiss().catch(() => undefined);
			} else {
				this.#pendingDialog = dialog;
			}
		};

		this.#onFrameNavigated = (frame: Frame) => {
			if (frame === this.page.mainFrame()) {
				this.#ariaBaselines.clear();
			}
		};

		this.#onClose = () => {
			this.#closed = true;
		};

		this.page.on("console", this.#onConsole);
		this.page.on("pageerror", this.#onPageError);
		this.page.on("request", this.#onRequest);
		this.page.on("response", this.#onResponse);
		this.page.on("requestfailed", this.#onRequestFailed);
		this.page.on("dialog", this.#onDialog);
		this.page.on("framenavigated", this.#onFrameNavigated);
		this.page.once("close", this.#onClose);
	}

	#detachPageListeners(): void {
		if (this.#onConsole) this.page.off("console", this.#onConsole);
		if (this.#onPageError) this.page.off("pageerror", this.#onPageError);
		if (this.#onRequest) this.page.off("request", this.#onRequest);
		if (this.#onResponse) this.page.off("response", this.#onResponse);
		if (this.#onRequestFailed) this.page.off("requestfailed", this.#onRequestFailed);
		if (this.#onDialog) this.page.off("dialog", this.#onDialog);
		if (this.#onFrameNavigated) this.page.off("framenavigated", this.#onFrameNavigated);
		if (this.#onClose) this.page.off("close", this.#onClose);
		this.#onConsole = undefined;
		this.#onPageError = undefined;
		this.#onRequest = undefined;
		this.#onResponse = undefined;
		this.#onRequestFailed = undefined;
		this.#onDialog = undefined;
		this.#onFrameNavigated = undefined;
		this.#onClose = undefined;
	}

	#pushError(message: string, stack?: string, url?: string): void {
		this.#errorEntries.push({
			seq: ++this.#errorSeq,
			message,
			stack,
			url,
			timestamp: Date.now(),
		});
		if (this.#errorEntries.length > MAX_LOG_ENTRIES) {
			this.#errorEntries.shift();
			this.#errorDropped++;
		}
	}

	async #syncRequestInterception(): Promise<void> {
		const need = this.#routes.size > 0 || this.#allowedDomains !== undefined;
		if (need === this.#interceptionEnabled) return;
		this.#interceptionEnabled = need;
		await this.page.setRequestInterception(need).catch(() => undefined);
	}

	async #handleInterceptedRequest(req: HTTPRequest): Promise<void> {
		if (req.isInterceptResolutionHandled()) return;
		const url = req.url();
		for (const route of this.#routes.values()) {
			if (!matchPattern(route.pattern, url)) continue;
			const handler = route.handler;
			if (typeof handler === "function") {
				const out = await (handler as (info: { url: string; method: string; headers: Record<string, string>; resourceType: string }) => Promise<unknown> | unknown)({
					url,
					method: req.method(),
					headers: req.headers(),
					resourceType: req.resourceType(),
				});
				if (req.isInterceptResolutionHandled()) return;
				if (isRecord(out)) {
					if (out.abort) {
						await req.abort(typeof out.abort === "string" ? (out.abort as never) : undefined);
						return;
					}
					if (out.status !== undefined || out.body !== undefined) {
						await req.respond({
							status: typeof out.status === "number" ? out.status : 200,
							contentType: typeof out.contentType === "string" ? out.contentType : undefined,
							headers: isRecord(out.headers) ? (out.headers as Record<string, string>) : undefined,
							body: typeof out.body === "string" ? out.body : out.body !== undefined ? JSON.stringify(out.body) : undefined,
						});
						return;
					}
				}
				await req.continue();
				return;
			}
			if (isRecord(handler)) {
				if (handler.abort) {
					await req.abort(typeof handler.abort === "string" ? (handler.abort as never) : undefined);
					return;
				}
				await req.respond({
					status: typeof handler.status === "number" ? handler.status : 200,
					contentType: typeof handler.contentType === "string" ? handler.contentType : undefined,
					headers: isRecord(handler.headers) ? (handler.headers as Record<string, string>) : undefined,
					body:
						typeof handler.body === "string"
							? handler.body
							: handler.body !== undefined
								? JSON.stringify(handler.body)
								: undefined,
				});
				return;
			}
			await req.abort();
			return;
		}
		if (this.#allowedDomains && !isHostAllowed(url, this.#allowedDomains)) {
			await req.abort("blockedbyclient").catch(() => undefined);
			return;
		}
		await req.continue().catch(() => undefined);
	}

	get isClosed(): boolean {
		return this.#closed || this.page.isClosed();
	}

	async info(): Promise<{
		name: string;
		url: string;
		title: string;
		ownsPage: boolean;
		persist: boolean;
	}> {
		const title = await this.page.title().catch(() => "");
		return {
			name: this.name,
			url: this.page.url(),
			title,
			ownsPage: this.ownsPage,
			persist: this.persist,
		};
	}

	async close(keepPage = false): Promise<void> {
		if (this.#closed) return;
		this.#closed = true;
		this.#detachPageListeners();
		if (this.#pendingDialog) {
			await this.#pendingDialog.dismiss().catch(() => undefined);
			this.#pendingDialog = undefined;
		}
		this.#dialogsMode = undefined;
		this.#allowedDomains = undefined;
		this.#routes.clear();
		if (this.#interceptionEnabled) {
			this.#interceptionEnabled = false;
			if (keepPage && !this.page.isClosed()) {
				await this.page.setRequestInterception(false).catch(() => undefined);
			}
		}
		for (const waiter of this.#downloadWaiters.splice(0)) {
			waiter.reject(new ToolError("Tab closed before download completed"));
		}
		this.#consoleEntries.length = 0;
		this.#errorEntries.length = 0;
		this.#requestEntries.length = 0;
		this.#dialogHistory.length = 0;
		if (keepPage && !this.page.isClosed() && this.#initScripts.size > 0) {
			const identifiers = [...this.#initScripts.values()].map(entry => entry.identifier);
			this.#initScripts.clear();
			await Promise.allSettled(
				identifiers.map(identifier => this.page.removeScriptToEvaluateOnNewDocument(identifier)),
			);
		} else {
			this.#initScripts.clear();
		}
		this.#ariaBaselines.clear();
		this.#screenshotHistory.clear();
		this.#downloads.clear();
		this.#jsRuntime?.dispose();
		this.#jsRuntime = undefined;
		await this.#insecureSession?.detach().catch(() => undefined);
		await this.#cdpSession?.detach().catch(() => undefined);
		if (this.ownsPage && !keepPage && !this.page.isClosed()) {
			await this.page.close().catch(() => undefined);
		}
	}

	#requireContext(): TabRunContext {
		if (!this.#runContext) {
			throw new ToolError("No active browser run context");
		}
		return this.#runContext;
	}

	#signal(): AbortSignal | undefined {
		return this.#runContext?.signal;
	}

	#remainingMs(): number {
		if (!this.#runContext) return 30_000;
		return Math.max(100, this.#runContext.deadline - Date.now());
	}

	async #gotoInternal(
		url: string,
		opts?: { waitUntil?: "load" | "domcontentloaded" | "networkidle0" | "networkidle2"; timeout?: number; referer?: string },
		signal?: AbortSignal,
	): Promise<{ url: string; status: number | null; title: string }> {
		if (this.#allowedDomains && !isHostAllowed(url, this.#allowedDomains)) {
			throw new ToolError(`Blocked navigation to ${redactUrlForLog(url)}: domain not in allowedDomains`);
		}
		const timeout = resolveWaitTimeout(this.#remainingMs(), opts?.timeout);
		const response = await untilAborted(signal ?? this.#signal(), () =>
			this.page.goto(url, {
				waitUntil: opts?.waitUntil ?? "load",
				timeout,
				referer: opts?.referer,
			}),
		);
		const title = await this.page.title().catch(() => "");
		return {
			url: this.page.url(),
			status: response ? response.status() : null,
			title,
		};
	}

	async #resolveInScope(
		scope: Page | Frame,
		selector: string,
		opts?: { waitMs?: number },
	): Promise<ElementHandle> {
		assertSupportedSelector(selector);
		const ariaRef = parseAriaRefSelector(selector);
		if (ariaRef) {
			const handle = await resolveAriaRefHandle(scope, ariaRef);
			if (!handle) throw new ToolError(`ARIA ref ${JSON.stringify(ariaRef)} not found; run tab.ariaSnapshot() again`);
			return handle;
		}
		const normalized = normalizeSelector(selector);
		let handle = await scope.$(normalized);
		if (!handle) {
			const waitMs = Math.min(opts?.waitMs ?? ZERO_MATCH_FAIL_FAST_MS, this.#remainingMs());
			const deadline = Date.now() + waitMs;
			while (!handle && Date.now() < deadline) {
				throwIfAborted(this.#signal());
				await Bun.sleep(ZERO_MATCH_POLL_MS);
				handle = await scope.$(normalized);
			}
		}
		if (!handle) {
			throw new ToolError(`No element matched selector ${JSON.stringify(selector)}`);
		}
		return handle;
	}

	async #resolveAllInScope(scope: Page | Frame, selector: string): Promise<ElementHandle[]> {
		assertSupportedSelector(selector);
		const ariaRef = parseAriaRefSelector(selector);
		if (ariaRef) {
			const handle = await resolveAriaRefHandle(scope, ariaRef);
			return handle ? [handle] : [];
		}
		return await scope.$$(normalizeSelector(selector));
	}

	async #resolveObservedElement(elementId: number): Promise<ElementHandle> {
		if (!Number.isInteger(elementId) || elementId < 1) {
			throw new ToolError(`Invalid element id ${String(elementId)}; pass a positive integer from tab.observe()`);
		}
		const realm = this.page.mainFrame().isolatedRealm();
		const jsHandle = await realm.evaluateHandle((id: number) => {
			const g = globalThis as unknown as { __ompObserveMap?: Map<number, Element> };
			return g.__ompObserveMap?.get(id) ?? null;
		}, elementId);
		const el = jsHandle.asElement() as ElementHandle | null;
		if (!el) {
			await jsHandle.dispose().catch(() => undefined);
			throw new ToolError(`Observed element [${elementId}] not found; run tab.observe() again`);
		}
		return el;
	}

	#wrapElement(elPromise: Promise<ElementHandle>, disposeAfterUse: boolean): PendingElement<BrowserElement> {
		const withHandle = async <T>(fn: (el: ElementHandle) => Promise<T>): Promise<T> => {
			const el = await elPromise;
			try {
				return await fn(el);
			} finally {
				if (disposeAfterUse) {
					await el.dispose().catch(() => undefined);
				}
			}
		};

		const elementPromise = (async (): Promise<BrowserElement> => {
			await elPromise;
			const api: BrowserElement = {
				click: opts => withHandle(el => this.#clickHandle(el, opts)),
				dblclick: opts => withHandle(el => this.#clickHandle(el, { ...opts, clickCount: 2 })),
				check: () => withHandle(el => this.#setCheckedHandle(el, true)),
				uncheck: () => withHandle(el => this.#setCheckedHandle(el, false)),
				highlight: () => withHandle(el => this.#highlightHandle(el)),
				type: (text, opts) => withHandle(el => this.#typeHandle(el, text, opts)),
				fill: value => withHandle(el => this.#fillHandle(el, value)),
				press: (key, opts) => withHandle(el => this.#pressHandle(el, key, opts)),
				hover: () => withHandle(el => el.hover()),
				focus: () => withHandle(el => el.focus()),
				select: (...values) => withHandle(el => this.#selectHandle(el, values)),
				uploadFile: (...files) => withHandle(el => this.#uploadHandle(el, files)),
				scrollIntoView: () =>
					withHandle(el =>
						el.evaluate(node => (node as Element).scrollIntoView({ behavior: "instant", block: "center", inline: "center" })),
					),
				boundingBox: () => withHandle(el => el.boundingBox()),
				isVisible: () => withHandle(el => el.isVisible()),
				isHidden: () => withHandle(async el => !(await el.isVisible())),
				text: () => withHandle(el => el.evaluate(node => ((node as HTMLElement).innerText ?? node.textContent ?? ""))),
				html: () => withHandle(el => el.evaluate(node => (node as Element).outerHTML)),
				value: () => withHandle(el => el.evaluate(node => (node as HTMLInputElement).value ?? "")),
				attr: name => withHandle(el => el.evaluate((node, attrName) => (node as Element).getAttribute(attrName), name)),
				styles: props => withHandle(el => this.#readStylesHandle(el, props)),
				isEnabled: () =>
					withHandle(el =>
						el.evaluate(
							node => !(node as HTMLButtonElement).disabled && (node as Element).getAttribute("aria-disabled") !== "true",
						),
					),
				isChecked: () =>
					withHandle(el =>
						el.evaluate(
							node => Boolean((node as HTMLInputElement).checked || (node as Element).getAttribute("aria-checked") === "true"),
						),
					),
				evaluate: (fn, ...args) =>
					withHandle(async el => {
						const compiled = typeof fn === "string" ? compileRunFunction(fn) : fn;
						return (await el.evaluate(compiled as never, ...args)) as never;
					}),
			};
			return api;
		})();

		return pendingElement(elementPromise);
	}

	async #clickHandle(
		el: ElementHandle,
		opts?: { button?: "left" | "right" | "middle"; clickCount?: number; delay?: number },
	): Promise<void> {
		await el.evaluate(node =>
			(node as Element).scrollIntoView({ behavior: "instant", block: "center", inline: "center" }),
		).catch(() => undefined);
		const baseline = this.instance.pid ? snapshotWindowRosterIds(this.instance.pid) : undefined;
		await untilAborted(this.#signal(), () =>
			el.click({
				button: opts?.button ?? "left",
				count: opts?.clickCount ?? 1,
				delay: opts?.delay,
			}),
		);
		if (baseline && this.instance.pid) {
			const overlays = detectNativeOverlaysOverBrowser(this.instance.pid, baseline);
			const notice = formatNativeOverlayNotice(overlays);
			if (notice) this.#lastUserActionNotice = notice;
		}
	}

	async #setCheckedHandle(el: ElementHandle, targetState: boolean): Promise<void> {
		const current = await el.evaluate(
			node => Boolean((node as HTMLInputElement).checked || (node as Element).getAttribute("aria-checked") === "true"),
		);
		if (current !== targetState) {
			await this.#clickHandle(el);
		}
	}

	async #highlightHandle(el: ElementHandle): Promise<void> {
		await el.evaluate(node => {
			const h = node as HTMLElement;
			const prev = h.style.outline;
			h.style.outline = "3px solid #ff2bd6";
			setTimeout(() => {
				h.style.outline = prev;
			}, 1500);
		});
	}

	async #typeHandle(el: ElementHandle, text: string, opts?: { delay?: number }): Promise<void> {
		await el.focus();
		await this.page.keyboard.type(text, { delay: opts?.delay });
	}

	async #fillHandle(el: ElementHandle, value: string): Promise<void> {
		await el.evaluate(node => (node as HTMLElement).focus?.());
		await el.evaluate((node, nextVal: string) => {
			const elNode = node as HTMLInputElement | HTMLTextAreaElement;
			if ("value" in elNode) {
				const proto =
					elNode instanceof HTMLTextAreaElement
						? HTMLTextAreaElement.prototype
						: HTMLInputElement.prototype;
				const desc = Object.getOwnPropertyDescriptor(proto, "value");
				if (desc?.set) desc.set.call(elNode, nextVal);
				else elNode.value = nextVal;
				elNode.dispatchEvent(new Event("input", { bubbles: true }));
				elNode.dispatchEvent(new Event("change", { bubbles: true }));
			} else if ((node as HTMLElement).isContentEditable) {
				(node as HTMLElement).textContent = nextVal;
				(node as HTMLElement).dispatchEvent(new Event("input", { bubbles: true }));
			}
		}, value);
	}

	async #pressHandle(el: ElementHandle, key: string, opts?: { delay?: number }): Promise<void> {
		await el.focus();
		await this.#pressKeyChord(key, opts);
	}

	async #pressKeyChord(chord: string, opts?: { delay?: number }): Promise<void> {
		const { modifiers, key } = splitKeyChord(chord);
		for (const mod of modifiers) {
			await this.page.keyboard.down(mod);
		}
		try {
			await this.page.keyboard.press(key, { delay: opts?.delay });
		} finally {
			for (const mod of [...modifiers].reverse()) {
				await this.page.keyboard.up(mod);
			}
		}
	}

	async #selectHandle(el: ElementHandle, values: readonly unknown[]): Promise<SelectResult> {
		const choices = normalizeSelectOptions(values, { coercePrimitives: true });
		const isMultiple = await el.evaluate(node => Boolean((node as HTMLSelectElement).multiple));
		const result = await el.evaluate(
			(node, normalizedChoices, multi) => {
				const select = node as HTMLSelectElement;
				if (select.tagName !== "SELECT") {
					throw new Error(`Expected <select>, got <${select.tagName.toLowerCase()}>`);
				}
				const options = Array.from(select.options);
				const chosenIndices = new Set<number>();
				for (const choice of normalizedChoices) {
					let matched: HTMLOptionElement | undefined;
					if (choice.kind === "index") {
						matched = options[choice.value];
					} else if (choice.kind === "value") {
						matched = options.find(o => o.value === choice.value);
					} else if (choice.kind === "label") {
						matched = options.find(o => (o.label || o.textContent || "").trim() === choice.value);
					} else {
						matched =
							options.find(o => o.value === choice.value) ??
							options.find(o => (o.label || o.textContent || "").trim() === choice.value);
					}
					if (!matched) {
						throw new Error(`Select option not found: ${JSON.stringify(choice.value)}`);
					}
					chosenIndices.add(matched.index);
					if (!multi) break;
				}
				for (const option of options) {
					option.selected = chosenIndices.has(option.index);
				}
				select.dispatchEvent(new Event("input", { bubbles: true }));
				select.dispatchEvent(new Event("change", { bubbles: true }));
				const selected = options
					.filter(o => o.selected)
					.map(o => ({ value: o.value, label: (o.label || o.textContent || "").trim(), index: o.index }));
				if (multi) return selected;
				return selected[0] ?? null;
			},
			choices,
			isMultiple,
		);
		return result as SelectResult;
	}

	async #uploadHandle(el: ElementHandle, files: readonly string[]): Promise<void> {
		const resolved = files.map(file => resolveToCwd(file, this.#runContext?.session.cwd ?? this.initialCwd));
		await (el as ElementHandle<HTMLInputElement>).uploadFile(...resolved);
	}

	async #readStylesHandle(el: ElementHandle, props?: readonly string[]): Promise<Record<string, string>> {
		return await el.evaluate((node, requested) => {
			const cs = getComputedStyle(node as Element);
			const keys =
				requested && requested.length > 0
					? requested
					: ["display", "visibility", "opacity", "position", "color", "backgroundColor", "fontSize", "fontFamily"];
			const out: Record<string, string> = {};
			for (const key of keys) {
				out[key] = cs.getPropertyValue(key) || (cs as unknown as Record<string, string>)[key] || "";
			}
			return out;
		}, props ?? null);
	}

	async #resolveFrame(selectorOrNameOrUrl: string): Promise<Frame> {
		const frames = this.page.frames();
		for (const f of frames) {
			if (f.name() === selectorOrNameOrUrl || f.url() === selectorOrNameOrUrl || f.url().includes(selectorOrNameOrUrl)) {
				return f;
			}
		}
		const el = await this.page.$(normalizeSelector(selectorOrNameOrUrl)).catch(() => null);
		if (el) {
			try {
				const frame = await el.contentFrame();
				if (frame) return frame;
			} finally {
				await el.dispose().catch(() => undefined);
			}
		}
		throw new ToolError(`Frame not found: ${JSON.stringify(selectorOrNameOrUrl)}`);
	}

	#createFrameApi(selector: string): FrameApi {
		const withFrame = async <T>(fn: (frame: Frame) => Promise<T>): Promise<T> => {
			const frame = await this.#resolveFrame(selector);
			return await fn(frame);
		};
		return {
			click: (sel, opts) =>
				withFrame(async f => {
					const el = await this.#resolveInScope(f, sel);
					try {
						await this.#clickHandle(el, opts as never);
					} finally {
						await el.dispose().catch(() => undefined);
					}
				}),
			fill: (sel, val) =>
				withFrame(async f => {
					const el = await this.#resolveInScope(f, sel);
					try {
						await this.#fillHandle(el, val);
					} finally {
						await el.dispose().catch(() => undefined);
					}
				}),
			type: (sel, text, opts) =>
				withFrame(async f => {
					const el = await this.#resolveInScope(f, sel);
					try {
						await this.#typeHandle(el, text, opts);
					} finally {
						await el.dispose().catch(() => undefined);
					}
				}),
			press: (keyOrSelector, keyOrOpts, opts) =>
				withFrame(async f => {
					const parsed = pressArgs(keyOrSelector, keyOrOpts as never);
					if (parsed.opts?.selector) {
						const el = await this.#resolveInScope(f, String(parsed.opts.selector));
						try {
							await this.#pressHandle(el, parsed.key, opts as never);
						} finally {
							await el.dispose().catch(() => undefined);
						}
					} else {
						await this.#pressKeyChord(parsed.key, parsed.opts as never);
					}
				}),
			text: sel =>
				withFrame(async f => {
					if (!sel) return await f.evaluate(() => document.body?.innerText ?? document.documentElement?.textContent ?? "");
					const el = await this.#resolveInScope(f, sel);
					try {
						return await el.evaluate(n => (n as HTMLElement).innerText ?? n.textContent ?? "");
					} finally {
						await el.dispose().catch(() => undefined);
					}
				}),
			html: sel =>
				withFrame(async f => {
					if (!sel) return await f.content();
					const el = await this.#resolveInScope(f, sel);
					try {
						return await el.evaluate(n => (n as Element).outerHTML);
					} finally {
						await el.dispose().catch(() => undefined);
					}
				}),
			value: sel =>
				withFrame(async f => {
					const el = await this.#resolveInScope(f, sel);
					try {
						return await el.evaluate(n => (n as HTMLInputElement).value ?? "");
					} finally {
						await el.dispose().catch(() => undefined);
					}
				}),
			attr: (sel, name) =>
				withFrame(async f => {
					const el = await this.#resolveInScope(f, sel);
					try {
						return await el.evaluate((n, k) => (n as Element).getAttribute(k), name);
					} finally {
						await el.dispose().catch(() => undefined);
					}
				}),
			count: sel =>
				withFrame(async f => {
					const list = await this.#resolveAllInScope(f, sel);
					await Promise.all(list.map(h => h.dispose().catch(() => undefined)));
					return list.length;
				}),
			isVisible: sel =>
				withFrame(async f => {
					const el = await f.$(normalizeSelector(sel));
					if (!el) return false;
					try {
						return await el.isVisible();
					} finally {
						await el.dispose().catch(() => undefined);
					}
				}),
			ariaSnapshot: (selOrOpts, maybeOpts) =>
				withFrame(async f => {
					const { selector: sel, opts } = optionalSelectorArgs(selOrOpts, maybeOpts);
					const root = typeof sel === "string" ? await this.#resolveInScope(f, sel) : null;
					try {
						return await captureAriaSnapshot(f, root, opts);
					} finally {
						if (root) await root.dispose().catch(() => undefined);
					}
				}),
			evaluate: (fn, ...args) =>
				withFrame(async f => {
					const compiled = typeof fn === "string" ? compileRunFunction(fn) : fn;
					return (await f.evaluate(compiled as never, ...args)) as never;
				}),
			waitFor: (sel, opts) => this.#waitForInScope(withFrame, sel, opts),
			waitForSelector: (sel, opts) => this.#waitForInScope(withFrame, sel, opts),
			screenshot: async (opts = {}) => {
				validateScreenshotOptions(opts);
				const ctx = this.#requireContext();
				const frame = await this.#resolveFrame(selector);
				const frameEl = await frame.frameElement();
				if (!frameEl) throw new ToolError(`Frame ${JSON.stringify(selector)} has no host element to screenshot`);
				try {
					const bytes = await frameEl.screenshot({ type: opts.format ?? "png" });
					const scale = await this.page.evaluate(() => window.devicePixelRatio || 1).catch(() => 1);
					const dest = await emitScreenshot(
						{
							bytes,
							mimeType: opts.format === "jpeg" ? "image/jpeg" : opts.format === "webp" ? "image/webp" : "image/png",
							area: "element",
							scale,
							inFrame: true,
							silent: opts.silent,
							path: opts.path ? resolveToCwd(opts.path, ctx.session.cwd) : undefined,
						},
						{
							session: ctx.session,
							output: ctx.output,
							screenshots: ctx.screenshots,
							pointer: this.#pointer,
						},
						ctx.signal,
					);
					const latest = ctx.screenshots.at(-1);
					return {
						path: dest,
						...(latest?.width !== undefined ? { width: latest.width } : {}),
						...(latest?.height !== undefined ? { height: latest.height } : {}),
					};
				} finally {
					await frameEl.dispose().catch(() => undefined);
				}
			},
		};
	}

	async #waitForInScope(
		withFrame: <T>(fn: (frame: Frame) => Promise<T>) => Promise<T>,
		selector: string,
		opts?: { visible?: boolean; hidden?: boolean; timeout?: number },
	): Promise<boolean> {
		assertSupportedSelector(selector);
		const timeout = resolveWaitTimeout(this.#remainingMs(), opts?.timeout);
		return await withFrame(async f => {
			const ariaRef = parseAriaRefSelector(selector);
			if (ariaRef) {
				const deadline = Date.now() + timeout;
				for (;;) {
					const el = await resolveAriaRefHandle(f, ariaRef);
					if (opts?.hidden) {
						if (!el) return true;
						await el.dispose().catch(() => undefined);
					} else if (el) {
						await el.dispose().catch(() => undefined);
						return true;
					}
					if (Date.now() >= deadline) throw new ToolError(`Timed out waiting for ${selector}`);
					await Bun.sleep(100);
				}
			}
			const handle = await untilAborted(this.#signal(), () =>
				f.waitForSelector(normalizeSelector(selector), {
					visible: opts?.visible,
					hidden: opts?.hidden,
					timeout,
				}),
			);
			if (handle) await handle.dispose().catch(() => undefined);
			return handle !== null || Boolean(opts?.hidden);
		});
	}

	/** Build the `tab` facade exposed to `tab.run()` and `executeTabCall()`. */
	createTabFacade(): Record<string, unknown> {
		const self = this;
		const withSelector = async <T>(
			selector: string,
			fn: (el: ElementHandle) => Promise<T>,
			opts?: { waitMs?: number },
		): Promise<T> => {
			const el = await self.#resolveInScope(self.page, selector, opts);
			try {
				return await fn(el);
			} finally {
				await el.dispose().catch(() => undefined);
			}
		};

		const tab: Record<string, unknown> = {
			name: self.name,
			url: async () => self.page.url(),
			title: async () => await self.page.title(),
			goto: async (
				url: string,
				opts?: {
					waitUntil?: "load" | "domcontentloaded" | "networkidle0" | "networkidle2";
					timeout?: number;
					referer?: string;
				},
			) => await self.#gotoInternal(url, opts),
			back: async (opts?: { waitUntil?: "load" | "domcontentloaded" | "networkidle0" | "networkidle2"; timeout?: number }) => {
				const timeout = resolveWaitTimeout(self.#remainingMs(), opts?.timeout);
				await untilAborted(self.#signal(), () => self.page.goBack({ waitUntil: opts?.waitUntil ?? "load", timeout }));
				return { url: self.page.url(), title: await self.page.title().catch(() => "") };
			},
			forward: async (opts?: { waitUntil?: "load" | "domcontentloaded" | "networkidle0" | "networkidle2"; timeout?: number }) => {
				const timeout = resolveWaitTimeout(self.#remainingMs(), opts?.timeout);
				await untilAborted(self.#signal(), () => self.page.goForward({ waitUntil: opts?.waitUntil ?? "load", timeout }));
				return { url: self.page.url(), title: await self.page.title().catch(() => "") };
			},
			reload: async (opts?: { waitUntil?: "load" | "domcontentloaded" | "networkidle0" | "networkidle2"; timeout?: number }) => {
				const timeout = resolveWaitTimeout(self.#remainingMs(), opts?.timeout);
				await untilAborted(self.#signal(), () => self.page.reload({ waitUntil: opts?.waitUntil ?? "load", timeout }));
				return { url: self.page.url(), title: await self.page.title().catch(() => "") };
			},
			pushState: async (url: string, state?: unknown) => {
				await self.page.evaluate((nextUrl: string, nextState: unknown) => {
					history.pushState(nextState ?? null, "", nextUrl);
				}, url, state);
				return self.page.url();
			},
			frames: async () =>
				self.page.frames().map(frame => ({
					name: frame.name(),
					url: frame.url(),
					isMain: frame === self.page.mainFrame(),
				})),
			frame: (selector: string) => self.#createFrameApi(selector),
			id: (elementId: number) => self.#wrapElement(self.#resolveObservedElement(elementId), true),
			ref: (refId: string) =>
				self.#wrapElement(
					(async () => {
						const el = await resolveAriaRefHandle(self.page, refId);
						if (!el) throw new ToolError(`ARIA ref ${JSON.stringify(refId)} not found; run tab.ariaSnapshot() again`);
						return el;
					})(),
					true,
				),
			observe: async (opts?: { selector?: string; visibleOnly?: boolean }) => {
				const realm = self.page.mainFrame().isolatedRealm();
				const observation = (await realm.evaluate((options: { selector?: string; visibleOnly?: boolean } | null) => {
					const g = globalThis as unknown as {
						__ompObserveMap?: Map<number, Element>;
						document: Document;
						window: Window;
					};
					const map = new Map<number, Element>();
					g.__ompObserveMap = map;
					const scope: ParentNode = options?.selector
						? document.querySelector(options.selector) ?? document
						: document;
					const selector =
						'a[href],button,input:not([type="hidden"]),select,textarea,summary,[role="button"],[role="link"],[role="textbox"],[role="combobox"],[role="listbox"],[role="checkbox"],[role="radio"],[role="tab"],[role="menuitem"],[role="menuitemcheckbox"],[role="menuitemradio"],[role="slider"],[role="switch"],[role="searchbox"],[role="spinbutton"],[tabindex]:not([tabindex="-1"]),[contenteditable=""],[contenteditable="true"]';
					const norm = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();
					const implicitRole = (el: Element): string => {
						const tag = el.tagName.toLowerCase();
						if (tag === "a") return "link";
						if (tag === "button") return "button";
						if (tag === "select") return (el as HTMLSelectElement).multiple ? "listbox" : "combobox";
						if (tag === "textarea") return "textbox";
						if (tag === "summary") return "button";
						if (tag === "input") {
							const t = ((el as HTMLInputElement).type || "text").toLowerCase();
							if (t === "checkbox") return "checkbox";
							if (t === "radio") return "radio";
							if (t === "submit" || t === "button" || t === "reset") return "button";
							if (t === "search") return "searchbox";
							if (t === "range") return "slider";
							if (t === "number") return "spinbutton";
							return "textbox";
						}
						return "generic";
					};
					const nameOf = (el: Element): string | undefined => {
						const ariaLabel = norm(el.getAttribute("aria-label"));
						if (ariaLabel) return ariaLabel;
						const labelledBy = el.getAttribute("aria-labelledby");
						if (labelledBy) {
							const txt = norm(
								labelledBy
									.split(/\s+/)
									.map(id => document.getElementById(id)?.textContent ?? "")
									.join(" "),
							);
							if (txt) return txt;
						}
						if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) {
							if (el.id) {
								const lbl = document.querySelector(`label[for=${JSON.stringify(el.id)}]`);
								if (lbl && norm(lbl.textContent)) return norm(lbl.textContent);
							}
							const parentLbl = el.closest("label");
							if (parentLbl && norm(parentLbl.textContent)) return norm(parentLbl.textContent);
							if (el instanceof HTMLInputElement && (el.type === "submit" || el.type === "button" || el.type === "reset")) {
								return norm(el.value) || undefined;
							}
							return norm(el.getAttribute("placeholder") ?? el.getAttribute("title")) || undefined;
						}
						return norm(el.textContent) || norm(el.getAttribute("title") ?? el.getAttribute("alt")) || undefined;
					};
					const visibleOnly = options?.visibleOnly !== false;
					const elements: ObservationEntry[] = [];
					let nextId = 1;
					for (const el of scope.querySelectorAll(selector)) {
						if (visibleOnly) {
							const style = getComputedStyle(el);
							if (style.display === "none" || style.visibility === "hidden") continue;
							const rect = el.getBoundingClientRect();
							if (rect.width <= 0 || rect.height <= 0) continue;
							if (el.closest('[aria-hidden="true"]')) continue;
						}
						const id = nextId++;
						map.set(id, el);
						const role = el.getAttribute("role")?.trim().split(/\s+/)[0]?.toLowerCase() || implicitRole(el);
						const name = nameOf(el);
						const states: string[] = [];
						if ((el as HTMLButtonElement).disabled || el.getAttribute("aria-disabled") === "true") states.push("disabled");
						if ((el as HTMLInputElement).checked || el.getAttribute("aria-checked") === "true") states.push("checked");
						if (el.getAttribute("aria-expanded") === "true") states.push("expanded");
						if (el.getAttribute("aria-selected") === "true") states.push("selected");
						if ((el as HTMLInputElement).required || el.getAttribute("aria-required") === "true") states.push("required");
						if ((el as HTMLInputElement).readOnly) states.push("readonly");
						if (document.activeElement === el) states.push("focused");
						let value: string | number | undefined;
						if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) {
							if (el.type !== "password" && el.value !== "") value = el.value;
						}
						const keyshortcuts = norm(el.getAttribute("aria-keyshortcuts")) || undefined;
						elements.push({
							id,
							role,
							...(name !== undefined ? { name } : {}),
							...(value !== undefined ? { value } : {}),
							...(keyshortcuts !== undefined ? { keyshortcuts } : {}),
							states,
						});
					}
					return {
						url: location.href,
						title: document.title || undefined,
						viewport: {
							width: window.innerWidth,
							height: window.innerHeight,
							deviceScaleFactor: window.devicePixelRatio || 1,
						},
						scroll: {
							x: window.scrollX,
							y: window.scrollY,
							width: window.innerWidth,
							height: window.innerHeight,
							scrollWidth: document.documentElement.scrollWidth,
							scrollHeight: document.documentElement.scrollHeight,
						},
						elements,
					};
				}, opts ?? null)) as Observation;
				return observation;
			},
			ariaSnapshot: async (selectorOrOpts?: string | AriaSnapshotOptions, maybeOpts?: AriaSnapshotOptions) => {
				const { selector, opts } = optionalSelectorArgs(selectorOrOpts, maybeOpts);
				const root = typeof selector === "string" ? await self.#resolveInScope(self.page, selector) : null;
				try {
					const snapshot = await captureAriaSnapshot(self.page, root, opts);
					if (opts?.diff) {
						const key = ariaSnapshotBaselineKey(typeof selector === "string" ? selector : undefined, opts);
						return diffAriaSnapshot(self.#ariaBaselines, key, self.page.url(), snapshot);
					}
					return snapshot;
				} finally {
					if (root) await root.dispose().catch(() => undefined);
				}
			},
			a11y: async (opts?: BrowserA11yOptions) => {
				const result = await runA11yAudit(self.page, opts);
				if (self.#runContext) {
					self.#runContext.output.push({ type: "text", text: formatA11ySummary(result) });
				}
				return result;
			},
			screenshot: async (opts: ScreenshotOptions = {}) => {
				validateScreenshotOptions(opts);
				const ctx = self.#requireContext();
				const format = opts.format ?? "png";
				let cleanupAnnotations: (() => Promise<void>) | undefined;
				let legendText: string | undefined;
				if (opts.annotate) {
					const targets = await self.page.mainFrame().isolatedRealm().evaluate(() => {
						const selector = 'a[href],button,input:not([type="hidden"]),select,textarea,[role="button"],[role="link"]';
						const out: Array<{ id: number; role: string; name?: string; x: number; y: number; width: number; height: number }> = [];
						let id = 1;
						for (const el of document.querySelectorAll(selector)) {
							const rect = el.getBoundingClientRect();
							if (rect.width <= 0 || rect.height <= 0) continue;
							out.push({
								id: id++,
								role: el.getAttribute("role") || el.tagName.toLowerCase(),
								name: (el.getAttribute("aria-label") || el.textContent || "").trim().slice(0, 60) || undefined,
								x: rect.left + window.scrollX,
								y: rect.top + window.scrollY,
								width: rect.width,
								height: rect.height,
							});
						}
						return out;
					});
					if (targets.length > 0) {
						cleanupAnnotations = await installScreenshotAnnotations(self.page, targets, ctx.signal);
						legendText = formatScreenshotLegend(targets);
					}
				}
				try {
					const scopeKey = screenshotScope(opts);
					const bytes = await captureScreenshotBuffer(
						self.page,
						opts,
						ctx.signal,
						sel => self.#resolveInScope(self.page, sel),
						format,
					);
					if (opts.ifChanged) {
						const threshold = screenshotThreshold(opts.threshold);
						const prev = self.#screenshotHistory.get(scopeKey);
						const pngBytes =
							format === "png"
								? bytes
								: await captureScreenshotBuffer(
										self.page,
										{ ...opts, format: "png" },
										ctx.signal,
										sel => self.#resolveInScope(self.page, sel),
										"png",
									);
						const ratio = prev ? pngPixelChangeRatio(prev.png, pngBytes) : 1;
						const changed = !prev || ratio > threshold;
						const revision = (prev?.revision ?? 0) + (changed ? 1 : 0);
						if (!changed) {
							return { changed: false, revision, pixelChangeRatio: ratio };
						}
						self.#screenshotHistory.set(scopeKey, { png: pngBytes, revision });
					}
					const scale = await self.page.evaluate(() => window.devicePixelRatio || 1).catch(() => 1);
					const dest = await emitScreenshot(
						{
							bytes,
							mimeType: format === "jpeg" ? "image/jpeg" : format === "webp" ? "image/webp" : "image/png",
							area: screenshotArea(opts),
							scale,
							silent: opts.silent,
							path: opts.path ? resolveToCwd(opts.path, ctx.session.cwd) : undefined,
							notes: legendText ? [legendText] : undefined,
						},
						{
							session: ctx.session,
							output: ctx.output,
							screenshots: ctx.screenshots,
							pointer: self.#pointer,
						},
						ctx.signal,
					);
					const latest = ctx.screenshots.at(-1);
					return {
						path: dest,
						...(latest?.width !== undefined ? { width: latest.width } : {}),
						...(latest?.height !== undefined ? { height: latest.height } : {}),
					};
				} finally {
					await cleanupAnnotations?.();
				}
			},
			diffScreenshot: async (baselinePath: string, opts: DiffScreenshotOptions = {}) => {
				const ctx = self.#requireContext();
				return await emitScreenshotDiff(
					baselinePath,
					opts,
					{
						session: ctx.session,
						output: ctx.output,
						screenshots: ctx.screenshots,
						signal: ctx.signal,
					},
					() =>
						captureScreenshotBuffer(
							self.page,
							{ format: "png" },
							ctx.signal,
							sel => self.#resolveInScope(self.page, sel),
							"png",
						),
				);
			},
			pdf: async (opts: PdfOptions = {}) => {
				const ctx = self.#requireContext();
				const dest = opts.path
					? resolveToCwd(opts.path, ctx.session.cwd)
					: path.join(os.tmpdir(), `omp-browser-${Snowflake.next()}.pdf`);
				const bytes = await untilAborted(ctx.signal, () =>
					self.page.pdf({
						format: opts.format,
						landscape: opts.landscape,
						scale: opts.scale,
						printBackground: opts.printBackground,
						margin: opts.margin,
						pageRanges: opts.pageRanges,
					}),
				);
				await Bun.write(dest, bytes);
				return { path: dest, bytes: bytes.length };
			},
			extract: async (formatOrOpts?: ReadableFormat | ReadableExtractOptions, maybeOpts?: ReadableExtractOptions) => {
				const format: ReadableFormat = typeof formatOrOpts === "string" ? formatOrOpts : "markdown";
				const opts: ReadableExtractOptions = typeof formatOrOpts === "object" && formatOrOpts !== null ? formatOrOpts : (maybeOpts ?? {});
				const html = await self.page.content();
				return await extractReadableFromHtml(html, self.page.url(), format, opts);
			},
			click: async (selector: string, opts?: Parameters<BrowserElement["click"]>[0]) =>
				await withSelector(selector, el => self.#clickHandle(el, opts)),
			dblclick: async (selector: string, opts?: Parameters<BrowserElement["dblclick"]>[0]) =>
				await withSelector(selector, el => self.#clickHandle(el, { ...opts, clickCount: 2 })),
			hover: async (selector: string) => await withSelector(selector, el => el.hover()),
			focus: async (selector: string) => await withSelector(selector, el => el.focus()),
			check: async (selector: string) => await withSelector(selector, el => self.#setCheckedHandle(el, true)),
			uncheck: async (selector: string) => await withSelector(selector, el => self.#setCheckedHandle(el, false)),
			highlight: async (selector: string) => await withSelector(selector, el => self.#highlightHandle(el)),
			type: async (selector: string, text: string, opts?: { delay?: number }) =>
				await withSelector(selector, el => self.#typeHandle(el, text, opts)),
			fill: async (selector: string, value: string) =>
				await withSelector(selector, el => self.#fillHandle(el, value)),
			press: async (keyOrSelector: string, keyOrOpts?: string | Record<string, unknown>, opts?: Record<string, unknown>) => {
				const parsed = pressArgs(keyOrSelector, keyOrOpts as never);
				if (parsed.opts?.selector) {
					await withSelector(String(parsed.opts.selector), el => self.#pressHandle(el, parsed.key, opts as never));
				} else {
					await self.#pressKeyChord(parsed.key, parsed.opts as never);
				}
			},
			keyDown: async (key: string) => await self.page.keyboard.down(key as KeyInput),
			keyUp: async (key: string) => await self.page.keyboard.up(key as KeyInput),
			mouseMove: async (x: number | PointerPoint, y?: number, opts?: { css?: boolean; steps?: number }) => {
				const point = typeof x === "object" ? x : { x, y: y ?? 0, css: opts?.css };
				const vp = await self.page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight })).catch(() => undefined);
				const pos = self.#pointer.toViewport(point, vp);
				await self.page.mouse.move(pos.x, pos.y, { steps: opts?.steps });
			},
			mouseDown: async (opts?: { button?: "left" | "right" | "middle" }) =>
				await self.page.mouse.down({ button: opts?.button ?? "left" }),
			mouseUp: async (opts?: { button?: "left" | "right" | "middle" }) =>
				await self.page.mouse.up({ button: opts?.button ?? "left" }),
			clickAt: async (x: number | PointerPoint, y?: number, opts?: { css?: boolean; button?: "left" | "right" | "middle"; clickCount?: number }) => {
				const point = typeof x === "object" ? x : { x, y: y ?? 0, css: opts?.css };
				const vp = await self.page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight })).catch(() => undefined);
				const pos = self.#pointer.toViewport(point, vp);
				await self.page.mouse.click(pos.x, pos.y, {
					button: opts?.button ?? "left",
					count: opts?.clickCount ?? 1,
				});
			},
			wheel: async (dx: number, dy = 0) => {
				const { deltaX, deltaY } = scrollDeltas("tab.wheel()", dx, dy);
				await self.page.mouse.wheel({ deltaX, deltaY });
			},
			scroll: async (dxArg: unknown, dyArg?: unknown, scrollOpts?: { selector?: string }) => {
				const { dx, dy, opts } = scrollArgs(dxArg, dyArg, scrollOpts);
				if (opts?.selector) {
					await withSelector(opts.selector, el =>
						el.evaluate((node, x, y) => (node as Element).scrollBy(x, y), dx, dy),
					);
				} else {
					await self.page.evaluate((x, y) => window.scrollBy(x, y), dx, dy);
				}
			},
			drag: async (from: string | PointerPoint, to: string | PointerPoint, opts?: { steps?: number }) => {
				const resolvePoint = async (target: string | PointerPoint): Promise<{ x: number; y: number }> => {
					if (typeof target === "string") {
						return await withSelector(target, async el => {
							const box = await el.boundingBox();
							if (!box) throw new ToolError(`Element ${JSON.stringify(target)} has no bounding box`);
							return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
						});
					}
					const vp = await self.page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight })).catch(() => undefined);
					return self.#pointer.toViewport(target, vp);
				};
				const start = await resolvePoint(from);
				const end = await resolvePoint(to);
				await self.page.mouse.move(start.x, start.y);
				await self.page.mouse.down();
				await self.page.mouse.move(end.x, end.y, { steps: opts?.steps ?? 10 });
				await self.page.mouse.up();
			},
			scrollIntoView: async (selector: string) =>
				await withSelector(selector, el =>
					el.evaluate(node => (node as Element).scrollIntoView({ behavior: "instant", block: "center", inline: "center" })),
				),
			select: async (selector: string, ...values: SelectOptionInput[]) =>
				await withSelector(selector, el => self.#selectHandle(el, values)),
			form: async (fields: Record<string, string>) => {
				for (const [selector, value] of Object.entries(fields)) {
					await withSelector(selector, el => self.#fillHandle(el, value));
				}
			},
			uploadFile: async (selector: string, ...files: string[]) =>
				await withSelector(selector, el => self.#uploadHandle(el, files)),
			text: async (selector?: string) => {
				if (!selector) {
					return await self.page.evaluate(() => document.body?.innerText ?? document.documentElement?.textContent ?? "");
				}
				return await withSelector(selector, el => el.evaluate(n => (n as HTMLElement).innerText ?? n.textContent ?? ""));
			},
			html: async (selector?: string) => {
				if (!selector) return await self.page.content();
				return await withSelector(selector, el => el.evaluate(n => (n as Element).outerHTML));
			},
			value: async (selector: string) =>
				await withSelector(selector, el => el.evaluate(n => (n as HTMLInputElement).value ?? "")),
			attr: async (selector: string, name: string) =>
				await withSelector(selector, el => el.evaluate((n, k) => (n as Element).getAttribute(k), name)),
			count: async (selector: string) => {
				const list = await self.#resolveAllInScope(self.page, selector);
				await Promise.all(list.map(h => h.dispose().catch(() => undefined)));
				return list.length;
			},
			box: async (selector: string) => await withSelector(selector, el => el.boundingBox()),
			styles: async (selector: string, props?: string[]) =>
				await withSelector(selector, el => self.#readStylesHandle(el, props)),
			isVisible: async (selector: string) => {
				assertSupportedSelector(selector);
				const ariaRef = parseAriaRefSelector(selector);
				const el = ariaRef
					? await resolveAriaRefHandle(self.page, ariaRef)
					: await self.page.$(normalizeSelector(selector));
				if (!el) return false;
				try {
					return await el.isVisible();
				} finally {
					await el.dispose().catch(() => undefined);
				}
			},
			isEnabled: async (selector: string) =>
				await withSelector(selector, el =>
					el.evaluate(n => !(n as HTMLButtonElement).disabled && (n as Element).getAttribute("aria-disabled") !== "true"),
				),
			isChecked: async (selector: string) =>
				await withSelector(selector, el =>
					el.evaluate(n => Boolean((n as HTMLInputElement).checked || (n as Element).getAttribute("aria-checked") === "true")),
				),
			waitFor: async (selector: string, opts?: { visible?: boolean; hidden?: boolean; timeout?: number }) => {
				assertSupportedSelector(selector);
				const timeout = resolveWaitTimeout(self.#remainingMs(), opts?.timeout);
				const ariaRef = parseAriaRefSelector(selector);
				if (ariaRef) {
					const deadline = Date.now() + timeout;
					for (;;) {
						const el = await resolveAriaRefHandle(self.page, ariaRef);
						if (opts?.hidden) {
							if (!el) return null;
							await el.dispose().catch(() => undefined);
						} else if (el) {
							return el;
						}
						if (Date.now() >= deadline) throw new ToolError(`Timed out waiting for ${selector}`);
						await Bun.sleep(100);
					}
				}
				return await untilAborted(self.#signal(), () =>
					self.page.waitForSelector(normalizeSelector(selector), {
						visible: opts?.visible,
						hidden: opts?.hidden,
						timeout,
					}),
				);
			},
			waitForSelector: async (selector: string, opts?: { visible?: boolean; hidden?: boolean; timeout?: number }) =>
				await (tab.waitFor as (s: string, o?: unknown) => Promise<unknown>)(selector, opts),
			waitForUrl: async (pattern: string | RegExp, opts?: { timeout?: number }) => {
				const timeout = resolveWaitTimeout(self.#remainingMs(), opts?.timeout);
				const deadline = Date.now() + timeout;
				for (;;) {
					throwIfAborted(self.#signal());
					const current = self.page.url();
					if (matchPattern(pattern, current)) return current;
					if (Date.now() >= deadline) throw new ToolError(`Timed out waiting for URL matching ${String(pattern)}`);
					await Bun.sleep(100);
				}
			},
			waitForText: async (text: string | RegExp, opts?: { selector?: string; timeout?: number }) => {
				const timeout = resolveWaitTimeout(self.#remainingMs(), opts?.timeout);
				const deadline = Date.now() + timeout;
				for (;;) {
					throwIfAborted(self.#signal());
					const content = await (tab.text as (s?: string) => Promise<string>)(opts?.selector).catch(() => "");
					if (text instanceof RegExp) {
						text.lastIndex = 0;
						if (text.test(content)) return true;
					} else if (content.includes(text)) {
						return true;
					}
					if (Date.now() >= deadline) throw new ToolError(`Timed out waiting for text ${String(text)}`);
					await Bun.sleep(100);
				}
			},
			waitForNavigation: async (opts?: { waitUntil?: "load" | "domcontentloaded" | "networkidle0" | "networkidle2"; timeout?: number }) => {
				const timeout = resolveWaitTimeout(self.#remainingMs(), opts?.timeout);
				const res = await untilAborted(self.#signal(), () =>
					self.page.waitForNavigation({ waitUntil: opts?.waitUntil ?? "load", timeout }),
				);
				return { url: self.page.url(), status: res?.status() ?? null };
			},
			waitForResponse: async (pattern: string | RegExp, opts?: { timeout?: number }) => {
				const timeout = resolveWaitTimeout(self.#remainingMs(), opts?.timeout);
				const res = await untilAborted(self.#signal(), () =>
					self.page.waitForResponse(r => matchPattern(pattern, r.url()), { timeout }),
				);
				return { url: res.url(), status: res.status(), ok: res.ok() };
			},
			waitForDownload: async (opts?: { timeout?: number }) => {
				for (const entry of self.#downloads.values()) {
					if (entry.state === "completed") return { ...entry };
				}
				const timeout = resolveWaitTimeout(self.#remainingMs(), opts?.timeout);
				return await untilAborted(
					self.#signal(),
					() =>
						new Promise<DownloadEntry>((resolve, reject) => {
							const timer = setTimeout(() => {
								const idx = self.#downloadWaiters.indexOf(waiter);
								if (idx !== -1) self.#downloadWaiters.splice(idx, 1);
								reject(new ToolError(`Timed out after ${timeout}ms waiting for download`));
							}, timeout);
							timer.unref?.();
							const waiter = {
								resolve: (entry: DownloadEntry) => {
									clearTimeout(timer);
									resolve(entry);
								},
								reject: (err: Error) => {
									clearTimeout(timer);
									reject(err);
								},
							};
							self.#downloadWaiters.push(waiter);
						}),
				);
			},
			downloads: async () => [...self.#downloads.values()],
			fetchFile: async (url: string, opts?: { path?: string }) => {
				const ctx = self.#requireContext();
				const result = await self.page.evaluate(async (targetUrl: string) => {
					const res = await fetch(targetUrl);
					const buf = new Uint8Array(await res.arrayBuffer());
					return {
						status: res.status,
						contentType: res.headers.get("content-type") ?? "application/octet-stream",
						bytes: Array.from(buf),
					};
				}, url);
				const data = new Uint8Array(result.bytes);
				const dest = opts?.path
					? resolveToCwd(opts.path, ctx.session.cwd)
					: path.join(self.#downloadsPath, `fetch-${Snowflake.next()}`);
				await fsPromises.mkdir(path.dirname(dest), { recursive: true });
				await Bun.write(dest, data);
				return { path: dest, status: result.status, contentType: result.contentType, bytes: data.length };
			},
			evaluate: async (fn: string | ((...args: unknown[]) => unknown), ...args: unknown[]) => {
				const compiled = typeof fn === "string" ? compileRunFunction(fn) : fn;
				return await self.page.evaluate(compiled as never, ...args);
			},
			dialog: async () => {
				if (!self.#pendingDialog) return null;
				return {
					type: self.#pendingDialog.type(),
					message: self.#pendingDialog.message(),
					defaultValue: self.#pendingDialog.defaultValue(),
				};
			},
			handleDialog: async (accept = true, promptText?: string) => {
				const dlg = self.#pendingDialog;
				if (!dlg) throw new ToolError("No pending JavaScript dialog");
				self.#pendingDialog = undefined;
				if (accept) await dlg.accept(promptText);
				else await dlg.dismiss();
				const last = self.#dialogHistory.at(-1);
				if (last) last.handled = true;
			},
			setDialogs: async (mode: "accept" | "dismiss" | null) => {
				self.#dialogsMode = mode ?? undefined;
			},
			pageDialogs: async () => [...self.#dialogHistory],
			emulate: async (opts: Record<string, unknown>) => {
				if (typeof opts.device === "string") {
					const devices = getKnownDevices();
					const device = devices?.[opts.device as keyof typeof devices];
					if (!device) throw new ToolError(`Unknown device ${JSON.stringify(opts.device)}`);
					await self.page.emulate(device);
					self.#pointer.resized(device.viewport);
				}
				if (opts.viewport !== undefined) {
					const vp = parseEmulationViewport(opts.viewport);
					const nextVp: Viewport = {
						width: vp.width,
						height: vp.height,
						deviceScaleFactor: vp.scale ?? 1,
						isMobile: vp.isMobile ?? false,
						hasTouch: vp.hasTouch ?? false,
					};
					await self.page.setViewport(nextVp);
					self.#pointer.resized(nextVp);
				}
				if (typeof opts.userAgent === "string") {
					await self.page.setUserAgent(opts.userAgent);
				}
				if (typeof opts.timezone === "string") {
					await self.page.emulateTimezone(opts.timezone);
				}
				if (isRecord(opts.geolocation) && typeof opts.geolocation.latitude === "number" && typeof opts.geolocation.longitude === "number") {
					await self.page.setGeolocation({
						latitude: opts.geolocation.latitude,
						longitude: opts.geolocation.longitude,
						accuracy: typeof opts.geolocation.accuracy === "number" ? opts.geolocation.accuracy : undefined,
					});
				}
				if (isRecord(opts.headers)) {
					await self.page.setExtraHTTPHeaders(opts.headers as Record<string, string>);
				}
				if (typeof opts.offline === "boolean") {
					await self.page.setOfflineMode(opts.offline);
				}
				if (typeof opts.colorScheme === "string") {
					await self.page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: opts.colorScheme }]);
				}
			},
			devices: async () => Object.keys(getKnownDevices() ?? {}),
			clipboardRead: async () => await self.page.evaluate(() => navigator.clipboard.readText()),
			clipboardWrite: async (text: string) => await self.page.evaluate((t: string) => navigator.clipboard.writeText(t), text),
			clipboardCopy: async () => {
				await self.#pressKeyChord(process.platform === "darwin" ? "Meta+c" : "Control+c");
			},
			clipboardPaste: async () => {
				await self.#pressKeyChord(process.platform === "darwin" ? "Meta+v" : "Control+v");
			},
			cookies: async (...urls: string[]) => await self.page.cookies(...urls),
			setCookies: async (...cookies: CookieParam[]) => await self.page.setCookie(...cookies),
			clearCookies: async () => {
				const client = await self.#getCdpSession();
				if (client) await client.send("Network.clearBrowserCookies").catch(() => undefined);
			},
			storage: async (kind: "local" | "session" = "local", keys?: string[]) =>
				await self.page.evaluate(
					(k: string, filterKeys: string[] | null) => {
						const store = k === "session" ? sessionStorage : localStorage;
						const out: Record<string, string | null> = {};
						const list = filterKeys ?? Object.keys(store);
						for (const key of list) out[key] = store.getItem(key);
						return out;
					},
					kind,
					keys ?? null,
				),
			setStorage: async (kind: "local" | "session", entries: Record<string, string>) =>
				await self.page.evaluate(
					(k: string, map: Record<string, string>) => {
						const store = k === "session" ? sessionStorage : localStorage;
						for (const [key, val] of Object.entries(map)) store.setItem(key, String(val));
					},
					kind,
					entries,
				),
			clearStorage: async (kind: "local" | "session" | "all" = "local") =>
				await self.page.evaluate((k: string) => {
					if (k === "local" || k === "all") localStorage.clear();
					if (k === "session" || k === "all") sessionStorage.clear();
				}, kind),
			saveState: async (filePath?: string) => {
				const state = {
					url: self.page.url(),
					cookies: await self.page.cookies(),
					localStorage: await (tab.storage as (k: string) => Promise<Record<string, string | null>>)("local"),
					sessionStorage: await (tab.storage as (k: string) => Promise<Record<string, string | null>>)("session"),
				};
				if (filePath) {
					const dest = resolveToCwd(filePath, self.#runContext?.session.cwd ?? self.initialCwd);
					await fsPromises.mkdir(path.dirname(dest), { recursive: true });
					await Bun.write(dest, JSON.stringify(state, null, 2));
					return { path: dest, cookies: state.cookies.length };
				}
				return state;
			},
			loadState: async (stateOrPath: string | Record<string, unknown>) => {
				const state =
					typeof stateOrPath === "string"
						? (JSON.parse(
								await fsPromises.readFile(
									resolveToCwd(stateOrPath, self.#runContext?.session.cwd ?? self.initialCwd),
									"utf8",
								),
							) as Record<string, unknown>)
						: stateOrPath;
				if (Array.isArray(state.cookies) && state.cookies.length > 0) {
					await self.page.setCookie(...(state.cookies as CookieParam[]));
				}
				if (isRecord(state.localStorage)) {
					await (tab.setStorage as (k: string, v: Record<string, unknown>) => Promise<void>)(
						"local",
						state.localStorage,
					);
				}
				if (isRecord(state.sessionStorage)) {
					await (tab.setStorage as (k: string, v: Record<string, unknown>) => Promise<void>)(
						"session",
						state.sessionStorage,
					);
				}
			},
			addInitScript: async (scriptOrPath: string) => await self.#addInitScriptInternal(scriptOrPath),
			removeInitScript: async (id: string) => {
				const entry = self.#initScripts.get(id);
				if (!entry) return false;
				self.#initScripts.delete(id);
				await self.page.removeScriptToEvaluateOnNewDocument(entry.identifier).catch(() => undefined);
				return true;
			},
			initScripts: async () => [...self.#initScripts.values()].map(({ id, source }) => ({ id, length: source.length })),
			console: async (opts?: { level?: string; since?: number; limit?: number; filter?: string | RegExp }) => {
				let entries = self.#consoleEntries;
				if (opts?.since !== undefined) entries = entries.filter(e => e.seq > opts.since!);
				if (opts?.level) entries = entries.filter(e => e.level === opts.level);
				if (opts?.filter) entries = entries.filter(e => matchPattern(opts.filter!, e.text));
				if (opts?.limit && opts.limit > 0) entries = entries.slice(-opts.limit);
				return { entries: [...entries], nextSeq: self.#consoleSeq, dropped: self.#consoleDropped };
			},
			errors: async (opts?: { since?: number; limit?: number; filter?: string | RegExp }) => {
				let entries = self.#errorEntries;
				if (opts?.since !== undefined) entries = entries.filter(e => e.seq > opts.since!);
				if (opts?.filter) entries = entries.filter(e => matchPattern(opts.filter!, e.message));
				if (opts?.limit && opts.limit > 0) entries = entries.slice(-opts.limit);
				return { entries: [...entries], nextSeq: self.#errorSeq, dropped: self.#errorDropped };
			},
			clearConsole: async () => {
				self.#consoleEntries = [];
				self.#errorEntries = [];
			},
			requests: async (opts?: { filter?: string | RegExp; method?: string; status?: number; resourceType?: string; limit?: number }) => {
				let entries = self.#requestEntries;
				if (opts?.filter) entries = entries.filter(e => matchPattern(opts.filter!, e.url));
				if (opts?.method) entries = entries.filter(e => e.method.toUpperCase() === opts.method!.toUpperCase());
				if (opts?.status !== undefined) entries = entries.filter(e => e.status === opts.status);
				if (opts?.resourceType) entries = entries.filter(e => e.resourceType === opts.resourceType);
				if (opts?.limit && opts.limit > 0) entries = entries.slice(-opts.limit);
				return entries.map(({ responseBody: _body, ...rest }) => rest);
			},
			request: async (id: string) => self.#requestEntries.find(r => r.id === id) ?? null,
			clearRequests: async () => {
				self.#requestEntries = [];
			},
			route: async (pattern: string | RegExp, handler: unknown) => {
				const id = `route-${++self.#routeCounter}`;
				self.#routes.set(id, { id, pattern, handler });
				await self.#syncRequestInterception();
				return id;
			},
			unroute: async (patternOrId?: string | RegExp) => {
				if (patternOrId === undefined) {
					self.#routes.clear();
				} else if (typeof patternOrId === "string" && self.#routes.has(patternOrId)) {
					self.#routes.delete(patternOrId);
				} else {
					for (const [id, entry] of self.#routes) {
						if (String(entry.pattern) === String(patternOrId)) self.#routes.delete(id);
					}
				}
				await self.#syncRequestInterception();
			},
			routes: async () => [...self.#routes.values()].map(({ id, pattern }) => ({ id, pattern: String(pattern) })),
			allowedDomains: async (domains?: string[] | null) => {
				if (domains !== undefined) {
					self.#allowedDomains = domains === null ? undefined : [...domains];
					await self.#syncRequestInterception();
				}
				return self.#allowedDomains ?? null;
			},
			metrics: async () => await self.page.metrics(),
			vitals: async () =>
				await self.page.evaluate(() => {
					const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
					const paints = performance.getEntriesByType("paint");
					return {
						domContentLoadedMs: nav?.domContentLoadedEventEnd ?? null,
						loadMs: nav?.loadEventEnd ?? null,
						firstPaintMs: paints.find(p => p.name === "first-paint")?.startTime ?? null,
						firstContentfulPaintMs: paints.find(p => p.name === "first-contentful-paint")?.startTime ?? null,
					};
				}),
			traceStart: async (opts?: { path?: string; screenshots?: boolean }) => {
				const dest = opts?.path
					? resolveToCwd(opts.path, self.#runContext?.session.cwd ?? self.initialCwd)
					: path.join(os.tmpdir(), `omp-trace-${Snowflake.next()}.json`);
				await self.page.tracing.start({ path: dest, screenshots: opts?.screenshots });
				self.#tracingActive = true;
				return { path: dest };
			},
			traceStop: async () => {
				if (!self.#tracingActive) throw new ToolError("No trace is active");
				self.#tracingActive = false;
				await self.page.tracing.stop();
				return { stopped: true };
			},
			profileStart: async () => {
				const client = await self.#getCdpSession();
				if (!client) throw new ToolError("CDP session unavailable for profiling");
				await client.send("Profiler.enable");
				await client.send("Profiler.start");
				self.#profilingActive = true;
			},
			profileStop: async () => {
				if (!self.#profilingActive) throw new ToolError("No CPU profile is active");
				self.#profilingActive = false;
				const client = await self.#getCdpSession();
				if (!client) throw new ToolError("CDP session unavailable");
				const { profile } = await client.send("Profiler.stop");
				return profile;
			},
			harStart: async () => {
				self.#requestEntries = [];
			},
			harStop: async () => {
				return {
					log: {
						version: "1.2",
						entries: self.#requestEntries.map(r => ({
							startedDateTime: new Date(r.startedAt).toISOString(),
							request: { method: r.method, url: r.url },
							response: { status: r.status ?? 0, statusText: r.statusText ?? "" },
						})),
					},
				};
			},
			recordStart: async () => {
				self.#recordingActive = true;
			},
			recordStop: async () => {
				self.#recordingActive = false;
				return { active: false };
			},
			recordRestart: async () => {
				self.#recordingActive = true;
				return { active: true };
			},
			recording: async () => ({ active: self.#recordingActive }),
		};

		return tab;
	}

	async #addInitScriptInternal(scriptOrPath: string): Promise<string> {
		const [source] = await resolveInitScriptSources([scriptOrPath], this.#runContext?.session.cwd ?? this.initialCwd);
		const { identifier } = await this.page.evaluateOnNewDocument(source!);
		const id = `init-${++this.#initScriptCounter}`;
		this.#initScripts.set(id, { id, source: source!, identifier });
		return id;
	}

	async executeCall(chain: readonly TabCallStep[], ctx: TabRunContext): Promise<TabRunOutcome> {
		this.#runContext = ctx;
		this.#lastUserActionNotice = undefined;
		try {
			const parsed: ParsedTabCall = parseTabCall(chain);
			const facade = this.createTabFacade();
			let value: unknown;

			if (parsed.kind === "value" || parsed.kind === "presence") {
				const fn = facade[parsed.step.method];
				if (typeof fn !== "function") {
					throw new ToolError(`Unsupported tab method: ${parsed.step.method}`);
				}
				const args = materializeTabCallArgs(parsed.step, false);
				const result = await fn(...args);
				value = parsed.kind === "presence" ? result !== null && result !== false : result;
			} else {
				const handleFactory = facade[parsed.handle.method];
				if (typeof handleFactory !== "function") {
					throw new ToolError(`Unsupported tab handle method: ${parsed.handle.method}`);
				}
				const handleArgs = materializeTabCallArgs(parsed.handle, false);
				const handle = (await handleFactory(...handleArgs)) as Record<string, unknown>;
				const stepFn = handle[parsed.step.method];
				if (typeof stepFn !== "function") {
					throw new ToolError(`Unsupported handle method: ${parsed.step.method}`);
				}
				const stepArgs = materializeTabCallArgs(parsed.step, !parsed.isFrame);
				value = await stepFn(...stepArgs);
			}

			if (this.#lastUserActionNotice) {
				ctx.output.push({ type: "text", text: this.#lastUserActionNotice });
			}
			const displays = ctx.output.finish();
			return {
				displays,
				returnValue: cloneSafe(value),
				screenshots: [...ctx.screenshots],
			};
		} catch (error) {
			return this.#failureOutcome(error, ctx);
		} finally {
			if (this.#runContext === ctx) this.#runContext = undefined;
		}
	}

	async executeRun(code: string, ctx: TabRunContext, browserFacade: Record<string, unknown>): Promise<TabRunOutcome> {
		// Serialize in-process JsRuntime runs because JsRuntime shares globalThis slots.
		const runGate = inProcessRunQueue;
		let releaseQueue!: () => void;
		inProcessRunQueue = new Promise<void>(resolve => {
			releaseQueue = resolve;
		});
		await runGate;

		this.#runContext = ctx;
		this.#lastUserActionNotice = undefined;
		try {
			const runtime = (this.#jsRuntime ??= new JsRuntime({
				initialCwd: ctx.session.cwd,
				sessionId: `browser-tab-${this.name}`,
			}));
			runtime.setCwd(ctx.session.cwd);

			const tabFacade = bindRunFacade(this.createTabFacade(), ctx.signal);
			const pageFacade = bindRunFacade(this.page as unknown as object, ctx.signal);
			const wrappedBrowser = bindRunFacade(browserFacade, ctx.signal);
			const wait = (msOrPredicate: number | (() => unknown), opts?: WaitPredicateOptions) =>
				waitForRun(msOrPredicate, ctx.signal, {
					...opts,
					timeout: resolvePredicateTimeout(ctx.timeoutMs, opts?.timeout),
				});
			const assert = (condition: unknown, message = "Assertion failed"): void => {
				if (!condition) throw new ToolError(message);
			};

			runtime.setRunScope({
				tab: tabFacade,
				page: pageFacade,
				browser: wrappedBrowser,
				wait,
				assert,
			});

			const hooks: RuntimeHooks = {
				onText: chunk => ctx.output.pushText(chunk),
				onDisplay: display => {
					if (display.type === "image") {
						ctx.output.push({
							type: "image",
							data: display.data,
							mimeType: display.mimeType,
							detail: "original",
						});
					} else if (display.type === "view") {
						ctx.output.push({ type: "text", text: display.text });
					}
				},
				callTool: async () => {
					throw new ToolError("Nested prelude calls are not supported inside tab.run()");
				},
			};

			const floatingRejections: unknown[] = [];
			const returnValue = await withBrowserPromiseCombinatorTracking(
				this,
				reason => floatingRejections.push(reason),
				async () =>
					await untilAborted(ctx.signal, () =>
						runtime.run(code, `browser-run-${this.name}.mjs`, hooks, {
							cwd: ctx.session.cwd,
						}),
					),
			);

			if (floatingRejections.length > 0) {
				throw floatingRejections[0];
			}
			if (this.#lastUserActionNotice) {
				ctx.output.push({ type: "text", text: this.#lastUserActionNotice });
			}
			const displays = ctx.output.finish();
			return {
				displays,
				returnValue: cloneSafe(returnValue),
				screenshots: [...ctx.screenshots],
			};
		} catch (error) {
			if (isExpectedCleanupError(error) && ctx.signal.aborted) {
				return this.#failureOutcome(new ToolAbortError("Browser run aborted"), ctx);
			}
			return this.#failureOutcome(error, ctx);
		} finally {
			if (this.#runContext === ctx) this.#runContext = undefined;
			releaseQueue();
		}
	}

	#failureOutcome(error: unknown, ctx: TabRunContext): TabRunOutcome {
		const displays = ctx.output.finish();
		if (error instanceof ToolAbortError) {
			return {
				displays,
				returnValue: undefined,
				screenshots: [...ctx.screenshots],
				error: {
					name: error.name,
					message: error.message,
					stack: error.stack,
					isToolError: false,
					isAbort: true,
				},
			};
		}
		if (error instanceof ToolError) {
			return {
				displays,
				returnValue: undefined,
				screenshots: [...ctx.screenshots],
				error: {
					name: error.name,
					message: error.message,
					stack: error.stack,
					isToolError: true,
					isAbort: false,
				},
			};
		}
		const message = describeThrown(error);
		return {
			displays,
			returnValue: undefined,
			screenshots: [...ctx.screenshots],
			error: {
				name: error instanceof Error ? error.name : "Error",
				message,
				stack: error instanceof Error ? error.stack : undefined,
				isToolError: false,
				isAbort: false,
			},
		};
	}
}
