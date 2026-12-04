/**
 * Session-scoped tab supervisor for Chrome Relay tabs.
 * Derived from oh-my-pi (MIT License).
 */
import type { Page, Viewport } from "puppeteer-core";
import { ToolError, isRecord } from "../contracts";
import {
	type BrowserInstance,
	acquireBrowserInstance,
	assertRelayAppMode,
	disposeAllBrowserInstances,
	getActiveBrowserInstances,
	listRelayTargetEntries,
	releaseBrowserInstance,
} from "./launch";
import type { TabCallStep } from "./tab-call";
import type { SessionSnapshot } from "./tab-protocol";
import { type TabOpenOptions, type TabRunContext, type TabRunOutcome, TabWorker } from "./tab-worker";
import { parseEmulationViewport } from "./viewport";

export const DEFAULT_TAB_NAME = "main";

export interface OpenTabParams {
	name?: string;
	url?: string;
	app?: string;
	argv?: string[];
	target?: string;
	viewport?: unknown;
	wait_until?: "load" | "domcontentloaded" | "networkidle0" | "networkidle2";
	dialogs?: "accept" | "dismiss";
	allowed_domains?: string[];
	init_scripts?: string[];
	downloads?: string;
	user_agent?: string;
	insecure?: boolean;
	headed?: boolean;
	timeout?: number;
	persist?: boolean;
}

export interface CloseTabParams {
	name?: string;
	all?: boolean;
	kill?: boolean;
}

export interface ManagedTabEntry {
	worker: TabWorker;
	instance: BrowserInstance;
}

export interface BrowserTargetInfo {
	id: string;
	title: string;
	url: string;
	type: string;
	active?: string;
	discarded?: string;
}

function parseOpenViewport(raw: unknown): Viewport | null | undefined {
	if (raw === undefined) return undefined;
	if (raw === null) return null;
	const parsed = parseEmulationViewport(raw, "browser.open({ viewport })");
	return {
		width: parsed.width,
		height: parsed.height,
		deviceScaleFactor: parsed.scale ?? 1,
		isMobile: parsed.isMobile ?? false,
		hasTouch: parsed.hasTouch ?? false,
	};
}

function targetIdOfPage(page: Page): string | undefined {
	const target = page.target() as unknown as { _targetId?: unknown };
	return typeof target._targetId === "string" ? target._targetId : undefined;
}

async function pickTargetPage(instance: BrowserInstance, targetQuery: string): Promise<Page | null> {
	const query = targetQuery.trim();
	if (!query) return null;

	// Prefer Relay /json/list when available so unattached/in-flight targets are visible deterministically.
	if (instance.httpEndpoint) {
		const listed = (await listRelayTargetEntries(instance.httpEndpoint, instance.authToken)).filter(
			t => t.type === "page",
		);
		if (listed.length > 0) {
			const exact = listed.find(t => t.id === query);
			let chosenId = exact?.id;
			if (!chosenId) {
				const needle = query.toLowerCase();
				const matches = listed.filter(
					t => t.url.toLowerCase().includes(needle) || t.title.toLowerCase().includes(needle),
				);
				if (matches.length === 0) return null;
				if (matches.length > 1) {
					const candidates = matches
						.map(m => `- ${m.title || "(untitled)"} — ${m.url} (targetId: ${m.id})`)
						.join("\n");
					throw new ToolError(
						`Target selector ${JSON.stringify(targetQuery)} matched ${matches.length} Chrome Relay tabs; pass a more specific substring or exact targetId:\n${candidates}`,
					);
				}
				chosenId = matches[0]!.id;
			}
			const existing = instance.browser
				.targets()
				.find(t => t.type() === "page" && targetIdOfTarget(t) === chosenId);
			if (existing) return await existing.page();
			const waited = await instance.browser
				.waitForTarget(t => t.type() === "page" && targetIdOfTarget(t) === chosenId, { timeout: 3000 })
				.catch(() => null);
			if (waited) return await waited.page();
		}
	}

	const pageTargets = instance.browser.targets().filter(t => t.type() === "page");

	// 1. Exact targetId match first.
	for (const target of pageTargets) {
		if (targetIdOfTarget(target) === query) {
			return await target.page();
		}
	}

	// 2. Case-insensitive URL or title substring match; reject ambiguous multi-matches.
	const needle = query.toLowerCase();
	const matches: Array<{ target: (typeof pageTargets)[number]; url: string; title: string; targetId?: string }> = [];
	for (const target of pageTargets) {
		const info = (target as unknown as { _getTargetInfo?: () => { title?: string; targetId?: string } })._getTargetInfo?.();
		const url = target.url();
		const title = info?.title ?? "";
		const targetId = info?.targetId ?? targetIdOfTarget(target);
		if (url.toLowerCase().includes(needle) || title.toLowerCase().includes(needle)) {
			matches.push({ target, url, title, targetId });
		}
	}

	if (matches.length === 0) return null;
	if (matches.length > 1) {
		const candidates = matches
			.map(m => `- ${m.title || "(untitled)"} — ${m.url}${m.targetId ? ` (targetId: ${m.targetId})` : ""}`)
			.join("\n");
		throw new ToolError(
			`Target selector ${JSON.stringify(targetQuery)} matched ${matches.length} Chrome Relay tabs; pass a more specific substring or exact targetId:\n${candidates}`,
		);
	}
	return await matches[0]!.target.page();
}

