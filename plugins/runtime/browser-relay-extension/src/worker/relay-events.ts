/// <reference path="../chrome.d.ts" />
/**
 * Streams tab, debugger, foreign-frame, and download events to the relay.
 * Derived from oh-my-pi (MIT License).
 */
import type { AutomaticDownloadsSetting, RelayDownloadItem } from "../../../src/browser/relay/protocol";
import { DownloadPairing } from "../download-pairing";
import { onForeignFramesHidden } from "../foreign-frames";
import { broadcastRelayEvent } from "./relay";
import { snapshot } from "./tabs";

export const relayInitiatedDetachTabs = new Set<number>();

const downloads = new DownloadPairing();
const NAMING_WAIT_MS = 2_000;
const FORWARDED_CHANGES = [
	"state",
	"filename",
	"error",
	"danger",
	"mime",
	"totalBytes",
	"fileSize",
	"finalUrl",
	"endTime",
];

let naming = false;
const heldNames = new Map<
	number,
	{ suggest: (suggestion?: chrome.downloads.FilenameSuggestion) => void; timer: ReturnType<typeof setTimeout> }
>();
const decidedNames = new Map<number, string | undefined>();
const relayRequests = new Map<string, number>();
const relayItems = new Set<number>();
const suggestedNames = new Map<number, string>();

function basename(file: string): string {
	return file.slice(Math.max(file.lastIndexOf("/"), file.lastIndexOf("\\")) + 1);
}

export async function downloadForTab(tabId: number, url: string): Promise<{ downloadId: number }> {
	if (chrome.downloads === undefined) throw new Error("this browser exposes no downloads API to the omp extension");
	relayRequests.set(url, tabId);
	try {
		return { downloadId: await chrome.downloads.download({ url }) };
	} finally {
		relayRequests.delete(url);
	}
}

function forwarded(item: chrome.downloads.DownloadItem): boolean {
	return item.byExtensionId !== chrome.runtime.id || relayItems.has(item.id);
}

function suggestion(filename: string | undefined): chrome.downloads.FilenameSuggestion | undefined {
	return filename === undefined ? undefined : { filename, conflictAction: "overwrite" };
}

export function setDownloadNaming(active: boolean): void {
	naming = active;
	if (active) return;
	for (const id of [...heldNames.keys()]) nameDownload(id, undefined);
	decidedNames.clear();
}

export function nameDownload(id: number, filename: string | undefined): void {
	const held = heldNames.get(id);
	if (held) {
		heldNames.delete(id);
		clearTimeout(held.timer);
		held.suggest(suggestion(filename));
		return;
	}
	decidedNames.set(id, filename);
	setTimeout(() => decidedNames.delete(id), NAMING_WAIT_MS * 5);
}

function relayDownloadItem(item: chrome.downloads.DownloadItem): RelayDownloadItem {
	return {
		id: item.id,
		url: item.url,
		finalUrl: item.finalUrl,
		referrer: item.referrer,
		filename: item.filename,
		mime: item.mime,
		totalBytes: item.totalBytes,
		fileSize: item.fileSize,
		bytesReceived: item.bytesReceived,
		state: item.state,
		...(item.error === undefined ? {} : { error: item.error }),
		...(suggestedNames.has(item.id) ? { suggestedFilename: suggestedNames.get(item.id) } : {}),
		danger: item.danger,
		startTime: item.startTime,
		...(item.endTime === undefined ? {} : { endTime: item.endTime }),
	};
}

export async function allowAutomaticDownloads(url: string): Promise<AutomaticDownloadsSetting> {
	let site: URL;
	try {
		site = new URL(url);
	} catch {
		throw new Error(`not a URL: ${url}`);
	}
	const origin = site.origin;
	const settings = chrome.contentSettings?.automaticDownloads;
	if (settings === undefined || (site.protocol !== "http:" && site.protocol !== "https:")) {
		return { origin, setting: null, changed: false };
	}
	const primaryUrl = `${origin}/`;
	const before = (await settings.get({ primaryUrl })).setting;
	if (before === "allow") return { origin, setting: before, changed: false };
	await settings.set({ primaryPattern: `${site.protocol}//${site.host}/*`, setting: "allow" });
	const after = (await settings.get({ primaryUrl })).setting;
	return { origin, setting: after, changed: after !== before };
}

