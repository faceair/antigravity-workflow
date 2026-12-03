/**
 * Chrome Relay discovery and Puppeteer connection lifecycle.
 * `omp-runtime` browser exclusively drives the user's Chrome via the OMP Chrome Relay extension.
 * Derived from oh-my-pi (MIT License).
 */
import * as fsPromises from "node:fs/promises";
import * as path from "node:path";
import type { Browser, ConnectOptions, default as PuppeteerDefault } from "puppeteer-core";
import { ToolError, isRecord } from "../contracts";
import type { FrontTabSource } from "./native-windows";
import {
	errorMessage,
	fileExistsSync,
	getDefaultStateDir,
	getPuppeteerDir,
	logger,
	redactUrlForLog,
	toError,
} from "./utils";

export interface RelayTargetEntry {
	id: string;
	type: string;
	title: string;
	url: string;
	active?: string;
	discarded?: string;
	webSocketDebuggerUrl?: string;
}

export interface RelayInstanceProbe {
	status: number;
	ready: boolean;
	version: Record<string, unknown> | null;
}

export interface RelayEndpointRecord {
	url: string;
	token?: string;
}

export interface RelayModuleShape {
	discoverRelayEndpoints?: (stateDir?: string) => Promise<string[]>;
	discoverRelayEndpointRecords?: (stateDir?: string) => Promise<RelayEndpointRecord[]>;
	probeRelayInstance?: (
		cdpUrl: string,
		options?: { timeoutMs?: number; signal?: AbortSignal; token?: string },
	) => Promise<RelayInstanceProbe | null>;
	listRelayTargets?: (
		cdpUrl: string,
		options?: { timeoutMs?: number; signal?: AbortSignal; token?: string },
	) => Promise<RelayTargetEntry[] | null>;
	installBrowserRelay?: (options?: { stateDir: string; [key: string]: unknown }) => Promise<unknown>;
	getRelayStatus?: (stateDir?: string) => Promise<Record<string, unknown>>;
}

export async function loadRelayModule(): Promise<RelayModuleShape | null> {
	try {
		const modPath = "./relay/index";
		return (await import(/* @vite-ignore */ modPath)) as RelayModuleShape;
	} catch {
		return null;
	}
}

export interface BrowserInstance {
	key: string;
	kind: "relay";
	frontTab: FrontTabSource;
	headless: false;
	browser: Browser;
	wsEndpoint: string;
	httpEndpoint?: string;
	authToken?: string;
	pid?: number;
	refCount: number;
	close(): Promise<void>;
}

export interface BrowserOpenTarget {
	app?: string;
	stateDir: string;
}

let puppeteerModule: typeof PuppeteerDefault | undefined;
let puppeteerClass: typeof import("puppeteer-core").Puppeteer | undefined;
let puppeteerLoadPromise: Promise<typeof PuppeteerDefault> | undefined;
let knownDevicesCache: typeof import("puppeteer-core").KnownDevices | undefined;
let timeoutErrorCtor: typeof import("puppeteer-core").TimeoutError | undefined;
let customHandlersRegistered = false;

export function getKnownDevices(): typeof import("puppeteer-core").KnownDevices | undefined {
	return knownDevicesCache;
}

export function puppeteerTimeoutError(message: string): Error {
	if (!timeoutErrorCtor) {
		const err = new Error(message);
		err.name = "TimeoutError";
		return err;
	}
	const err = new timeoutErrorCtor(message);
	err.name = "TimeoutError";
	return err;
}

/**
 * Dynamically import `puppeteer-core` with `process.cwd()` pointed at a safe directory
 * containing `{}` as `package.json` so Puppeteer's init probe never trips on user cwd.
 */
