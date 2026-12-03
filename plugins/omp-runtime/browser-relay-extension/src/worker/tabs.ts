/// <reference path="../chrome.d.ts" />
/**
 * Tab helpers for relay RPCs: wire snapshots, closing, navigating, and focusing tabs.
 * Derived from oh-my-pi (MIT License).
 */
import type { TabNavigation, TabSnapshot } from "../../../src/browser/relay/protocol";
import { ungroupRelayTab } from "./groups";

const REMOVE_TAB_ATTEMPTS = 3;
const REMOVE_TAB_RETRY_MS = 500;

export function snapshot(tab: chrome.tabs.Tab): TabSnapshot | null {
	if (tab.id === undefined) return null;
	return {
		tabId: tab.id,
		url: tab.url ?? tab.pendingUrl ?? "",
		title: tab.title ?? "",
		active: tab.active,
		discarded: tab.discarded === true,
		windowId: tab.windowId,
		pinned: tab.pinned,
		groupId: tab.groupId,
		...(tab.openerTabId === undefined ? {} : { openerTabId: tab.openerTabId }),
		...(tab.status === undefined ? {} : { status: tab.status }),
	};
}

export async function removeTab(tabId: number): Promise<void> {
	await ungroupRelayTab(tabId);
	for (let attempt = 1; ; attempt++) {
		try {
			await chrome.tabs.remove(tabId);
			return;
		} catch (error) {
			if (/No tab with id/.test(String(error))) return;
			if (attempt >= REMOVE_TAB_ATTEMPTS) throw error;
			const pause = Promise.withResolvers<void>();
			setTimeout(pause.resolve, REMOVE_TAB_RETRY_MS);
			await pause.promise;
		}
	}
}

export async function navigateTab(
	tabId: number,
	action: TabNavigation,
	url: string | undefined,
	timeoutMs: number,
): Promise<TabSnapshot> {
	const { promise: loaded, resolve } = Promise.withResolvers<void>();
	let started = false;
	const onUpdated = (id: number, change: chrome.tabs.OnUpdatedInfo): void => {
		if (id !== tabId) return;
		if (change.status === "loading" || change.url !== undefined) started = true;
		if (change.status === "complete" && started) resolve();
	};
	chrome.tabs.onUpdated.addListener(onUpdated);
	const timer = setTimeout(resolve, timeoutMs);
	try {
		switch (action) {
			case "goto":
				if (!url) throw new Error("navigateTab goto needs a url");
				await chrome.tabs.update(tabId, { url });
				break;
			case "back":
				await chrome.tabs.goBack(tabId);
				break;
			case "forward":
				await chrome.tabs.goForward(tabId);
				break;
			case "reload":
				await chrome.tabs.reload(tabId);
				break;
		}
		await loaded;
	} finally {
		clearTimeout(timer);
		chrome.tabs.onUpdated.removeListener(onUpdated);
	}
	const snap = snapshot(await chrome.tabs.get(tabId));
	if (!snap) throw new Error(`tab ${tabId} has no id`);
	return snap;
}

export async function focusTab(tabId: number): Promise<void> {
	const tab = await chrome.tabs.get(tabId);
	await chrome.windows.update(tab.windowId, { focused: true });
	await chrome.tabs.update(tabId, { active: true });
}