function targetIdOfTarget(target: unknown): string | undefined {
	const id = (target as { _targetId?: unknown })._targetId;
	return typeof id === "string" ? id : undefined;
}

async function createBackgroundPage(instance: BrowserInstance): Promise<Page> {
	const browserWithOpts = instance.browser as unknown as {
		newPage(opts?: { background?: boolean }): Promise<Page>;
	};
	return await browserWithOpts.newPage({ background: true });
}

export class TabSupervisor {
	readonly #stateDir: string;
	readonly #sessions = new Map<string, Map<string, ManagedTabEntry>>();
	readonly #inFlightCloses = new Set<Promise<void>>();

	constructor(stateDir: string) {
		this.#stateDir = stateDir;
	}

	#trackClose(task: Promise<void>): Promise<void> {
		const settled = task.then(
			() => undefined,
			() => undefined,
		);
		this.#inFlightCloses.add(settled);
		void settled.finally(() => this.#inFlightCloses.delete(settled));
		return settled;
	}

	#sessionMap(sessionId: string): Map<string, ManagedTabEntry> {
		let map = this.#sessions.get(sessionId);
		if (!map) {
			map = new Map();
			this.#sessions.set(sessionId, map);
		}
		return map;
	}

	#getEntry(sessionId: string, name = DEFAULT_TAB_NAME): ManagedTabEntry {
		const entry = this.#sessions.get(sessionId)?.get(name);
		if (!entry || entry.worker.isClosed) {
			if (entry) {
				void this.#dropEntry(sessionId, name, entry, true).catch(() => undefined);
			}
			throw new ToolError(
				`No open browser tab named ${JSON.stringify(name)}; open one first with browser.open({ name: ${JSON.stringify(name)}, url })`,
			);
		}
		return entry;
	}

	async #dropEntry(sessionId: string, name: string, entry: ManagedTabEntry, keepPage: boolean): Promise<void> {
		const map = this.#sessions.get(sessionId);
		if (map?.get(name) === entry) {
			map.delete(name);
			if (map.size === 0) this.#sessions.delete(sessionId);
		}
		await this.#trackClose(
			(async () => {
				await entry.worker.close(keepPage).catch(() => undefined);
				await releaseBrowserInstance(entry.instance).catch(() => undefined);
			})(),
		);
	}

	async open(
		sessionId: string,
		cwd: string,
		params: OpenTabParams,
		signal?: AbortSignal,
	): Promise<{ name: string; url: string; title: string }> {
		assertRelayAppMode(params.app);
		const name = params.name?.trim() || DEFAULT_TAB_NAME;
		const existing = this.#sessions.get(sessionId)?.get(name);

		if (existing && !existing.worker.isClosed && !params.target) {
			if (params.url) {
				const facade = existing.worker.createTabFacade();
				const goto = facade.goto as (url: string, opts?: Record<string, unknown>) => Promise<{ url: string; title: string }>;
				const nav = await goto(params.url, {
					waitUntil: params.wait_until,
					timeout: params.timeout ? params.timeout * 1000 : undefined,
				});
				return { name, url: nav.url, title: nav.title };
			}
			const info = await existing.worker.info();
			return { name, url: info.url, title: info.title };
		}

		if (existing) {
			await this.#dropEntry(sessionId, name, existing, !existing.worker.ownsPage || existing.worker.persist);
		}

		const instance = await acquireBrowserInstance({
			app: params.app,
			stateDir: this.#stateDir,
		});

		let page: Page | null = null;
		let ownsPage = true;
		try {
			if (params.target) {
				page = await pickTargetPage(instance, params.target);
				if (!page) {
					throw new ToolError(`No Chrome Relay target matched ${JSON.stringify(params.target)}`);
				}
				ownsPage = false;
			} else {
				page = await createBackgroundPage(instance);
				ownsPage = true;
			}

			const openOptions: TabOpenOptions = {
				url: params.url,
				viewport: parseOpenViewport(params.viewport),
				waitUntil: params.wait_until,
				dialogs: params.dialogs,
				allowedDomains: params.allowed_domains,
				initScripts: params.init_scripts,
				downloads: params.downloads,
				userAgent: params.user_agent,
				insecure: params.insecure,
				timeoutMs: params.timeout ? params.timeout * 1000 : undefined,
				persist: params.persist ?? false,
			};

			const worker = await TabWorker.create(name, instance, page, {
				ownsPage,
				persist: params.persist ?? false,
				stateDir: this.#stateDir,
				cwd,
				openOptions,
				signal,
			});

			this.#sessionMap(sessionId).set(name, { worker, instance });

			const info = await worker.info();
			return { name, url: info.url, title: info.title };
		} catch (error) {
			if (page && ownsPage && !page.isClosed()) {
				await page.close().catch(() => undefined);
			}
			await releaseBrowserInstance(instance).catch(() => undefined);
			throw error;
		}
	}

	async tabs(sessionId: string): Promise<Array<Awaited<ReturnType<TabWorker["info"]>>>> {
		const map = this.#sessions.get(sessionId);
		if (!map) return [];
		const out: Array<Awaited<ReturnType<TabWorker["info"]>>> = [];
		for (const [name, entry] of [...map.entries()]) {
			if (entry.worker.isClosed) {
				await this.#dropEntry(sessionId, name, entry, true);
				continue;
			}
			out.push(await entry.worker.info());
		}
		return out;
	}

	async targets(sessionId: string, options: { app?: string; timeout?: number } = {}): Promise<BrowserTargetInfo[]> {
		assertRelayAppMode(options.app);
		const map = this.#sessions.get(sessionId);
		const existing = map?.values().next().value?.instance ?? getActiveBrowserInstances()[0];
		const instance = existing ?? (await acquireBrowserInstance({ app: "relay", stateDir: this.#stateDir }));
		const acquired = !existing;

		try {
			if (instance.httpEndpoint) {
				const raw = await listRelayTargetEntries(instance.httpEndpoint, instance.authToken);
				if (raw.length > 0) {
					return raw
						.filter(t => t.type === "page")
						.map(t => ({
							id: t.id,
							title: t.title,
							url: t.url,
							type: t.type,
							...(t.active !== undefined ? { active: t.active } : {}),
							...(t.discarded !== undefined ? { discarded: t.discarded } : {}),
						}));
				}
			}
			const pages = await instance.browser.pages();
			const out: BrowserTargetInfo[] = [];
			for (let idx = 0; idx < pages.length; idx++) {
				const p = pages[idx]!;
				const title = await p.title().catch(() => "");
				out.push({ id: targetIdOfPage(p) ?? String(idx), title, url: p.url(), type: "page" });
			}
			return out;
		} finally {
			if (acquired) {
				await releaseBrowserInstance(instance).catch(() => undefined);
			}
		}
	}

	async close(sessionId: string, params: CloseTabParams = {}): Promise<string[]> {
		const map = this.#sessions.get(sessionId);
		if (!map) return [];
		const keepPage = params.kill === true ? false : undefined;

		if (params.all || (!params.name && map.size > 0 && params.kill)) {
			const entries = [...map.entries()];
			map.clear();
			this.#sessions.delete(sessionId);
			await this.#trackClose(
				(async () => {
					await Promise.allSettled(
						entries.map(([, entry]) => entry.worker.close(keepPage ?? !entry.worker.ownsPage)),
					);
					await Promise.allSettled(entries.map(([, entry]) => releaseBrowserInstance(entry.instance)));
				})(),
			);
			return entries.map(([name]) => name);
		}

		const targetName = params.name?.trim() || DEFAULT_TAB_NAME;
		const entry = map.get(targetName);
		if (!entry) return [];
		await this.#dropEntry(sessionId, targetName, entry, keepPage ?? !entry.worker.ownsPage);
		return [targetName];
	}

	async call(
		sessionId: string,
		name: string | undefined,
		chain: readonly TabCallStep[],
		ctx: TabRunContext,
	): Promise<TabRunOutcome> {
		const entry = this.#getEntry(sessionId, name?.trim() || DEFAULT_TAB_NAME);
		return await entry.worker.executeCall(chain, ctx);
	}

	async run(
		sessionId: string,
		name: string | undefined,
		code: string,
		ctx: TabRunContext,
		_sessionSnapshot?: SessionSnapshot,
	): Promise<TabRunOutcome> {
		const entry = this.#getEntry(sessionId, name?.trim() || DEFAULT_TAB_NAME);
		const browserFacade: Record<string, unknown> = {
			tabs: async () => await this.tabs(sessionId),
			tab: (tabName = DEFAULT_TAB_NAME) => this.#getEntry(sessionId, tabName).worker.createTabFacade(),
		};
		return await entry.worker.executeRun(code, ctx, browserFacade);
	}

	async disposeSession(sessionId: string): Promise<void> {
		const map = this.#sessions.get(sessionId);
		if (!map) return;
		const entries = [...map.values()];
		map.clear();
		this.#sessions.delete(sessionId);
		await this.#trackClose(
			(async () => {
				await Promise.allSettled(
					entries.map(entry => entry.worker.close(!entry.worker.ownsPage || entry.worker.persist)),
				);
				await Promise.allSettled(entries.map(entry => releaseBrowserInstance(entry.instance)));
			})(),
		);
	}

	async disposeAll(): Promise<void> {
		const entries: ManagedTabEntry[] = [];
		for (const map of this.#sessions.values()) {
			entries.push(...map.values());
			map.clear();
		}
		this.#sessions.clear();
		await this.#trackClose(
			(async () => {
				await Promise.allSettled(
					entries.map(entry => entry.worker.close(!entry.worker.ownsPage || entry.worker.persist)),
				);
				await Promise.allSettled(entries.map(entry => releaseBrowserInstance(entry.instance)));
			})(),
		);
		while (this.#inFlightCloses.size > 0) {
			await Promise.allSettled([...this.#inFlightCloses]);
		}
		await disposeAllBrowserInstances();
	}

	async getStatus(sessionId?: string): Promise<{
		activeSessionCount: number;
		activeTabCount: number;
		activeBrowserCount: number;
		tabs: Array<{ sessionId: string; name: string; url: string }>;
	}> {
		const tabs: Array<{ sessionId: string; name: string; url: string }> = [];
		for (const [sid, map] of this.#sessions) {
			if (sessionId && sid !== sessionId) continue;
			for (const [name, entry] of map) {
				if (entry.worker.isClosed) continue;
				tabs.push({
					sessionId: sid,
					name,
					url: entry.worker.page.url(),
				});
			}
		}
		return {
			activeSessionCount: this.#sessions.size,
			activeTabCount: tabs.length,
			activeBrowserCount: getActiveBrowserInstances().length,
			tabs,
		};
	}
}

export function describeBrowserArgs(parameters: unknown): string | undefined {
	if (!isRecord(parameters)) return undefined;
	const action = parameters.action;
	if (typeof action !== "string") return undefined;
	if (action === "open") {
		const url = typeof parameters.url === "string" ? parameters.url : undefined;
		return url ? `browser.open(${url})` : "browser.open()";
	}
	if (action === "close") {
		return typeof parameters.name === "string" ? `browser.close(${parameters.name})` : "browser.close()";
	}
	return `browser.${action}()`;
}