export async function loadPuppeteer(stateDir = getDefaultStateDir()): Promise<typeof PuppeteerDefault> {
	if (puppeteerModule) return puppeteerModule;
	if (puppeteerLoadPromise) return await puppeteerLoadPromise;
	puppeteerLoadPromise = (async () => {
		const safeDir = getPuppeteerDir(stateDir);
		await fsPromises.mkdir(safeDir, { recursive: true });
		const pkgPath = path.join(safeDir, "package.json");
		if (!fileExistsSync(pkgPath)) {
			await Bun.write(pkgPath, "{}");
		}
		const cwdDesc = Object.getOwnPropertyDescriptor(process, "cwd");
		if (!cwdDesc || typeof cwdDesc.value !== "function") {
			const mod = await import("puppeteer-core");
			puppeteerModule = mod.default;
			puppeteerClass = mod.Puppeteer;
			knownDevicesCache = mod.KnownDevices;
			timeoutErrorCtor = mod.TimeoutError;
			return puppeteerModule;
		}
		Object.defineProperty(process, "cwd", { ...cwdDesc, value: () => safeDir });
		try {
			const mod = await import("puppeteer-core");
			puppeteerModule = mod.default;
			puppeteerClass = mod.Puppeteer;
			knownDevicesCache = mod.KnownDevices;
			timeoutErrorCtor = mod.TimeoutError;
			return puppeteerModule;
		} finally {
			Object.defineProperty(process, "cwd", cwdDesc);
		}
	})();
	try {
		return await puppeteerLoadPromise;
	} finally {
		puppeteerLoadPromise = undefined;
	}
}

