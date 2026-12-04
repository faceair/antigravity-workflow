/// <reference path="./chrome.d.ts" />
/**
 * Neutralizes foreign extension frames (e.g. password manager inline autofill menus) that block `chrome.debugger`
 * in tabs omp drives, and reports emptied frames back to the relay.
 * Derived from oh-my-pi (MIT License).
 */
import { FOREIGN_FRAME_REFUSAL, type HiddenFrame } from "../../src/browser/relay/protocol";

const RETRY_DELAYS_MS = [50, 100, 200, 400];
const sweeps = new Map<number, Promise<number>>();

interface PageElement {
	readonly tagName: string;
	getAttribute(name: string): string | null;
	setAttribute(name: string, value: string): void;
	readonly style: { setProperty(name: string, value: string, priority?: string): void };
}
interface PageRoot {
	readonly nodeType: number;
}
interface PageDocument extends PageRoot {
	createTreeWalker(root: PageRoot, whatToShow: number): { nextNode(): PageElement | null };
}
interface PageDom {
	openOrClosedShadowRoot(element: PageElement): PageRoot | null;
}

export async function pastForeignFrames<T>(tabId: number, request: () => Promise<T>): Promise<T> {
	for (let attempt = 0; ; attempt++) {
		try {
			return await request();
		} catch (error) {
			if (
				attempt === RETRY_DELAYS_MS.length ||
				!FOREIGN_FRAME_REFUSAL.test(String(error)) ||
				(await sweep(tabId)) === 0
			) {
				throw error;
			}
		}
		const { promise, resolve } = Promise.withResolvers<void>();
		setTimeout(resolve, RETRY_DELAYS_MS[attempt]);
		await promise;
	}
}

function sweep(tabId: number): Promise<number> {
	let pending = sweeps.get(tabId);
	if (!pending) {
		pending = neutralizeForeignFrames(tabId).finally(() => sweeps.delete(tabId));
		sweeps.set(tabId, pending);
	}
	return pending;
}

let reportHidden: (tabId: number, frames: HiddenFrame[]) => void = () => {};

export function onForeignFramesHidden(report: (tabId: number, frames: HiddenFrame[]) => void): void {
	reportHidden = report;
}

const MAX_PATH_LENGTH = 100;
const MAX_TITLE_LENGTH = 60;
const PROBE_TIMEOUT_MS = 500;
const PROBE_MAX_BYTES = 64 * 1024;

async function reportEmptied(tabId: number, srcsByFrame: Map<number, string[]>): Promise<void> {
	const probes = await Promise.allSettled(
		Array.from(srcsByFrame, ([frameId, srcs]) =>
			chrome.scripting.executeScript({
				target: { tabId, frameIds: [frameId] },
				world: "ISOLATED",
				injectImmediately: true,
				args: [srcs, PROBE_TIMEOUT_MS, PROBE_MAX_BYTES],
				func: async (urls: string[], timeoutMs: number, maxBytes: number) =>
					await Promise.all(
						urls.map(async url => {
							try {
								const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
								if (!response.ok) return null;
								const reader = response.body?.getReader();
								const decoder = new TextDecoder();
								let head = "";
								for (let read = 0; reader && read < maxBytes && !/<\/title>/i.test(head); ) {
									const chunk = await reader.read();
									if (chunk.done) break;
									read += chunk.value.byteLength;
									head += decoder.decode(chunk.value, { stream: true });
								}
								void reader?.cancel().catch(() => {});
								const title = /<title[^>]*>([^<]*)<\/title>/i.exec(head.slice(0, maxBytes))?.[1]?.trim();
								return { url: response.url, title };
							} catch {
								return null;
							}
						}),
					),
			}),
		),
	);
	const frames = new Map<string, HiddenFrame>();
	for (const probe of probes) {
		if (probe.status === "rejected") continue;
		for (const loaded of probe.value.flatMap(({ result }) => result ?? [])) {
			if (!loaded?.url.startsWith("chrome-extension://")) continue;
			const { host: extensionId, pathname } = new URL(loaded.url);
			if (!/^[a-p]{32}$/.test(extensionId) || extensionId === chrome.runtime.id) continue;
			const path = pathname.slice(1, 1 + MAX_PATH_LENGTH);
			const title = loaded.title?.slice(0, MAX_TITLE_LENGTH);
			frames.set(`${extensionId}/${path}`, { extensionId, path, ...(title ? { title } : {}) });
		}
	}
	if (frames.size > 0) reportHidden(tabId, [...frames.values()]);
}

async function neutralizeForeignFrames(tabId: number): Promise<number> {
	let results: Array<chrome.scripting.InjectionResult<{ found: number; emptied: string[] }>>;
	try {
		results = await chrome.scripting.executeScript({
			target: { tabId, allFrames: true },
			injectImmediately: true,
			args: [chrome.runtime.id],
			func: (self: string) => {
				const swept = { found: 0, emptied: [] as string[] };
				const documentKey: string = "document";
				const page: PageDocument = Reflect.get(globalThis, documentKey);
				const dom: PageDom = chrome.dom;
				const visit = (root: PageRoot) => {
					const walker = page.createTreeWalker(root, 1);
					for (let element = walker.nextNode(); element; element = walker.nextNode()) {
						const tag = element.tagName.toUpperCase();
						if (tag === "IFRAME" || tag === "FRAME") {
							const src = element.getAttribute("src") ?? "";
							if (src.startsWith("chrome-extension://") && !src.startsWith(`chrome-extension://${self}/`)) {
								if (tag === "FRAME") {
									element.setAttribute("src", "about:blank");
									swept.emptied.push(src);
								} else if (element.getAttribute("srcdoc") === null) {
									element.setAttribute("srcdoc", "");
									swept.emptied.push(src);
								}
								element.style.setProperty("display", "none", "important");
								swept.found++;
							}
						}
						let shadow: PageRoot | null = null;
						try {
							shadow = dom.openOrClosedShadowRoot(element);
						} catch {
							// Not an HTML element.
						}
						if (shadow) visit(shadow);
					}
				};
				visit(page);
				return swept;
			},
		});
	} catch {
		return 0;
	}
	let found = 0;
	const srcsByFrame = new Map<number, string[]>();
	for (const { frameId, result } of results) {
		found += result?.found ?? 0;
		if (result && result.emptied.length > 0) srcsByFrame.set(frameId, result.emptied);
	}
	if (srcsByFrame.size > 0) void reportEmptied(tabId, srcsByFrame).catch(() => {});
	return found;
}
