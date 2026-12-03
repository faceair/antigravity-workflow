/// <reference path="../chrome.d.ts" />
/**
 * Tab groups: the relay's per-window omp group (found by title).
 * Derived from oh-my-pi (MIT License).
 */

let relayGroupTitle: string | null = null;
let groupOps: Promise<unknown> = Promise.resolve();

export function isNonEmpty<T>(ids: T[]): ids is [T, ...T[]] {
	return ids.length > 0;
}

export function enqueueGroupOp<T>(fn: () => Promise<T>): Promise<T> {
	const result = groupOps.then(fn, fn);
	groupOps = result.catch(() => {});
	return result;
}

async function loadRelayGroupTitle(): Promise<string | null> {
	if (relayGroupTitle) return relayGroupTitle;
	const stored = await chrome.storage.session.get({ ompGroupTitle: "" }).catch(() => ({ ompGroupTitle: "" }));
	relayGroupTitle = typeof stored.ompGroupTitle === "string" && stored.ompGroupTitle ? stored.ompGroupTitle : null;
	return relayGroupTitle;
}

async function groupableByWindow(tabIds: number[]): Promise<Map<number, [number, ...number[]]>> {
	const byWindow = new Map<number, [number, ...number[]]>();
	for (const tabId of tabIds) {
		try {
			const tab = await chrome.tabs.get(tabId);
			if (tab.pinned || tab.id === undefined) continue;
			const bucket = byWindow.get(tab.windowId);
			if (bucket) bucket.push(tab.id);
			else byWindow.set(tab.windowId, [tab.id]);
		} catch {
			// Tab already closed.
		}
	}
	return byWindow;
}

type GroupColor = `${chrome.tabGroups.Color}`;
const GROUP_COLORS: readonly GroupColor[] = ["grey", "blue", "red", "yellow", "green", "pink", "purple", "cyan", "orange"];

function isGroupColor(color: string): color is GroupColor {
	return GROUP_COLORS.some(known => known === color);
}

/** Move tabs into the per-window relay group, creating or reusing it by title (relay `group` RPC). */
export async function groupRelayTabs(
	tabIds: number[],
	title: string,
	color: string,
): Promise<{ grouped: Record<string, number> }> {
	if (!isGroupColor(color)) throw new Error(`unknown tab group color: ${color}`);
	relayGroupTitle = title;
	void chrome.storage.session.set({ ompGroupTitle: title });
	const grouped: Record<string, number> = {};
	for (const [windowId, ids] of await groupableByWindow(tabIds)) {
		const existing = await chrome.tabGroups.query({ title, windowId });
		let groupId: number;
		if (existing[0]) {
			groupId = existing[0].id;
			for (const dupe of existing.slice(1)) {
				const dupeTabs = await chrome.tabs.query({ groupId: dupe.id });
				const dupeIds = dupeTabs.map(tab => tab.id).filter((id): id is number => id !== undefined);
				if (isNonEmpty(dupeIds)) await chrome.tabs.group({ tabIds: dupeIds, groupId });
			}
			await chrome.tabs.group({ tabIds: ids, groupId });
		} else {
			groupId = await chrome.tabs.group({ tabIds: ids, createProperties: { windowId } });
		}
		await chrome.tabGroups.update(groupId, { title, color });
		for (const id of ids) grouped[String(id)] = groupId;
	}
	return { grouped };
}

/** Dissolve every relay-titled group (relay disconnected). */
export async function restoreRelayGroups(): Promise<void> {
	const title = await loadRelayGroupTitle();
	if (!title) return;
	const groups = await chrome.tabGroups.query({ title }).catch(() => []);
	for (const group of groups) {
		const tabs = await chrome.tabs.query({ groupId: group.id }).catch(() => []);
		const ids = tabs.map(tab => tab.id).filter((id): id is number => id !== undefined);
		if (isNonEmpty(ids)) await chrome.tabs.ungroup(ids).catch(() => {});
	}
}

/** Take `tabId` out of the relay's group before the relay closes it. */
export function ungroupRelayTab(tabId: number): Promise<void> {
	return enqueueGroupOp(async () => {
		const tab = await chrome.tabs.get(tabId).catch(() => null);
		if (!tab || tab.groupId === chrome.tabGroups.TAB_GROUP_ID_NONE) return;
		const title = await loadRelayGroupTitle();
		if (!title) return;
		const group = await chrome.tabGroups.get(tab.groupId).catch(() => null);
		if (group?.title === title) await chrome.tabs.ungroup(tabId).catch(() => {});
	});
}