export function ensureSemanticQueryHandlers(_puppeteer: typeof PuppeteerDefault): void {
	if (customHandlersRegistered || !puppeteerClass) return;
	customHandlersRegistered = true;

	const register = (name: string, queryAll: (node: unknown, selector: string) => Element[]) => {
		try {
			puppeteerClass!.registerCustomQueryHandler(name, {
				queryAll: queryAll as never,
				queryOne: ((node: unknown, selector: string) => queryAll(node, selector)[0] ?? null) as never,
			});
		} catch (error) {
			logger.debug(`Custom query handler ${name} registration skipped`, { error: errorMessage(error) });
		}
	};

	register("label", function queryByLabel(node: unknown, selector: string): Element[] {
		const root = node as ParentNode & { querySelectorAll(s: string): NodeListOf<Element> };
		const wanted = selector.trim().toLocaleLowerCase();
		const matches = (value: string | null | undefined): boolean =>
			(value ?? "").trim().toLocaleLowerCase().includes(wanted);
		const result: Element[] = [];
		const seen = new Set<Element>();
		const add = (el: Element | null): void => {
			if (el && !seen.has(el)) {
				seen.add(el);
				result.push(el);
			}
		};
		for (const label of root.querySelectorAll("label")) {
			if (!matches(label.textContent)) continue;
			const htmlFor = label.getAttribute("for");
			if (htmlFor) {
				const target = label.ownerDocument?.getElementById(htmlFor) ?? null;
				if (target && (node === target || (node as Node).contains(target))) add(target);
			} else {
				add(label.querySelector("button,input,meter,output,progress,select,textarea"));
			}
		}
		for (const el of root.querySelectorAll("*")) {
			if (matches(el.getAttribute("aria-label"))) add(el);
			const labelledBy = el.getAttribute("aria-labelledby");
			if (!labelledBy) continue;
			const labelText = labelledBy
				.split(/\s+/)
				.map(id => el.ownerDocument?.getElementById(id)?.textContent ?? "")
				.join(" ");
			if (matches(labelText)) add(el);
		}
		return result;
	});

	register("placeholder", function queryByPlaceholder(node: unknown, selector: string): Element[] {
		const wanted = selector.trim().toLocaleLowerCase();
		return Array.from((node as ParentNode).querySelectorAll("[placeholder]")).filter(el =>
			(el.getAttribute("placeholder") ?? "").trim().toLocaleLowerCase().includes(wanted),
		);
	});

	register("testid", function queryByTestId(node: unknown, selector: string): Element[] {
		const wanted = selector.trim();
		return Array.from((node as ParentNode).querySelectorAll("[data-testid]")).filter(
			el => el.getAttribute("data-testid") === wanted,
		);
	});

	register("alt", function queryByAlt(node: unknown, selector: string): Element[] {
		const wanted = selector.trim().toLocaleLowerCase();
		return Array.from((node as ParentNode).querySelectorAll("[alt]")).filter(el =>
			(el.getAttribute("alt") ?? "").trim().toLocaleLowerCase().includes(wanted),
		);
	});

	register("title", function queryByTitle(node: unknown, selector: string): Element[] {
		const wanted = selector.trim().toLocaleLowerCase();
		return Array.from((node as ParentNode).querySelectorAll("[title]")).filter(el =>
			(el.getAttribute("title") ?? "").trim().toLocaleLowerCase().includes(wanted),
		);
	});

	register("role", function queryByRole(node: unknown, selector: string): Element[] {
		const match = /^([a-zA-Z][\w-]*)(?:\[(.*)\])?$/.exec(selector.trim());
		if (!match) return [];
		const targetRole = match[1]!.toLowerCase();
		const attrPart = match[2]?.trim() ?? "";
		let expectedName: string | undefined;
		let exact = false;
		if (attrPart) {
			const nameMatch = /^name\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s\]]+))(?:\s+(exact))?$/i.exec(attrPart);
			if (!nameMatch) return [];
			expectedName = nameMatch[1] ?? nameMatch[2] ?? nameMatch[3] ?? "";
			exact = Boolean(nameMatch[4]);
		}
		const norm = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();
		const implicitRole = (el: Element): string | null => {
			const tag = el.tagName.toLowerCase();
			if (tag === "button") return "button";
			if (tag === "a" && el.hasAttribute("href")) return "link";
			if (tag === "select") return el.hasAttribute("multiple") ? "listbox" : "combobox";
			if (tag === "textarea") return "textbox";
			if (tag === "input") {
				const type = (el.getAttribute("type") ?? "text").toLowerCase();
				if (type === "checkbox") return "checkbox";
				if (type === "radio") return "radio";
				if (type === "submit" || type === "button" || type === "reset") return "button";
				if (type === "search") return "searchbox";
				if (type === "range") return "slider";
				if (type === "number") return "spinbutton";
				return "textbox";
			}
			if (/^h[1-6]$/.test(tag)) return "heading";
			if (tag === "img") return "img";
			if (tag === "nav") return "navigation";
			if (tag === "main") return "main";
			if (tag === "form") return "form";
			if (tag === "table") return "table";
			if (tag === "ul" || tag === "ol") return "list";
			if (tag === "li") return "listitem";
			return null;
		};
		const accessibleName = (el: Element): string => {
			const ariaLabel = norm(el.getAttribute("aria-label"));
			if (ariaLabel) return ariaLabel;
			const labelledBy = el.getAttribute("aria-labelledby");
			if (labelledBy) {
				const joined = labelledBy
					.split(/\s+/)
					.map(id => el.ownerDocument?.getElementById(id)?.textContent ?? "")
					.join(" ");
				if (norm(joined)) return norm(joined);
			}
			if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) {
				if (el.id) {
					const lbl = el.ownerDocument?.querySelector(`label[for=${JSON.stringify(el.id)}]`);
					if (lbl && norm(lbl.textContent)) return norm(lbl.textContent);
				}
				const parentLabel = el.closest("label");
				if (parentLabel && norm(parentLabel.textContent)) return norm(parentLabel.textContent);
				if (el instanceof HTMLInputElement && (el.type === "submit" || el.type === "button" || el.type === "reset")) {
					return norm(el.value);
				}
				return norm(el.getAttribute("placeholder") ?? el.getAttribute("title"));
			}
			return norm(el.textContent) || norm(el.getAttribute("alt") ?? el.getAttribute("title"));
		};

		const out: Element[] = [];
		for (const el of (node as ParentNode).querySelectorAll("*")) {
			const role = el.getAttribute("role")?.trim().split(/\s+/)[0]?.toLowerCase() ?? implicitRole(el);
			if (role !== targetRole) continue;
			if (expectedName !== undefined) {
				const actual = accessibleName(el);
				if (exact ? actual !== expectedName : !actual.toLowerCase().includes(expectedName.toLowerCase())) continue;
			}
			out.push(el);
		}
		return out;
	});
}