export function installRelayEvents(): void {
	chrome.downloads?.onCreated.addListener(item => {
		let tabId = relayRequests.get(item.url);
		if (tabId !== undefined) {
			relayRequests.delete(item.url);
			relayItems.add(item.id);
		} else if (item.byExtensionId === chrome.runtime.id) {
			return;
		} else {
			tabId = downloads.created(item.finalUrl || item.url);
		}
		broadcastRelayEvent({
			t: "download",
			download: relayDownloadItem(item),
			...(tabId === undefined ? {} : { tabId }),
		});
	});
	chrome.downloads?.onChanged.addListener(delta => {
		if (!FORWARDED_CHANGES.some(key => key in delta)) return;
		void chrome.downloads?.search({ id: delta.id }).then(
			([item]) => {
				if (!item || !forwarded(item)) return;
				broadcastRelayEvent({ t: "download", download: relayDownloadItem(item) });
				if (item.state !== "in_progress") {
					suggestedNames.delete(item.id);
					relayItems.delete(item.id);
				}
			},
			() => {},
		);
	});
	chrome.downloads?.onDeterminingFilename?.addListener((item, suggest) => {
		if (!forwarded(item)) {
			suggest(undefined);
			return;
		}
		suggestedNames.set(item.id, basename(item.filename));
		if (decidedNames.has(item.id)) {
			const filename = decidedNames.get(item.id);
			decidedNames.delete(item.id);
			suggest(suggestion(filename));
			return;
		}
		if (!naming) return;
		const timer = setTimeout(() => nameDownload(item.id, undefined), NAMING_WAIT_MS);
		heldNames.set(item.id, { suggest, timer });
		return true;
	});

	chrome.debugger.onEvent.addListener((source, method, params) => {
		if (source.tabId === undefined) return;
		if (method === "Page.downloadWillBegin" && typeof params?.guid === "string" && typeof params.url === "string") {
			downloads.report(params.guid, source.tabId, params.url);
		}
		broadcastRelayEvent({ t: "cdpEvent", tabId: source.tabId, sessionId: source.sessionId, method, params });
	});

	chrome.debugger.onDetach.addListener((source, reason) => {
		if (source.tabId === undefined) return;
		const tabId = source.tabId;
		const relayInitiated = relayInitiatedDetachTabs.delete(tabId);
		if (relayInitiated) {
			broadcastRelayEvent({ t: "detached", tabId, reason, relayInitiated });
			return;
		}
		void chrome.tabs
			.get(tabId)
			.then(
				tab => tab.pendingUrl || tab.url,
				() => undefined,
			)
			.then(url => broadcastRelayEvent({ t: "detached", tabId, reason, relayInitiated, ...(url ? { url } : {}) }));
	});

	onForeignFramesHidden((tabId, frames) => broadcastRelayEvent({ t: "framesHidden", tabId, frames }));

	chrome.tabs.onCreated.addListener(tab => {
		const snap = snapshot(tab);
		if (snap) broadcastRelayEvent({ t: "tabCreated", tab: snap });
	});

	chrome.tabs.onUpdated.addListener((_tabId, _changeInfo, tab) => {
		const snap = snapshot(tab);
		if (snap) broadcastRelayEvent({ t: "tabUpdated", tab: snap });
	});

	chrome.tabs.onActivated.addListener(({ tabId }) => {
		void chrome.tabs
			.get(tabId)
			.then(tab => {
				const snap = snapshot(tab);
				if (snap) broadcastRelayEvent({ t: "tabUpdated", tab: snap });
			})
			.catch(() => {});
	});

	chrome.tabs.onRemoved.addListener(tabId => {
		broadcastRelayEvent({ t: "tabRemoved", tabId });
	});
}