export function assertRelayAppMode(app: string | undefined): void {
	const trimmed = app?.trim();
	if (!trimmed || trimmed === "relay") return;
	throw new ToolError(
		`Unsupported browser app ${JSON.stringify(app)}: omp-runtime browser exclusively drives the Chrome Relay extension (app: "relay"). ` +
			`Omit 'app' or pass app: "relay", and ensure the Chrome Relay extension is loaded or run runtime_status(action="install_browser_relay").`,
	);
}

function isLoopbackHostname(hostname: string): boolean {
	const lower = hostname.toLowerCase();
	return lower === "127.0.0.1" || lower === "localhost" || lower === "::1" || lower === "[::1]";
}

function effectivePort(parsed: URL): string {
	if (parsed.port) return parsed.port;
	return parsed.protocol === "https:" || parsed.protocol === "wss:" ? "443" : "80";
}

/**
 * Parse and validate `OMP_BROWSER_RELAY_URL`: requires loopback `http://` or `https://`
 * (raw `ws://`/`wss://` and non-loopback endpoints are rejected).
 */
export function parseEnvRelayUrl(rawUrl: string): RelayEndpointRecord {
	let parsed: URL;
	try {
		parsed = new URL(rawUrl.trim());
	} catch {
		throw new ToolError(
			`Invalid OMP_BROWSER_RELAY_URL ${JSON.stringify(redactUrlForLog(rawUrl))}: expected a loopback http:// or https:// Chrome Relay URL.`,
		);
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new ToolError(
			`Unsupported OMP_BROWSER_RELAY_URL protocol ${JSON.stringify(parsed.protocol)}: only loopback http:// or https:// Chrome Relay discovery URLs are supported (raw WebSocket URLs are rejected because Relay identity must be verified).`,
		);
	}
	if (!isLoopbackHostname(parsed.hostname)) {
		throw new ToolError(
			`Rejected non-loopback OMP_BROWSER_RELAY_URL host ${JSON.stringify(parsed.hostname)}: Chrome Relay must bind to loopback (127.0.0.1 / localhost / ::1).`,
		);
	}
	let token = parsed.searchParams.get("token")?.trim() || undefined;
	if (!token && parsed.hash) {
		const hashParams = new URLSearchParams(parsed.hash.replace(/^#/, ""));
		token = hashParams.get("token")?.trim() || undefined;
	}
	parsed.searchParams.delete("token");
	parsed.hash = "";
	return {
		url: parsed.toString().replace(/\/+$/, ""),
		...(token ? { token } : {}),
	};
}

async function fetchJson<T>(
	url: string,
	timeoutMs = 2000,
	token?: string,
): Promise<{ status: number; data: T | null } | null> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	timer.unref?.();
	const headers: Record<string, string> = {};
	if (token) headers.Authorization = `Bearer ${token}`;
	try {
		const res = await fetch(url, { signal: controller.signal, headers, redirect: "manual" });
		let data: T | null = null;
		try {
			data = (await res.json()) as T;
		} catch {}
		return { status: res.status, data };
	} catch {
		return null;
	} finally {
		clearTimeout(timer);
	}
}

export async function listRelayTargetEntries(httpEndpoint: string, token?: string): Promise<RelayTargetEntry[]> {
	const relayMod = await loadRelayModule();
	if (relayMod?.listRelayTargets) {
		const list = await relayMod.listRelayTargets(httpEndpoint, { token }).catch(() => null);
		if (list) return list;
	}
	const base = httpEndpoint.replace(/\/+$/, "");
	const res = await fetchJson<RelayTargetEntry[]>(`${base}/json/list`, 2000, token);
	return res && res.status >= 200 && res.status < 300 && Array.isArray(res.data) ? res.data : [];
}

function validateAndAttachWsToken(rawWsUrl: string, httpEndpoint: string, token?: string): string {
	const httpParsed = new URL(httpEndpoint);
	let wsParsed: URL;
	try {
		wsParsed = new URL(rawWsUrl);
	} catch {
		throw new ToolError(`Chrome Relay returned an invalid webSocketDebuggerUrl: ${JSON.stringify(redactUrlForLog(rawWsUrl))}`);
	}
	if (wsParsed.protocol !== "ws:" && wsParsed.protocol !== "wss:") {
		throw new ToolError(`Chrome Relay returned a non-WebSocket debugger URL: ${JSON.stringify(wsParsed.protocol)}`);
	}
	if (
		wsParsed.hostname.toLowerCase() !== httpParsed.hostname.toLowerCase() ||
		effectivePort(wsParsed) !== effectivePort(httpParsed)
	) {
		throw new ToolError(
			`Chrome Relay webSocketDebuggerUrl origin (${wsParsed.host}) does not match Relay endpoint (${httpParsed.host}); refusing to forward credentials.`,
		);
	}
	if (token && !wsParsed.searchParams.has("token")) {
		wsParsed.searchParams.set("token", token);
	}
	return wsParsed.toString();
}

async function resolveRelayConnection(
	stateDir: string,
): Promise<{ wsEndpoint: string; httpEndpoint: string; authToken?: string }> {
	const envUrl = process.env.OMP_BROWSER_RELAY_URL?.trim();
	const candidates: RelayEndpointRecord[] = [];
	if (envUrl) {
		candidates.push(parseEnvRelayUrl(envUrl));
	} else {
		const relayMod = await loadRelayModule();
		if (relayMod?.discoverRelayEndpointRecords) {
			const discovered = await relayMod.discoverRelayEndpointRecords(stateDir).catch(() => []);
			candidates.push(...discovered);
		} else if (relayMod?.discoverRelayEndpoints) {
			const urls = await relayMod.discoverRelayEndpoints(stateDir).catch(() => []);
			for (const url of urls) candidates.push({ url });
		}
	}

	if (candidates.length === 0) {
		throw new ToolError(
			'No live Chrome Relay endpoint found. Load the OMP Chrome Relay extension in Chrome or run runtime_status(action="install_browser_relay") to install it, or set OMP_BROWSER_RELAY_URL.',
		);
	}

	let sawWaitingRelay = false;
	let waitingEndpoint = "";
	let sawNonRelayCdp = false;
	let nonRelayEndpoint = "";
	let sawUnauthorized = false;
	let unauthorizedEndpoint = "";

	for (const candidate of candidates) {
		const trimmed = candidate.url.trim().replace(/\/+$/, "");
		const probe = await fetchJson<Record<string, unknown>>(`${trimmed}/json/version`, 2500, candidate.token);
		if (!probe) continue;
		if (probe.status === 401) {
			sawUnauthorized = true;
			unauthorizedEndpoint = trimmed;
			continue;
		}
		const hasRelayIdentity =
			probe.data !== null &&
			typeof probe.data.ompRelayInstance === "string" &&
			probe.data.ompRelayInstance.length > 0;
		if (!hasRelayIdentity) {
			sawNonRelayCdp = true;
			nonRelayEndpoint = trimmed;
			continue;
		}
		if (probe.status === 503) {
			sawWaitingRelay = true;
			waitingEndpoint = trimmed;
			continue;
		}
		if (probe.status >= 200 && probe.status < 300) {
			const rawWs =
				probe.data && typeof probe.data.webSocketDebuggerUrl === "string"
					? probe.data.webSocketDebuggerUrl
					: `${trimmed.replace(/^http/i, "ws")}/cdp`;
			return {
				wsEndpoint: validateAndAttachWsToken(rawWs, trimmed, candidate.token),
				httpEndpoint: trimmed,
				authToken: candidate.token,
			};
		}
	}

	if (sawNonRelayCdp) {
		throw new ToolError(
			`Endpoint at ${redactUrlForLog(nonRelayEndpoint)} is not an OMP Chrome Relay server (missing ompRelayInstance in /json/version). Only the Chrome Relay extension is supported, not plain Chrome DevTools endpoints.`,
		);
	}

	if (sawUnauthorized) {
		throw new ToolError(
			`Chrome Relay at ${redactUrlForLog(unauthorizedEndpoint)} rejected authentication (401 Unauthorized). Check the relay token in OMP_BROWSER_RELAY_URL or re-link the extension.`,
		);
	}

	if (sawWaitingRelay) {
		throw new ToolError(
			`Chrome Relay host at ${redactUrlForLog(waitingEndpoint)} is waiting for Chrome to connect. Load/enable the OMP Chrome Relay extension in Chrome (or run runtime_status(action="install_browser_relay")).`,
		);
	}

	throw new ToolError(
		`Could not reach any Chrome Relay endpoint (${candidates.map(c => redactUrlForLog(c.url)).join(", ")}). Load the OMP Chrome Relay extension in Chrome or run runtime_status(action="install_browser_relay").`,
	);
}

async function connectPuppeteer(puppeteer: typeof PuppeteerDefault, options: ConnectOptions): Promise<Browser> {
	try {
		return await puppeteer.connect(options);
	} catch (error) {
		const failure =
			!(error instanceof Error) && isRecord(error) && typeof error.message === "string"
				? new Error(error.message, { cause: error })
				: toError(error);
		throw new ToolError(`Failed to connect to Chrome Relay: ${failure.message}`, { cause: failure });
	}
}

const activeInstances = new Map<string, BrowserInstance>();
const pendingInstances = new Map<string, Promise<BrowserInstance>>();

export function browserInstanceKey(target: BrowserOpenTarget): string {
	assertRelayAppMode(target.app);
	const envUrl = process.env.OMP_BROWSER_RELAY_URL?.trim() || "";
	return `relay:${path.resolve(target.stateDir)}:${envUrl}`;
}

export function getActiveBrowserInstances(): BrowserInstance[] {
	return [...activeInstances.values()];
}

export async function acquireBrowserInstance(target: BrowserOpenTarget): Promise<BrowserInstance> {
	assertRelayAppMode(target.app);
	const key = browserInstanceKey(target);
	const existing = activeInstances.get(key);
	if (existing && existing.browser.connected) {
		existing.refCount++;
		return existing;
	}
	if (existing) {
		activeInstances.delete(key);
	}
	const pending = pendingInstances.get(key);
	if (pending) {
		const inst = await pending;
		inst.refCount++;
		return inst;
	}

	const createPromise = (async (): Promise<BrowserInstance> => {
		const puppeteer = await loadPuppeteer(target.stateDir);
		ensureSemanticQueryHandlers(puppeteer);
		const resolved = await resolveRelayConnection(target.stateDir);
		const browser = await connectPuppeteer(puppeteer, {
			browserWSEndpoint: resolved.wsEndpoint,
			defaultViewport: null,
		});
		const instance: BrowserInstance = {
			key,
			kind: "relay",
			frontTab: "relay",
			headless: false,
			browser,
			wsEndpoint: resolved.wsEndpoint,
			httpEndpoint: resolved.httpEndpoint,
			authToken: resolved.authToken,
			refCount: 1,
			async close() {
				activeInstances.delete(key);
				await browser.disconnect().catch(() => undefined);
			},
		};
		browser.once("disconnected", () => {
			if (activeInstances.get(key) === instance) activeInstances.delete(key);
		});
		activeInstances.set(key, instance);
		return instance;
	})();

	pendingInstances.set(key, createPromise);
	try {
		return await createPromise;
	} finally {
		pendingInstances.delete(key);
	}
}

export async function releaseBrowserInstance(instance: BrowserInstance): Promise<void> {
	instance.refCount = Math.max(0, instance.refCount - 1);
	if (instance.refCount > 0) return;
	await instance.close();
}

export async function disposeAllBrowserInstances(): Promise<void> {
	const instances = [...activeInstances.values()];
	activeInstances.clear();
	await Promise.allSettled(instances.map(inst => inst.close()));
}
